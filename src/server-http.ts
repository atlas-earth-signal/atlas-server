/* ==============================
   HTTP共通部品
   ============================== */
/* ------------------
   SSEハブ、レート制限、DTO、本文読み取り、時刻・ページング解析など、
   ルーティング本体（app.ts）から分離した共通部品。
   ------------------ */
import {createHash, timingSafeEqual} from 'node:crypto';
import type {
  ApprovalRequest,
  AtlasEvent,
} from '@atlas-earth-signal/earth-signal-core';
import {sourceMeta} from '@atlas-earth-signal/earth-signal-ingest';
import {publicEventDto, type PublicPolicy} from './public-policy.ts';

type Listener = (data: string) => void;

/**
 * -----------------------------------------------------------------
 * 再生リングバッファ付きSSE pub/sub。全メッセージに単調増加する
 * id（SSEの`id:`フィールド）が付き、再接続クライアントは
 * Last-Event-IDを送ってそれ以降を全て受け取る。欠落がバッファより
 * 古い場合は`resync`イベントを受け取る（クライアントはストリームを
 * 信頼せず一覧APIを再取得しなければならない）。
 * -----------------------------------------------------------------
 */
export class EventHub {
  private listeners = new Set<Listener>();
  private buffer: {id: number; data: string}[] = [];
  private seq = 0;
  private readonly bufferSize: number;

  constructor(bufferSize = 500) {
    this.bufferSize = bufferSize;
  }
  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  publish(type: string, payload: unknown): number {
    const id = ++this.seq;
    const data = `id: ${id}\nevent: ${type}\ndata: ${JSON.stringify(payload)}\n\n`;
    if (this.bufferSize > 0) {
      this.buffer.push({id, data});
      if (this.buffer.length > this.bufferSize) {
        this.buffer.splice(0, this.buffer.length - this.bufferSize);
      }
    }
    for (const fn of [...this.listeners]) {
      /* ------------------
         送信に失敗したリスナーは即座に外す。閉じた接続への
         enqueue例外を握り潰して残すと、死んだリスナーが
         publishのたびに例外を投げ続ける。
         ------------------ */
      try {
        fn(data);
      } catch {
        this.listeners.delete(fn);
      }
    }
    return id;
  }
  /**
   * ------------------
   * lastEventIdより後のメッセージ。既に追い出された分があればgap=true。
   * ------------------
   */
  replay(lastEventId: number): {messages: string[]; gap: boolean} {
    /* ------------------
       再起動でseqが巻き戻ると、クライアントの古い大きな
       Last-Event-IDは現在のseqより大きくなる。その場合は
       「最新」ではなく欠落としてresyncさせる。
       ------------------ */
    if (lastEventId === this.seq) return {messages: [], gap: false};
    if (lastEventId > this.seq) {
      return {messages: this.buffer.map(m => m.data), gap: true};
    }
    const oldest = this.buffer[0]?.id;
    if (oldest === undefined || lastEventId < oldest - 1) {
      return {messages: this.buffer.map(m => m.data), gap: true};
    }
    return {
      messages: this.buffer.filter(m => m.id > lastEventId).map(m => m.data),
      gap: false,
    };
  }
  get size(): number {
    return this.listeners.size;
  }
  get lastId(): number {
    return this.seq;
  }
}

/**
 * --------------------------------------------------------------
 * 公開面向け固定窓・IPごとのレート制限。
 * 認証済み（viewer以上）呼び出し元とヘルスチェックは免除。
 * --------------------------------------------------------------
 */
export class RateLimiter {
  private buckets = new Map<string, {count: number; resetAt: number}>();
  /*
   * ------------------
   * バケット数の上限（新規IPの洪水でMapが無制限に育たない）。
   * ------------------
   */
  private static readonly MAX_BUCKETS = 10_000;
  private readonly limit: number;
  private readonly windowSec: number;

