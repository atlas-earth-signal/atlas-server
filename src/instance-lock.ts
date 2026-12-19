import {
  closeSync,
  existsSync,
  fstatSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import {randomUUID} from 'node:crypto';

/**
 * ------------------------------------------------------------------
 * 単一インスタンスガード: 1つのSQLite DBを共有するATLASプロセスが2つあると、
 * ソースを二重取得し配信を二重送信してしまう。ロックはDBの隣にある
 * pidファイルで、O_EXCLで作成する。死んだプロセスが残したロックは
 * 回収し、生存中プロセスが保持するロックは起動を拒否する。
 * （pid再利用で理論上は誤検知し得る。エラーメッセージが運用者に
 * 手動での消し方を伝える。）
 *
 * 競合対策:
 * - 同一pidの再取得は拒否する（自プロセスの二重起動はバグであり、
 *   自分のロックを「古い」とみなして奪うと二重実行になる）。
 * - 作成直後でpid未書き込みの空ファイルは、猶予時間内なら
 *   生存中holderとして扱い、奪わない。
 * - 古いロックの回収は、確認したファイルと同一inodeであることを
 *   renameで原子的に切り離してから検証する。確認後に別プロセスが
 *   作り直した新しいロックを消さない。
 * - releaseも同様に、自分のinodeの場合だけ消す。
 * ------------------------------------------------------------------
 */
export interface InstanceLock {
  path: string;
  release(): void;
}

/*
 * ------------------
 * pid未書き込みロックを生存中とみなす猶予（ms）。
 * ------------------
 */
const EMPTY_LOCK_GRACE_MS = 5_000;

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * ------------------
 * DBパスに対する多重起動ロックを取得する。保持者が生きていれば例外を投げる。
 * ------------------
 */
export function acquireInstanceLock(dbPath: string): InstanceLock | null {
  if (dbPath === ':memory:') return null;
  const path = `${dbPath}.lock`;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fd = openSync(path, 'wx');
      const ino = fstatSync(fd).ino;
      writeSync(fd, `${process.pid}\n`);
      closeSync(fd);
      let released = false;
      return {
        path,
        release() {
          if (released) return;
          released = true;
          try {
            /* ------------------
               自分が作ったファイル（同一inode）で、かつpidが
               自分のときだけ消す。置き換わっていたら他人の
               ロックなので触らない。
               ------------------ */
            if (statSync(path).ino !== ino) return;
            if (readFileSync(path, 'utf8').trim() === String(process.pid)) {
              unlinkSync(path);
            }
          } catch {
            /*
             * ------------------
             * 既にない
             * ------------------
             */
          }
        },
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      let holder = NaN;
      let ino: number | null = null;
      let mtimeMs = 0;
      try {
        const st = statSync(path);
        ino = st.ino;
        mtimeMs = st.mtimeMs;
        holder = Number(readFileSync(path, 'utf8').trim());
      } catch {
        /*
         * ------------------
         * 読めない。再試行で表面化する
         * ------------------
         */
      }
      if (holder === process.pid) {
        throw new Error(
          `このプロセス（pid ${process.pid}）は既に同じDB（${dbPath}）の` +
            'インスタンスロックを保持しています。二重起動を防ぐため中止しました。',
        );
      }
      if (Number.isInteger(holder) && holder > 0 && pidAlive(holder)) {
        throw new Error(
          `別のATLASプロセス（pid ${holder}）が同じDB（${dbPath}）を使用中です。` +
            '二重取得・二重配信を防ぐため起動を中止しました。' +
            '既存プロセスを止めるか、ATLAS_DB_PATH を分けてください。' +
            `そのpidがATLASでない場合は ${path} を削除して再起動してください。`,
        );
      }
      if (
        !(Number.isInteger(holder) && holder > 0) &&
        Date.now() - mtimeMs < EMPTY_LOCK_GRACE_MS
      ) {
        /* ------------------
           pidが読めず、しかも新しいファイルは「作成直後で
           書き込み前」の可能性がある。奪わずに拒否する。
           ------------------ */
        throw new Error(
          `インスタンスロック（${path}）が作成直後のため取得できませんでした。` +
            '少し待って再起動してください。',
        );
      }
      /* ------------------
         死んだプロセスの古いロックを回収する。まず一意な名前へ
         renameして原子的に切り離し、切り離したものが確認した
         inodeと同一の場合だけ消す。違えば他人の新しいロックを
         掴んでしまったので、可能な限り戻す。
         ------------------ */
      if (ino === null) continue;
      const aside = `${path}.stale-${process.pid}-${randomUUID()}`;
      try {
        renameSync(path, aside);
      } catch {
        continue;
      }
      try {
        if (statSync(aside).ino === ino) {
          unlinkSync(aside);
        } else {
          try {
            renameSync(aside, path);
          } catch {
            /*
             * ------------------
             * 戻せない場合は残す
             * ------------------
             */
          }
        }
      } catch {
        /*
         * ------------------
         * 次の試行で表面化する
         * ------------------
         */
      }
    }
  }
  throw new Error(`インスタンスロック（${path}）を取得できませんでした。`);
}

/**
 * ------------------
 * ロックファイルが存在するかだけを見る（保持者の生死は見ない）。
 * ------------------
 */
export function instanceLockExists(dbPath: string): boolean {
  return dbPath !== ':memory:' && existsSync(`${dbPath}.lock`);
}

/* ------------------
   ロック保持者が生存しているか。復元スクリプト等が、稼働中
   サーバーのDBへ書き込む前に確認するために使う。
   ------------------ */
/**
 * ------------------
 * ロック保持プロセスが生きているか。復元前に稼働中DBを避けるために使う。
 * ------------------
 */
export function instanceLockHolderAlive(dbPath: string): boolean {
  if (dbPath === ':memory:') return false;
  try {
    const holder = Number(readFileSync(`${dbPath}.lock`, 'utf8').trim());
    return Number.isInteger(holder) && holder > 0 && pidAlive(holder);
  } catch {
    return false;
  }
}
