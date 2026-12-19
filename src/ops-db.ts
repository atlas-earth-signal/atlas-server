import {createHash, randomUUID} from 'node:crypto';
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import {basename, dirname, join, resolve} from 'node:path';
import {SqliteDatabase, Store} from '@atlas-earth-signal/earth-signal-core';
import {jstIso} from './ops-status.ts';

/**
 * ------------------------------------------------------------------
 * ATLAS SQLiteデータベースのオンラインバックアップ／検証／復元。
 *
 * バックアップは`VACUUM INTO`を使い、サーバーがWALモードで稼働中でも
 * 一貫した単一ファイルスナップショットを作る。atlas.dbだけのコピーでは
 * -walファイルに残る全てを欠き得るのとは異なる。全バックアップに
 * JSONマニフェスト（sha256、スキーマ版、テーブル件数）が付き、
 * 復元が何かを置き換える前に検証できる。
 * ------------------------------------------------------------------
 */

export const EXPECTED_TABLES = [
  'events',
  'source_state',
  'raw_payloads',
  'delivery_queue',
  'delivery_digest_items',
  'delivery_decisions',
  'approval_requests',
  'discord_subscriptions',
  'schema_migrations',
] as const;

/**
 * ------------------
 * DBファイルの検査結果。整合性・スキーマ版・テーブル件数・sha256を含む。
 * ------------------
 */
export interface DbReport {
  path: string;
  sizeBytes: number;
  integrity: string;
  schemaVersion: number | null;
  journalMode: string | null;
  pageCount: number | null;
  freelistCount: number | null;
  tables: Record<string, number>;
  missingTables: string[];
  sha256: string;
}

/**
 * ------------------
 * バックアップ作成の結果。バックアップとマニフェストのパス、検査結果を持つ。
 * ------------------
 */
export interface BackupResult {
  backupPath: string;
  manifestPath: string;
  report: DbReport;
}

/*
 * ------------------
 * DB全体をメモリへ読まずチャンク単位でハッシュする
 * ------------------
 */