  constructor(limit: number, windowSec: number) {
    this.limit = limit;
    this.windowSec = windowSec;
  }
  check(rawIp: string, nowMs: number): {ok: boolean; retryAfterSec: number} {
    if (this.limit <= 0) return {ok: true, retryAfterSec: 0};
    /* ------------------
       キーは長さを切り詰める。X-Forwarded-For由来の巨大文字列を
       そのままMapキーにすると、キー自体でメモリを圧迫できる。
       ------------------ */
    const ip = rawIp.slice(0, 64);
    const existing = this.buckets.get(ip);
    if (!existing || existing.resetAt <= nowMs) {
      if (!existing && this.buckets.size >= RateLimiter.MAX_BUCKETS) {
        /* ------------------
           まず期限切れを掃除し、それでも満杯なら最も古い
           バケットを退避する（Mapは挿入順）。
           ------------------ */
        while (this.buckets.size >= RateLimiter.MAX_BUCKETS) {
          const oldest = this.buckets.keys().next().value;
          if (oldest === undefined) break;
          this.buckets.delete(oldest);
        }
      }
      this.buckets.set(ip, {count: 1, resetAt: nowMs + this.windowSec * 1000});
      return {ok: true, retryAfterSec: 0};
    }
    existing.count++;
    if (existing.count <= this.limit) return {ok: true, retryAfterSec: 0};
    return {
      ok: false,
      retryAfterSec: Math.max(1, Math.ceil((existing.resetAt - nowMs) / 1000)),
    };
  }
  /*
   * ------------------
   * 現在のバケット数（テスト・運用確認用）。
   * ------------------
   */
  get bucketCount(): number {
    return this.buckets.size;
  }
}

/**
 * ------------------
 * 管理DTO: 認証済み運用者向けに全て。
 * ------------------
 */
/* ------------------
   管理DTO専用の全公開ポリシー。publicEventDto自体がマスクを
   強制するようになったため、認証済み運用者向けには明示的に
   全て見えるポリシーで基礎DTOを作る。
   ------------------ */
const ADMIN_POLICY: PublicPolicy = {
  eewMode: 'full',
  isPublicSource: () => true,
  internalSourceIds: () => [],
  maskEvent: event => event,
};

/**
 * ------------------
 * 管理者向けイベントDTO。内部情報源IDやメタデータを含む全項目を出す。
 * ------------------
 */
export function adminEventDto(e: AtlasEvent) {
  const meta = sourceMeta(e.sourceId);
  return {
    ...publicEventDto(e, ADMIN_POLICY),
    source: meta
      ? {
          displayName: meta.displayName,
          attribution: meta.attribution,
          coverageNote: meta.coverageNote,
        }
      : null,
    sourceId: e.sourceId,
    externalId: e.externalId,
    fingerprint: e.fingerprint,
    metadata: e.metadata,
    incidentId: e.incidentId ?? null,
    incidentPrimary: e.incidentPrimary ?? false,
    incidentRepresentative: e.incidentRepresentative ?? false,
    incidentSources: e.sources ?? [],
    firstSeenAt: e.firstSeenAt,
    lastSeenAt: e.lastSeenAt,
    expiresAt: e.expiresAt,
  };
}

/**
 * ------------------
 * operator以上の呼び出し元向け承認DTO（イベントスナップショットは管理DTO形式）。
 * ------------------
 */
export function approvalDto(a: ApprovalRequest) {
  return {
    id: a.id,
    eventId: a.eventId,
    sourceId: a.sourceId,
    kind: a.kind,
    transition: a.transition,
    severity: a.severity,
    initialSync: a.initialSync,
    status: a.status,
    event: adminEventDto(a.event),
    createdAt: a.createdAt,
    expiresAt: a.expiresAt,
    decidedAt: a.decidedAt,
    decidedByRole: a.decidedByRole,
    decisionNote: a.decisionNote,
    note: a.decisionNote,
  };
}

/**
 * ------------------
 * JSON応答を作る。Content-Typeとnosniffを必ず付ける。
 * ------------------
 */
export function json(
  body: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      ...extraHeaders,
    },
  });
}

