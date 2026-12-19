/* ==============================
   SSEライブフレーム滞留キュー
   ============================== */
/* ------------------
   互換API（compat.ts）と公開API（app.ts）の両SSEで共有する、
   未読ライブフレームの滞留管理。取り込みは1回のポーリングで
   数百件の遷移を同期的に発行するため（実測: kawabou遷移417件・
   項目3,091件、jma-xml 409件、gdacs 191件、tide 158件、
   mlit-road 1,235件）、「未読100件で即切断」では読み手が速くても
   pullが回る前に上限へ達し、切断→REST回収→再接続を繰り返す。

   そこで滞留は件数だけで即断せず、時間と排出進捗で判定する。
   - 滞留がある間は猶予タイマー（既定30秒）を回す。猶予内に
     滞留が空になるか、ソフト上限（100件／256KiB）を超えた滞留
     でも十分な排出（100件以上または256KiB以上）が進んでいれば
     切断しない。同期バーストは読み手が排出を始めれば解消する。
   - 猶予を過ぎても排出が進まない接続は、本当に読んでいない
     受信者として切断する。滞留がソフト上限以下なら判定を
     10回（既定で約5分）繰り返してから切断し、再生フレームを
     読んでいる最中の接続を誤って切らない（死んだ接続が同時
     接続枠を占有し続けることもない）。
   メモリの絶対上限としてハード上限（10,000件／16MiB）も置き、
   猶予中でもこれを超える滞留は即切断する。10,000件は実測最大の
   項目数3,091件の3倍超、遷移バースト417件の24倍で、同時取得
   4ソース分が重なっても収まる。16MiBは1接続あたりの滞留メモリを
   有界にするための天井であり、通常のバースト（数百件×数百
   バイト）では件数側が先に効く。
   ハートビートは滞留がある間は送らない（コメントフレームで
   滞留を圧迫しない。データが流れている間は死活確認も不要）。
   ------------------ */

/**
 * ------------------
 * 排出進捗を要求するソフト上限（件）。従来の即切断閾値と同じ。
 * ------------------
 */
export const SSE_SOFT_FRAME_LIMIT = 100;
/**
 * ------------------
 * 排出進捗を要求するソフト上限（バイト）。大きな集約フレーム向け。
 * ------------------
 */
export const SSE_SOFT_BYTE_LIMIT = 256 * 1024;
/**
 * ------------------
 * 滞留の絶対上限（件）。実測最大バーストの数倍に置く。
 * ------------------
 */
export const SSE_HARD_FRAME_LIMIT = 10_000;
/**
 * ------------------
 * 滞留の絶対上限（バイト）。1接続あたりのメモリ天井。
 * ------------------
 */
export const SSE_HARD_BYTE_LIMIT = 16 * 1024 * 1024;
/**
 * ------------------
 * 滞留発生から切断判定までの猶予（ミリ秒）。
 * ------------------
 */
export const SSE_STALL_GRACE_MS = 30_000;
/*
 * ------------------
 * ソフト上限以下の滞留で無排出を許す判定回数（既定で約5分）。
 * ------------------
 */
const SSE_STALL_IDLE_CHECKS = 10;

/**
 * ------------------
 * SseFrameQueueの任意指定。onStallは滞留が解消しない接続の終了処理。
 * ------------------
 */
export interface SseFrameQueueOptions {
  /*
   * ------------------
   * 滞留が解消せず排出も進まないときに呼ばれる（接続を閉じる）。
   * ------------------
   */
  onStall: () => void;
  /*
   * ------------------
   * 猶予の差し替え（テスト用）。既定はSSE_STALL_GRACE_MS。
   * ------------------
   */
  stallGraceMs?: number;
  /*
   * ------------------
   * ソフト上限の差し替え（テスト用）。
   * ------------------
   */
  softFrameLimit?: number;
  softByteLimit?: number;
  /*
   * ------------------
   * ハード上限の差し替え（テスト用）。
   * ------------------
   */
  hardFrameLimit?: number;
  hardByteLimit?: number;
}

/*
 * ------------------
 * フレームのUTF-8化。encodeは状態を持たないため共有する。
 * ------------------
 */