function sha256File(path: string): string {
  const hash = createHash('sha256');
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.alloc(1024 * 1024);
    for (;;) {
      const read = readSync(fd, buf, 0, buf.length, null);
      if (read === 0) break;
      hash.update(buf.subarray(0, read));
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest('hex');
}

function sqlStringLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

/**
 * ------------------
 * 変更せずにデータベースファイルを調べる（読み取り専用オープン）。
 * ------------------
 */
export function inspectDb(path: string): DbReport {
  const abs = resolve(path);
  if (!existsSync(abs)) {
    throw new Error(
      `データベースファイルが存在しません: ${abs}\n` +
        'ATLAS_DB_PATH の値と、サーバーを一度起動してDBが作成済みかを確認してください。',
    );
  }
  let db: SqliteDatabase;
  try {
    db = new SqliteDatabase(abs, {readOnly: true});
  } catch (err) {
    throw new Error(
      `データベースを開けませんでした: ${abs}（${err instanceof Error ? err.message : String(err)}）\n` +
        'ファイルがSQLite形式か、読み取り権限があるかを確認してください。',
    );
  }
  try {
    /* ------------------
       integrity_checkは複数行のエラーを返し得る。先頭行だけ
       見ると後続の破損を見落とすため全行を確認する。
       ------------------ */
    const integrityRows = db.prepare('PRAGMA integrity_check').all() as {
      integrity_check: string;
    }[];
    const integrityRow =
      integrityRows.length === 1 && integrityRows[0]?.integrity_check === 'ok'
        ? integrityRows[0]
        : {
            integrity_check:
              integrityRows
                .map(r => r.integrity_check)
                .join('; ')
                .slice(0, 500) || 'unknown',
          };
    const journalRow = db.prepare('PRAGMA journal_mode').get() as {
      journal_mode: string;
    } | null;
    const pageRow = db.prepare('PRAGMA page_count').get() as {
      page_count: number;
    } | null;
    const freelistRow = db.prepare('PRAGMA freelist_count').get() as {
      freelist_count: number;
    } | null;
    const tableRows = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all() as {name: string}[];
    const present = new Set(tableRows.map(r => r.name));
    const tables: Record<string, number> = {};
    for (const name of EXPECTED_TABLES) {
      if (!present.has(name)) continue;
      const row = db.prepare(`SELECT COUNT(*) AS c FROM "${name}"`).get() as {
        c: number;
      };
      tables[name] = row.c;
    }
    let schemaVersion: number | null = null;
    if (present.has('schema_migrations')) {
      const row = db
        .prepare('SELECT MAX(version) AS v FROM schema_migrations')
        .get() as {v: number | null} | null;
      schemaVersion = row?.v ?? null;
    }
    return {
      path: abs,
      sizeBytes: statSync(abs).size,
      integrity: integrityRow?.integrity_check ?? 'unknown',
      schemaVersion,
      journalMode: journalRow?.journal_mode ?? null,
      pageCount: pageRow?.page_count ?? null,
      freelistCount: freelistRow?.freelist_count ?? null,
      tables,
      missingTables: EXPECTED_TABLES.filter(t => !present.has(t)),
      sha256: sha256File(abs),
    };
  } finally {
    db.close();
  }
}

/**
 * ------------------
 * レポートが使用可能なATLAS DBを表していない限り日本語エラーを投げる。
 * ------------------
 */
export function assertUsableDb(report: DbReport, role: string): void {
  if (report.integrity !== 'ok') {
    throw new Error(
      `${role}の整合性チェックに失敗しました（integrity_check: ${report.integrity}）: ${report.path}\n` +
        'このファイルは復元に使えません。別のバックアップを選んでください。',
    );
  }
  if (report.missingTables.length) {
    throw new Error(
      `${role}に必要なテーブルがありません（${report.missingTables.join(', ')}）: ${report.path}\n` +
        'ATLASのデータベースファイルか確認してください。',
    );
  }
}

/**
 * ---------------------------------------------------------------
 * オンラインバックアップ: 新ファイルへVACUUM INTO＋マニフェスト。
 * 既存バックアップの上書きは拒否する。サーバー稼働中でも安全。
 * ---------------------------------------------------------------
 */
export function backupDb(sourcePath: string, destPath: string): BackupResult {
  const src = resolve(sourcePath);
  const dest = resolve(destPath);
  if (!existsSync(src)) {
    throw new Error(
      `バックアップ元が存在しません: ${src}\nATLAS_DB_PATH を確認してください。`,
    );
  }
  if (src === dest) {
    throw new Error(
      'バックアップ先に元DBと同じパスは指定できません。別のファイル名を指定してください。',
    );
  }
  if (existsSync(dest)) {
    throw new Error(
      `バックアップ先が既に存在します: ${dest}\n` +
        '上書きはしません。日時入りの新しいファイル名を指定してください。',
    );
  }
  mkdirSync(dirname(dest), {recursive: true});
  const db = new SqliteDatabase(src, {readOnly: true});
  try {
    db.exec(`VACUUM INTO ${sqlStringLiteral(dest)}`);
  } catch (err) {
    rmSync(dest, {force: true});
    throw new Error(
      `バックアップに失敗しました: ${err instanceof Error ? err.message : String(err)}\n` +
        '書き込み先の空き容量と権限を確認してください。',
    );
  } finally {
    db.close();
  }
  const manifestPath = `${dest}.manifest.json`;
  try {
    const report = inspectDb(dest);
    assertUsableDb(report, '作成したバックアップ');
    const manifest = {
      tool: 'atlas backup-db',
      createdAt: new Date().toISOString(),
      createdAtJst: jstIso(new Date()),
      /*
       * ------------------
       * 実パスは共有時に個人インフラ情報になるため名前だけ
       * ------------------
       */
      sourceFile: basename(src),
      backupFile: basename(dest),
      sizeBytes: report.sizeBytes,
      sha256: report.sha256,
      schemaVersion: report.schemaVersion,
      tables: report.tables,
    };
    /*
     * ------------------
     * 既存マニフェストを黙って上書きしない
     * ------------------
     */
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, {
      flag: 'wx',
    });
    return {backupPath: dest, manifestPath, report};
  } catch (err) {
    /*
     * ------------------
     * 不完全なバックアップ／マニフェストを残さない
     * ------------------
     */
    rmSync(dest, {force: true});
    rmSync(manifestPath, {force: true});
    throw err;
  }
}