/**
 * ----------------------------------------------------------------
 * ETag＋Cache-Control付き公開GET応答。一致するIf-None-Match
 * （完全一致、弱い比較、一覧、*）では本文なし304を返し、
 * ポーリングクライアントやCDNが安価に再検証できる。
 * ----------------------------------------------------------------
 */
export function cachedJson(
  req: Request,
  body: unknown,
  maxAgeSec: number,
): Response {
  const text = JSON.stringify(body);
  const etag = `"${createHash('sha256').update(text).digest('hex')}"`;
  const headers = {
    ETag: etag,
    'Cache-Control': `public, max-age=${maxAgeSec}`,
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  };
  const inm = req.headers.get('if-none-match');
  if (
    inm &&
    inm.split(',').some(tag => {
      const t = tag.trim().replace(/^W\//, '');
      return t === '*' || t === etag;
    })
  ) {
    return new Response(null, {status: 304, headers});
  }
  return new Response(text, {
    status: 200,
    headers: {'Content-Type': 'application/json; charset=utf-8', ...headers},
  });
}

/**
 * ------------------
 * エラー応答を作る。機械可読なcodeと日本語messageの組で返す。
 * ------------------
 */
export function errorJson(
  code: string,
  message: string,
  status: number,
): Response {
  return json({error: {code, message}}, status);
}

/**
 * ------------------
 * トークンを定数時間で比較する。長さの違いで早期終了しない。
 * ------------------
 */
export function tokenEquals(presented: string, expected: string): boolean {
  const a = createHash('sha256').update(presented).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}

/**
 * ------------------
 * ページングoffsetの上限。これを超える指定は400で断る。
 * ------------------
 */
export const MAX_OFFSET = 1_000_000;
/**
 * ------------------
 * limit／offsetが不正なときに返す案内文。許容範囲を明示する。
 * ------------------
 */
export const PAGING_HINT =
  'limit は1〜500の整数、offset は0〜1000000の整数で指定してください。';

/**
 * ------------------
 * 厳密なlimit/offset解析。null = 不正（黙って丸めない）。
 * ------------------
 */
export function parsePaging(url: URL): {limit: number; offset: number} | null {
  const limitRaw = url.searchParams.get('limit');
  const offsetRaw = url.searchParams.get('offset');
  if (limitRaw !== null && !/^\d+$/.test(limitRaw)) return null;
  if (offsetRaw !== null && !/^\d+$/.test(offsetRaw)) return null;
  const limit = limitRaw === null ? 100 : Number(limitRaw);
  const offset = offsetRaw === null ? 0 : Number(offsetRaw);
  if (limit < 1 || limit > 500 || offset > MAX_OFFSET) return null;
  return {limit, offset};
}

/**
 * ------------------
 * JSON本文読み取りの結果。成功時は値、失敗時はそのまま返すエラー応答を持つ。
 * ------------------
 */
export type JsonBodyResult =
  {ok: true; body: Record<string, unknown>} | {ok: false; response: Response};

/* ------------------
   サイズ上限付きで本文バイト列を読む。Content-Lengthの申告に
   頼らず、ストリームを読みながら上限を超えた時点で打ち切る
   （chunked送信で全量をメモリへ読んでから判定しない）。
   ------------------ */
/**
 * ------------------
 * リクエスト本文を上限付きで読む。上限を超えたらnullを返し、読み切らない。
 * ------------------
 */
export async function readBodyBytes(
  req: Request,
  maxBytes: number,
): Promise<Uint8Array | null> {
  const declared = Number(req.headers.get('content-length') ?? 0);
  if (Number.isFinite(declared) && declared > maxBytes) return null;
  if (!req.body) {
    const buf = new Uint8Array(await req.arrayBuffer());
    return buf.byteLength > maxBytes ? null : buf;
  }
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const {done, value} = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * ------------------
 * 厳格なサイズ上限付きでJSONオブジェクト本文を読む（メモリDoS対策）。
 * ------------------
 */
export async function readJsonBody(
  req: Request,
  maxBytes = 64 * 1024,
): Promise<JsonBodyResult> {
  const buf = await readBodyBytes(req, maxBytes);
  if (buf === null) {
    return {
      ok: false,
      response: errorJson(
        'PAYLOAD_TOO_LARGE',
        `リクエストボディが大きすぎます（上限 ${maxBytes} バイト）。`,
        413,
      ),
    };
  }
  const text = new TextDecoder().decode(buf);
  if (!text.trim()) return {ok: true, body: {}};
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return {ok: true, body: parsed as Record<string, unknown>};
    }
  } catch {
    /*
     * ------------------
     * フォールスルー
     * ------------------
     */
  }
  return {
    ok: false,
    response: errorJson(
      'VALIDATION_ERROR',
      'リクエストボディはJSONオブジェクトで指定してください。',
      400,
    ),
  };
}

