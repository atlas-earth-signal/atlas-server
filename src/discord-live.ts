/* 💬 Discordライブ投稿とボイス読み上げの実送信ゲート・永続化・投稿 */
/* 🔐 ライブ投稿（1件のメッセージを編集し続ける疑似ライブ画面）と
   ボイス読み上げは、配信キュー（ATLAS_DELIVERY_MODE）とは別経路で
   Discordへ直接送る。従来は dry-run でも実送信されていたため、
   dry-run では既定で止め、明示 opt-in
   （ATLAS_DISCORD_ALLOW_IN_DRY_RUN=on）がある場合のみ実送信する。
   ライブメッセージIDは同一DB内のサーバー所有テーブルへ永続化し、
   再起動しても新規投稿を増やさず既存メッセージの編集を続ける。
 */
import {SqliteDatabase} from '@atlas-earth-signal/earth-signal-core';
import {
  buildLiveEmbed,
  type LiveFetch,
  type LiveSnapshot,
} from '@atlas-earth-signal/earth-signal-delivery';

/**
 * 🔐 dry-run 中の Discord ライブ投稿・ボイス読み上げ実送信を許可する
 * 明示 opt-in 環境変数名。
 */
export const DISCORD_ALLOW_IN_DRY_RUN_ENV = 'ATLAS_DISCORD_ALLOW_IN_DRY_RUN';

/**
 * 💡 ライブ投稿・ボイス読み上げの実送信ゲート判定結果。
 */
export interface DiscordLiveGate {
  /**
   * 💡 実送信してよいか（live、または dry-run での明示 opt-in）。
   */
  enabled: boolean;
  /**
   * 💡 ATLAS_DISCORD_ALLOW_IN_DRY_RUN=on が指定されているか。
   */
  allowInDryRun: boolean;
  /**
   * ⚠️ opt-in 変数の値が on/off として解釈できない場合に真。
   * 安全側に倒して実送信は止め、起動時検証でエラーにする。
   */
  invalidAllowValue: boolean;
}

/**
 * 🔐 配信モードと opt-in 変数から、ライブ投稿・ボイス読み上げを
 * 実送信してよいか決める。dry-run では明示 opt-in が無い限り止める。
 */
export function resolveDiscordLiveGate(
  env: Record<string, string | undefined>,
  deliveryMode: 'dry-run' | 'live',
): DiscordLiveGate {
  const raw = env[DISCORD_ALLOW_IN_DRY_RUN_ENV]?.trim().toLowerCase();
  const allowInDryRun = raw === 'on' || raw === 'true';
  const invalidAllowValue =
    raw !== undefined &&
    raw !== '' &&
    !allowInDryRun &&
    raw !== 'off' &&
    raw !== 'false';
  return {
    enabled: deliveryMode === 'live' || allowInDryRun,
    allowInDryRun,
    invalidAllowValue,
  };
}

/**
 * 🗄️ ライブメッセージIDの永続化先。チャンネルごとに1件だけ持つ。
 */
export interface DiscordLiveMessageStore {
  /**
   * 🗄️ 保存済みメッセージID。無ければ null。
   */
  load(channelId: string): string | null;
  /**
   * 🗄️ メッセージIDを保存する（チャンネルごとに上書き）。
   */
  save(channelId: string, messageId: string): void;
  /**
   * 🗄️ 保存済みメッセージIDを消す（メッセージが消えた場合）。
   */
  clear(channelId: string): void;
  /**
   * 🚨 後始末。複数回呼んでも例外にしない。
   */
  close(): void;
}

/* 💡 Discord の snowflake は数字列。保存・読み戻しともこの形だけを通し、
   壊れた行や想定外の応答で編集先を誤らないようにする。
 */
function isSnowflake(value: unknown): value is string {
  return typeof value === 'string' && /^\d{1,32}$/.test(value);
}

/**
 * 🗄️ 同一DBファイル内のサーバー所有テーブルへ保存する永続化先。
 *
 * core のスキーマ版（schema_migrations）は上げない。テーブル追加は
 * CREATE TABLE IF NOT EXISTS のみで、旧ビルドへ戻しても余分な
 * テーブルが残るだけでDBはそのまま開ける（ロールバック互換）。
 * バックアップ（VACUUM INTO）にも通常のテーブルとして含まれる。
 */
export class SqliteDiscordLiveMessageStore implements DiscordLiveMessageStore {
  private readonly db: SqliteDatabase;
  private closed = false;

  constructor(dbPath: string) {
    this.db = new SqliteDatabase(dbPath, {create: true});
    try {
      this.db.exec(
        'PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; ' +
          'CREATE TABLE IF NOT EXISTS discord_live_messages (' +
          'channel_id TEXT PRIMARY KEY, ' +
          'message_id TEXT NOT NULL, ' +
          'updated_at TEXT NOT NULL)',
      );
    } catch (err) {
      try {
        this.db.close();
      } catch {
        /*
         * 💡 二重クローズは無視する
         */
      }
      throw err;
    }
  }

  load(channelId: string): string | null {
    const row = this.db
      .query(
        'SELECT message_id FROM discord_live_messages WHERE channel_id = ?',
      )
      .get(channelId);
    return isSnowflake(row?.message_id) ? row.message_id : null;
  }