/**
 * ------------------
 * JSTタイムスタンプ付き既定バックアップファイル名。
 * ------------------
 */
export function defaultBackupName(now: Date = new Date()): string {
  const stamp = jstIso(now).replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  return `atlas-backup-${stamp}.db`;
}

/**
 * ------------------
 * 復元の結果。復元先・検査結果・置き換えた旧DBの安全コピーのパスを持つ。
 * ------------------
 */
export interface RestoreResult {
  targetPath: string;
  report: DbReport;
  /**
   * ------------------
   * 置き換えられたDBの安全コピー（存在した場合）。
   * ------------------
   */
  safetyCopyPath: string | null;
}

/**
 * ------------------------------------------------------------------
 * 検証済みバックアップを対象DBパスへ復元する。
 * サーバーは先に停止必須（呼び出し元が確認する）。稼働中サーバーの下で
 * 復元すると、そのデータベース認識が壊れる。既存対象はまず脇へ
 * コピーされ（黙って失われない）、旧DBの古い-wal/-shmファイルは、
 * 復元ファイルへ再生されないよう削除される。
 * ------------------------------------------------------------------
 */
export function restoreDb(
  backupPath: string,
  targetPath: string,
  opts: {force?: boolean} = {},
): RestoreResult {
  const backup = resolve(backupPath);
  const target = resolve(targetPath);
  if (backup === target) {
    throw new Error(
      '復元元と復元先が同じパスです。バックアップファイルを指定してください。',
    );
  }
  const report = inspectDb(backup);
  assertUsableDb(report, '復元元バックアップ');
  // -----------------------------------------------------------------
  // マニフェストがあれば照合する: 切り詰め／破損したバックアップの
  // コピーが稼働中DBを置き換えてはならない。
  // -----------------------------------------------------------------
  const manifestPath = `${backup}.manifest.json`;
  if (existsSync(manifestPath)) {
    try {
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
        sha256?: string;
      };
      if (!manifest.sha256) {
        throw new Error(
          'マニフェストに sha256 がありません。検証できないバックアップは' +
            '復元に使えません。別のバックアップを使ってください。',
        );
      }
      if (manifest.sha256 !== report.sha256) {
        throw new Error(
          'バックアップファイルの sha256 がマニフェストと一致しません。' +
            'コピー途中で壊れた可能性があります。別のバックアップを使ってください。',
        );
      }
    } catch (err) {
      if (err instanceof Error && err.message.includes('sha256')) throw err;
      throw new Error(
        `マニフェスト ${manifestPath} を読めませんでした。` +
          'バックアップ一式が揃っているか確認してください。',
      );
    }
  }
  mkdirSync(dirname(target), {recursive: true});
  let safetyCopyPath: string | null = null;
  if (existsSync(target)) {
    if (!opts.force) {
      throw new Error(
        `復元先 ${target} が既に存在します。上書きする場合は --force を付けてください` +
          '（上書き前に安全コピーを自動作成します）。サーバーが停止していることも確認してください。',
      );
    }
    const stamp = jstIso(new Date())
      .replace(/[-:]/g, '')
      .replace('T', '-')
      .slice(0, 15);
    /* ------------------
       安全コピー名は一意にする。秒単位の名前だと同一秒の再実行で
       既存の安全コピーを上書きし得る。
       ------------------ */
    safetyCopyPath = `${target}.pre-restore-${stamp}-${process.pid}-${randomUUID().slice(0, 8)}.db`;
    try {
      const db = new SqliteDatabase(target, {readOnly: true});
      try {
        db.exec(`VACUUM INTO ${sqlStringLiteral(safetyCopyPath)}`);
      } finally {
        db.close();
      }
    } catch {
      // ------------------
      // 対象は置き換え中の破損ファイルかもしれない。生バイトを保持する。
      // ------------------
      rmSync(safetyCopyPath, {force: true});
      copyFileSync(target, safetyCopyPath);
    }
  }
  /*
   * ------------------
   * 予測可能な一時ファイル名を使わない（symlink競合対策）
   * ------------------
   */
  const tmp = join(
    dirname(target),
    `.${basename(target)}.restore-${process.pid}-${randomUUID()}.tmp`,
  );
  copyFileSync(backup, tmp);
  /* ------------------
     入れ替え前に旧DBのWALサイドカーを脇へ退避する: 復元ファイルへ
     再生すると復元前状態が蘇る。削除でなく退避にすることで、
     復元後検証に失敗した場合に旧DB＋WALへ戻せる。
     ------------------ */
  const aside = `${target}.pre-restore-wal-${process.pid}-${randomUUID().slice(0, 8)}`;
  const moved: [string, string][] = [];
  try {
    for (const suffix of ['-wal', '-shm']) {
      if (existsSync(`${target}${suffix}`)) {
        renameSync(`${target}${suffix}`, `${aside}${suffix}`);
        moved.push([`${target}${suffix}`, `${aside}${suffix}`]);
      }
    }
    renameSync(tmp, target);
    const restored = inspectDb(target);
    assertUsableDb(restored, '復元後のデータベース');
    for (const [, asidePath] of moved) rmSync(asidePath, {force: true});
    return {targetPath: target, report: restored, safetyCopyPath};
  } catch (err) {
    /*
     * ------------------
     * 検証失敗時は安全コピーとWALから旧状態へ戻す
     * ------------------
     */
    rmSync(tmp, {force: true});
    if (safetyCopyPath && existsSync(safetyCopyPath)) {
      rmSync(target, {force: true});
      copyFileSync(safetyCopyPath, target);
      for (const [orig, asidePath] of moved) {
        if (existsSync(asidePath)) renameSync(asidePath, orig);
      }
    }
    throw err;
  }
}