const ENCODER = new TextEncoder();

/* ------------------
   上限指定の無害化。不正値（非有限・0以下）では既定へ倒し、
   設定ミスで無制限滞留や即切断にならないようにする。
   ------------------ */
function positiveOr(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : fallback;
}

/**
 * ------------------------------------------------------------------
 * SSEライブフレームの滞留キュー。フレームは投入時にUTF-8化して
 * 保持し、バイト数で正確に滞留量を数える。順序は投入順のまま
 * shiftで取り出す。pushがハード上限を超える場合は例外を投げ、
 * 呼び出し元が接続を終了する（フレームは投入されない）。
 * ------------------------------------------------------------------
 */
export class SseFrameQueue {
  private frames: Uint8Array[] = [];
  /*
   * ------------------
   * 先頭位置。shiftのたびに配列を詰め直さないための索引。
   * ------------------
   */
  private head = 0;
  private queuedByteCount = 0;
  private stallTimer: ReturnType<typeof setTimeout> | null = null;
  /*
   * ------------------
   * 猶予期間中に排出された量。進捗判定に使う。
   * ------------------
   */
  private shiftedFrames = 0;
  private shiftedBytes = 0;
  /*
   * ------------------
   * ソフト上限以下で無排出だった判定の連続回数。
   * ------------------
   */
  private idleChecks = 0;
  private disposed = false;

  private readonly onStall: () => void;
  private readonly stallGraceMs: number;
  private readonly softFrameLimit: number;
  private readonly softByteLimit: number;
  private readonly hardFrameLimit: number;
  private readonly hardByteLimit: number;

  constructor(options: SseFrameQueueOptions) {
    this.onStall = options.onStall;
    this.stallGraceMs =
      options.stallGraceMs !== undefined &&
      Number.isFinite(options.stallGraceMs) &&
      options.stallGraceMs >= 0
        ? options.stallGraceMs
        : SSE_STALL_GRACE_MS;
    this.softFrameLimit = positiveOr(
      options.softFrameLimit,
      SSE_SOFT_FRAME_LIMIT,
    );
    this.softByteLimit = positiveOr(options.softByteLimit, SSE_SOFT_BYTE_LIMIT);
    this.hardFrameLimit = Math.max(
      this.softFrameLimit,
      positiveOr(options.hardFrameLimit, SSE_HARD_FRAME_LIMIT),
    );
    this.hardByteLimit = Math.max(
      this.softByteLimit,
      positiveOr(options.hardByteLimit, SSE_HARD_BYTE_LIMIT),
    );
  }

  /**
   * ------------------
   * 滞留中のフレーム数。
   * ------------------
   */
  get length(): number {
    return this.frames.length - this.head;
  }

  /**
   * ------------------
   * 滞留中のバイト数（UTF-8化済みフレームの合計）。
   * ------------------
   */
  get queuedBytes(): number {
    return this.queuedByteCount;
  }

  /**
   * ------------------------------------------------------------------
   * ライブフレームを1件投入する。同期バースト（同一tickで数千件）
   * では切断せず全件保持し、排出が進まない場合だけ猶予後に
   * onStallで切断する。ハード上限を超える投入は例外で拒否する。
   * 空キューへの単独フレームは、それ自体が上限超でも受け付ける
   * （既に生成済みの1件を捨ててもメモリは減らず、読めない場合は
   * 猶予判定で切断される）。
   * ------------------------------------------------------------------
   */
  push(frame: string): void {
    if (this.disposed) {
      throw new Error('SSE接続は既に終了しています');
    }
    const bytes = ENCODER.encode(frame);
    if (
      this.length > 0 &&
      (this.length >= this.hardFrameLimit ||
        this.queuedByteCount + bytes.length > this.hardByteLimit)
    ) {
      throw new Error('SSEクライアントの受信が遅いため接続を終了します');
    }
    this.frames.push(bytes);
    this.queuedByteCount += bytes.length;
    this.startStallTimer();
  }