  save(channelId: string, messageId: string): void {
    if (!isSnowflake(messageId)) return;
    this.db
      .query(
        'INSERT INTO discord_live_messages ' +
          '(channel_id, message_id, updated_at) VALUES (?, ?, ?) ' +
          'ON CONFLICT(channel_id) DO UPDATE SET ' +
          'message_id = excluded.message_id, ' +
          'updated_at = excluded.updated_at',
      )
      .run(channelId, messageId, new Date().toISOString());
  }

  clear(channelId: string): void {
    this.db
      .query('DELETE FROM discord_live_messages WHERE channel_id = ?')
      .run(channelId);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}

/**
 * 💡 プロセス内だけに保持する永続化先（:memory: DB や永続化に
 * 失敗した場合のフォールバック。再起動では引き継がれない）。
 */
export class MemoryDiscordLiveMessageStore implements DiscordLiveMessageStore {
  private readonly ids = new Map<string, string>();

  load(channelId: string): string | null {
    return this.ids.get(channelId) ?? null;
  }

  save(channelId: string, messageId: string): void {
    if (isSnowflake(messageId)) this.ids.set(channelId, messageId);
  }

  clear(channelId: string): void {
    this.ids.delete(channelId);
  }

  close(): void {
    this.ids.clear();
  }
}

/**
 * 💡 DBパスに応じた永続化先を作る。:memory: は別接続では共有
 * できないためプロセス内保持に倒す。
 */
export function openDiscordLiveMessageStore(
  dbPath: string,
): DiscordLiveMessageStore {
  if (dbPath === ':memory:') return new MemoryDiscordLiveMessageStore();
  return new SqliteDiscordLiveMessageStore(dbPath);
}

/**
 * 💬 永続化付きライブ投稿の生成オプション。
 */
export interface PersistentDiscordLivePosterOptions {
  token: string;
  channelId: string;
  store: DiscordLiveMessageStore;
  /**
   * 🧪 テスト用の差し替え口。既定は実 fetch。
   */
  fetchFn?: LiveFetch;
}

/* 💡 delivery の DiscordLivePoster はメッセージIDをプロセス内だけで
   持ち、永続化の口が無いため、再起動のたびに新規投稿が増えていた。
   Embed 生成は delivery の buildLiveEmbed を共用し、投稿・編集と
   ID永続化だけをこちらで担う。delivery 側に永続化の口ができたら
   そちらへ寄せる。
 */
/**
 * 💬 ライブメッセージの投稿・編集。保存済みIDがあれば編集から始め、
 * メッセージが消えている場合（404）だけ新規投稿してIDを保存し直す。
 * それ以外の編集失敗ではIDを保持して例外にし、次回に編集を再試行
 * する（一時的な失敗で新規メッセージを増やさないため）。
 */
export class PersistentDiscordLivePoster {
  private readonly token: string;
  private readonly channelId: string;
  private readonly store: DiscordLiveMessageStore;
  private readonly fetchFn: LiveFetch;
  private messageId: string | null | undefined;
  private inFlight = false;

  constructor(opts: PersistentDiscordLivePosterOptions) {
    this.token = opts.token;
    this.channelId = opts.channelId;
    this.store = opts.store;
    this.fetchFn = opts.fetchFn ?? ((url, init) => fetch(url, init));
  }

  /**
   * 💬 現在の要約でライブメッセージを投稿または編集する。
   * 前回の更新が終わっていない場合は重ねて送らず skipped を返す。
   */
  async update(
    snapshot: LiveSnapshot,
  ): Promise<'posted' | 'edited' | 'skipped'> {
    if (this.inFlight) return 'skipped';
    this.inFlight = true;
    try {
      return await this.updateOnce(snapshot);
    } finally {
      this.inFlight = false;
    }
  }

  private async updateOnce(
    snapshot: LiveSnapshot,
  ): Promise<'posted' | 'edited'> {
    if (this.messageId === undefined) {
      this.messageId = this.store.load(this.channelId);
    }
    const body = JSON.stringify({embeds: [buildLiveEmbed(snapshot)]});
    const headers = {
      Authorization: `Bot ${this.token}`,
      'Content-Type': 'application/json',
    };
    if (this.messageId) {
      const res = await this.fetchFn(
        `https://discord.com/api/v10/channels/${this.channelId}` +
          `/messages/${this.messageId}`,
        {method: 'PATCH', headers, body},
      );
      if (res.ok) return 'edited';
      if (res.status !== 404) {
        throw new Error(
          `Discordライブ投稿の編集に失敗しました (HTTP ${res.status})。` +
            '保存済みメッセージIDは保持し、次回に編集を再試行します。',
        );
      }
      /* 💡 メッセージが削除されている。保存済みIDを消してから
         新規投稿し直す。
       */
      this.messageId = null;
      this.store.clear(this.channelId);
    }
    const res = await this.fetchFn(
      `https://discord.com/api/v10/channels/${this.channelId}/messages`,
      {method: 'POST', headers, body},
    );
    if (!res.ok) {
      throw new Error(`Discordライブ投稿に失敗しました (HTTP ${res.status})`);
    }
    const data = (await res.json()) as {id?: unknown};
    if (!isSnowflake(data.id)) {
      throw new Error(
        'Discordライブ投稿の応答からメッセージIDを取得できませんでした。' +
          '次回更新で新規投稿になる可能性があります。',
      );
    }
    this.messageId = data.id;
    this.store.save(this.channelId, data.id);
    return 'posted';
  }
}