/**
 * ------------------
 * 例外を投げず不正なエスケープを報告するdecodeURIComponent。
 * ------------------
 */
export function safeDecode(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

/**
 * ------------------------------------------------------------------
 * アーカイブのfrom/to境界を解析する。日付のみはJST真夜中を意味し、
 * 日時はオフセット（Zまたは+09:00）必須。素朴な日時は以前
 * サーバーのローカルタイムゾーンで解釈されていたため、同じクエリでも
 * ホストTZ次第で異なる範囲を返していた。
 * ------------------------------------------------------------------
 */
export function parseTimeBound(raw: string): Date | null {
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    const d = new Date(`${raw}T00:00:00+09:00`);
    if (Number.isNaN(d.getTime())) return null;
    /* ------------------
       2026-02-30のような存在しない暦日はDateが翌月へ繰り上げて
       しまうため、JSTで読み戻して一致するか確認する。
       ------------------ */
    const back = new Date(d.getTime() + 9 * 3600_000)
      .toISOString()
      .slice(0, 10);
    return back === raw ? d : null;
  }
  if (!/(?:Z|[+-]\d{2}:?\d{2})$/i.test(raw)) return null;
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * ------------------
 * 公開SSEの同時接続上限。超えた接続は503で断る。
 * ------------------
 */
export const MAX_SSE_LISTENERS = 200;
/**
 * ------------------
 * 承認リクエストの状態一覧。status絞り込みの検証に使う。
 * ------------------
 */
export const APPROVAL_STATUSES: readonly string[] = [
  'pending',
  'approved',
  'rejected',
  'expired',
];
/**
 * ------------------
 * イベントの状態一覧。status絞り込みの検証に使う。
 * ------------------
 */
export const EVENT_STATUSES: readonly string[] = [
  'active',
  'resolved',
  'expired',
];

/**
 * ------------------
 * Discord interactionのEd25519署名を検証する（生公開キーhex）。
 * ------------------
 */
export async function verifyDiscordSignature(
  publicKeyHex: string,
  signatureHex: string,
  timestamp: string,
  body: string,
): Promise<boolean> {
  try {
    if (
      !/^[0-9a-f]{64}$/i.test(publicKeyHex) ||
      !/^[0-9a-f]{128}$/i.test(signatureHex) ||
      !timestamp
    )
      return false;
    const hex = (h: string) =>
      Uint8Array.from(h.match(/.{2}/g)!.map(b => parseInt(b, 16)));
    // ------------------
    // Ed25519用SPKI DERプレフィックス＋生32バイト公開キー。
    // ------------------
    const spki = new Uint8Array([
      0x30,
      0x2a,
      0x30,
      0x05,
      0x06,
      0x03,
      0x2b,
      0x65,
      0x70,
      0x03,
      0x21,
      0x00,
      ...hex(publicKeyHex),
    ]);
    const key = await crypto.subtle.importKey(
      'spki',
      spki,
      {name: 'Ed25519'},
      false,
      ['verify'],
    );
    return await crypto.subtle.verify(
      {name: 'Ed25519'},
      key,
      hex(signatureHex),
      new TextEncoder().encode(timestamp + body),
    );
  } catch {
    return false;
  }
}