  /**
   * ------------------------------------------------------------------
   * ハートビートを投入する。滞留がある間は送らずfalseを返す
   * （コメントフレームで滞留を圧迫しない）。空キューのときだけ
   * 1件入れtrueを返す。その1件も読まれなければ猶予判定で
   * 切断されるため、無通信の死んだ接続も有界に終了する。
   * ------------------------------------------------------------------
   */
  pushHeartbeat(frame: string): boolean {
    if (this.disposed || this.length > 0) return false;
    const bytes = ENCODER.encode(frame);
    this.frames.push(bytes);
    this.queuedByteCount += bytes.length;
    this.startStallTimer();
    return true;
  }

  /**
   * ------------------
   * 先頭フレームを取り出す。空ならundefined。
   * ------------------
   */
  shift(): Uint8Array | undefined {
    if (this.head >= this.frames.length) return undefined;
    const bytes = this.frames[this.head]!;
    this.head++;
    this.queuedByteCount -= bytes.length;
    this.shiftedFrames++;
    this.shiftedBytes += bytes.length;
    if (this.head >= this.frames.length) {
      this.frames = [];
      this.head = 0;
    } else if (this.head >= 1024 && this.head * 2 >= this.frames.length) {
      /*
       * ------------------
       * 排出済みの前半を切り捨て、配列自体の滞留を防ぐ。
       * ------------------
       */
      this.frames = this.frames.slice(this.head);
      this.head = 0;
    }
    /*
     * ------------------
     * 滞留が空になれば判定は不要。残れば猶予を継続する。
     * ------------------
     */
    if (this.length === 0) {
      this.clearStallTimer();
      this.idleChecks = 0;
    }
    return bytes;
  }

  /**
   * ------------------
   * タイマーを止め滞留を破棄する。接続終了時に必ず呼ぶ。
   * ------------------
   */
  dispose(): void {
    this.disposed = true;
    this.clearStallTimer();
    this.frames = [];
    this.head = 0;
    this.queuedByteCount = 0;
  }

  /*
   * ------------------
   * ソフト上限（件数・バイト数のいずれか）を超えているか。
   * ------------------
   */
  private overSoftLimit(): boolean {
    return (
      this.length > this.softFrameLimit ||
      this.queuedByteCount > this.softByteLimit
    );
  }

  /* ------------------
     猶予タイマーを開始する（既に走っていれば何もしない）。
     開始時点から排出量を数え直し、猶予後の進捗判定に使う。
     ------------------ */
  private startStallTimer(): void {
    if (this.disposed || this.stallTimer !== null) return;
    this.shiftedFrames = 0;
    this.shiftedBytes = 0;
    this.stallTimer = setTimeout(() => this.checkStall(), this.stallGraceMs);
    /*
     * ------------------
     * このタイマーだけでプロセスを生かし続けない。
     * ------------------
     */
    (this.stallTimer as {unref?: () => void}).unref?.();
  }

  private clearStallTimer(): void {
    if (this.stallTimer !== null) clearTimeout(this.stallTimer);
    this.stallTimer = null;
  }

  /* ------------------
     猶予満了時の判定。滞留が空なら何もしない。ソフト上限を超えた
     滞留では十分な排出（ソフト上限分の件数またはバイト数）が
     進んでいれば猶予を延長し、進んでいなければ切断する。上限
     以下の滞留では少しでも排出が進めば延長し、無排出の判定が
     SSE_STALL_IDLE_CHECKS回続いたら切断する（再生中など、ライブ
     分の排出が始まっていないだけの接続を誤切断しないため）。
     ------------------ */
  private checkStall(): void {
    this.stallTimer = null;
    if (this.disposed || this.length === 0) return;
    if (this.overSoftLimit()) {
      if (
        this.shiftedFrames >= this.softFrameLimit ||
        this.shiftedBytes >= this.softByteLimit
      ) {
        this.idleChecks = 0;
        this.startStallTimer();
        return;
      }
    } else if (this.shiftedFrames > 0) {
      this.idleChecks = 0;
      this.startStallTimer();
      return;
    } else if (++this.idleChecks < SSE_STALL_IDLE_CHECKS) {
      this.startStallTimer();
      return;
    }
    try {
      this.onStall();
    } catch {
      /*
       * ------------------
       * 終了処理の失敗でプロセスを落とさない
       * ------------------
       */
    }
  }
}