/**
 * ------------------
 * 復元ドリルの結果。復元後に見えるイベント数と配信待ちジョブの残存確認を含む。
 * ------------------
 */
export interface DrillResult {
  backupPath: string;
  restoredPath: string;
  report: DbReport;
  eventsVisible: number;
  pendingDigestItems: number;
  queueSurvivesRestart: boolean;
}

/**
 * -----------------------------------------------------------------
 * スクラッチディレクトリに対する復元訓練: バックアップ -> 検証 ->
 * 復元 -> 実Storeで開く（マイグレーション実行）-> 保留中配信ジョブが
 * 再オープン後も残ることを確認（再起動復旧）。ソースDBは読むだけ。
 * -----------------------------------------------------------------
 */
export function restoreDrill(sourcePath: string, workDir: string): DrillResult {
  const dir = resolve(workDir);
  mkdirSync(dir, {recursive: true});
  const backupPath = join(
    dir,
    `atlas-backup-drill-${process.pid}-${randomUUID().slice(0, 8)}.db`,
  );
  const {report} = backupDb(sourcePath, backupPath);
  const restoredPath = join(dir, 'restored.db');
  rmSync(restoredPath, {force: true});
  rmSync(`${restoredPath}-wal`, {force: true});
  rmSync(`${restoredPath}-shm`, {force: true});
  restoreDb(backupPath, restoredPath);

  let eventsVisible = 0;
  let pendingDigestItems = 0;
  const store = new Store(restoredPath);
  try {
    eventsVisible = store.searchArchive({limit: 1}).total;
    pendingDigestItems = store.deliveryStats().pendingDigestItems;
    store.enqueueDelivery({
      eventId: 'restore-drill',
      channel: 'webhook',
      transition: 'new',
      payload: '{}',
      nextAttemptAt: new Date().toISOString(),
    });
  } finally {
    store.close();
  }
  const reopened = new Store(restoredPath);
  let queueSurvivesRestart = false;
  try {
    queueSurvivesRestart = reopened
      .dueDeliveries(new Date(), 500)
      .some(j => j.eventId === 'restore-drill' && j.status === 'pending');
  } finally {
    reopened.close();
  }
  if (!queueSurvivesRestart) {
    throw new Error(
      '復元ドリル失敗: 復元後のDBで配信待ちジョブが再起動（再オープン）後に残りませんでした。',
    );
  }
  return {
    backupPath,
    restoredPath,
    report,
    eventsVisible,
    pendingDigestItems,
    queueSurvivesRestart,
  };
}
