import {createReadStream, realpathSync, statSync} from 'node:fs';
import {extname, join, sep} from 'node:path';
import {Readable} from 'node:stream';
import {
  canonicalKind,
  contentHash,
  decideTransition,
  JP_PREFECTURES,
  decodeArchiveCursor,
  DELIVERY_DECISION_KINDS,
  fingerprint,
  inferSeverity,
  roleRank,
  SEVERITIES,
  type ApprovalRequest,
  type ApprovalStatus,
  type AtlasConfig,
  type AtlasEvent,
  type DeliveryDecisionKind,
  type EventInput,
  type Lifecycle,
  type Logger,
  type Role,
  type Severity,
  type Store,
} from '@atlas-earth-signal/earth-signal-core';
import {
  adapterById,
  sanitizeEvents,
  SOURCES,
  sourceMeta,
} from '@atlas-earth-signal/earth-signal-ingest';
import {
  botContextFromInteraction,
  handleBotCommand,
  parseBotCommand,
  renderAtlasEventCardSvg,
  tryRenderSvgPng,
  type SubscriptionStore,
} from '@atlas-earth-signal/earth-signal-delivery';
import {handleTileRequest, TileSource} from './tiles.ts';
import {redactSensitiveText, safeErrorMessage} from './redact.ts';
import {buildOpsStatus} from './ops-status.ts';
import {
  publicEventDto,
  resolvePublicPolicy,
  type PublicPolicy,
} from './public-policy.ts';
import {CompatApi} from './compat.ts';
import {SseFrameQueue} from './sse-stream.ts';
import {
  APPROVAL_STATUSES,
  EVENT_STATUSES,
  EventHub,
  MAX_SSE_LISTENERS,
  RateLimiter,
  adminEventDto,
  approvalDto,
  cachedJson,
  errorJson,
  json,
  PAGING_HINT,
  parsePaging,
  parseTimeBound,
  readBodyBytes,
  readJsonBody,
  safeDecode,
  tokenEquals,
  verifyDiscordSignature,
} from './server-http.ts';

export {publicEventDto, resolvePublicPolicy, type PublicPolicy};

/* ------------------
   静的コンソール配信のContent-Type。拡張子で判定し、未知の
   拡張子はapplication/octet-streamとして扱う（ブラウザに
   内容推測させないためX-Content-Type-Optionsも併せて付ける）。
   ------------------ */
const STATIC_CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.webmanifest': 'application/manifest+json',
};

/* ------------------
   配信可能な静的ファイル1件。pathは実パス解決済みで、
   コンソール配下にあることが確認できている。
   ------------------ */
interface StaticFile {
  path: string;
  size: number;
  mtimeMs: number;
}

/* ------------------
   コンソール配下の相対パスを実パスへ解決する。シンボリック
   リンク経由でコンソール外へ出る場合と、ファイルでない場合は
   nullを返して配信しない。
   ------------------ */
function resolveStaticFile(
  consoleDir: string,
  decoded: string,
): StaticFile | null {
  try {
    const root = realpathSync(consoleDir);
    const real = realpathSync(join(root, decoded));
    if (real !== root && !real.startsWith(root + sep)) return null;
    const stat = statSync(real);
    if (!stat.isFile()) return null;
    return {path: real, size: stat.size, mtimeMs: stat.mtimeMs};
  } catch {
    /*
     * ------------------
     * 無いファイルは呼び出し元のフォールバックへ
     * ------------------
     */
    return null;
  }
}

/* ------------------
   Rangeヘッダー（単一範囲のみ）を解釈する。不正な指定や
   複数範囲は無視して全体を返し、範囲外だけ416にする。
   ------------------ */
function parseByteRange(
  header: string | null,
  size: number,
): {start: number; end: number} | 'unsatisfiable' | null {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || (match[1] === '' && match[2] === '')) return null;
  if (size === 0) return 'unsatisfiable';
  if (match[1] === '') {
    /*
     * ------------------
     * 末尾Nバイト指定（bytes=-N）
     * ------------------
     */
    const suffix = Number(match[2]);
    if (suffix === 0) return 'unsatisfiable';
    return {start: Math.max(0, size - suffix), end: size - 1};
  }
  const start = Number(match[1]);
  const end = match[2] === '' ? size - 1 : Math.min(Number(match[2]), size - 1);
  if (start >= size || end < start) return 'unsatisfiable';
  return {start, end};
}

/* ------------------
   静的ファイル1件をストリームで返す。全量をメモリへ読まず、
   Range・条件付きリクエスト（ETag／更新時刻）にも応じる。
   HEADではヘッダーだけを返し本文は送らない。
   ------------------ */
function staticFileResponse(
  req: Request,
  file: StaticFile,
  cacheControl: string,
): Response {
  const etag = `W/"${file.size}-${Math.floor(file.mtimeMs)}"`;
  const headers: Record<string, string> = {
    'Content-Type':
      STATIC_CONTENT_TYPES[extname(file.path).toLowerCase()] ??
      'application/octet-stream',
    'Cache-Control': cacheControl,
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    'Accept-Ranges': 'bytes',
    ETag: etag,
    'Last-Modified': new Date(file.mtimeMs).toUTCString(),
  };
  const ifNoneMatch = req.headers.get('if-none-match');
  const ifModifiedSince = req.headers.get('if-modified-since');
  if (
    (ifNoneMatch !== null &&
      ifNoneMatch
        .split(',')
        .map(value => value.trim())
        .includes(etag)) ||
    (ifNoneMatch === null &&
      ifModifiedSince !== null &&
      Math.floor(file.mtimeMs / 1000) <=
        Math.floor(Date.parse(ifModifiedSince) / 1000))
  ) {
    return new Response(null, {status: 304, headers});
  }
  /* ------------------
     If-Rangeが現在のETag／更新時刻と一致しない場合は、古い
     部分応答を継ぎ足させず全体を返し直す。
     ------------------ */
  const ifRange = req.headers.get('if-range');
  const rangeApplies =
    ifRange === null ||
    ifRange === etag ||
    Math.floor(file.mtimeMs / 1000) <= Math.floor(Date.parse(ifRange) / 1000);
  const range = rangeApplies
    ? parseByteRange(req.headers.get('range'), file.size)
    : null;
  if (range === 'unsatisfiable') {
    return new Response('指定された範囲は配信できません。', {
      status: 416,
      headers: {
        ...headers,
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Range': `bytes */${file.size}`,
      },
    });
  }
  const start = range?.start ?? 0;
  const end = range?.end ?? file.size - 1;
  headers['Content-Length'] = String(Math.max(0, end - start + 1));
  if (range) headers['Content-Range'] = `bytes ${start}-${end}/${file.size}`;
  if (req.method === 'HEAD' || file.size === 0) {
    return new Response(null, {status: range ? 206 : 200, headers});
  }
  const stream = createReadStream(file.path, {start, end});
  return new Response(Readable.toWeb(stream) as unknown as BodyInit, {
    status: range ? 206 : 200,
    headers,
  });
}

/**
 * ------------------
 * createAppの依存。ストア・設定・ロガーと、承認解放や遷移通知などの配線先を受け取る。
 * ------------------
 */
export interface AppDeps {
  store: Store;
  config: AtlasConfig;
  logger: Logger;
  /**
   * ------------------
   * ビルド済みコンソール（index.html＋assets）を含むディレクトリ（あれば）。
   * ------------------
   */
  consoleDir?: string | null;
  /**
   * -------------------------------------------------------------
   * 承認済みリクエストを配信へ解放する（mainがこれを
   * Delivery.releaseApprovalへ配線する）。監査遷移の後に呼ばれる。
   * -------------------------------------------------------------
   */
  onApprovalApproved?: (approval: ApprovalRequest, now: Date) => void;
  /**
   * ----------------------------------------------------------------
   * apply=trueでの生ペイロード再処理により生じた遷移向けの
   * 配信＋SSEフック（スケジューラフックと同じ形）。
   * ----------------------------------------------------------------
   */
  onTransition?: (
    event: AtlasEvent,
    transition: Lifecycle,
    ctx: {initialSync: boolean; duplicateOf?: string | null},
  ) => void;
  /**
   * ------------------
   * テスト用の時計差し替え。
   * ------------------
   */
  now?: () => Date;
  /**
   * ------------------
   * 自前ホストタイルソースの差し替え（テスト用）。既定では設定パスを開く。
   * ------------------
   */
  tileSource?: TileSource | null;
  /*
   * ------------------
   * 互換マスター実行時取得の差し替え（テスト用）
   * ------------------
   */
  fetchFn?: typeof fetch;
  forecastPauseMs?: number;
  /*
   * ------------------
   * 互換API集約フレーム合流待ちの差し替え（テスト用）
   * ------------------
   */
  aggregateCoalesceMs?: number;
  /*
   * ------------------
   * SSE滞留の切断猶予の差し替え（テスト用、ミリ秒）
   * ------------------
   */
  sseStallGraceMs?: number;
}

export {
  EventHub,
  RateLimiter,
  adminEventDto,
  approvalDto,
  verifyDiscordSignature,
} from './server-http.ts';

/**
 * ------------------
 * HTTPハンドラ一式を組み立てる。戻り値のhandleをnode:http変換層やテストから直接呼ぶ。
 * ------------------
 */
export function createApp(deps: AppDeps) {
  const {store, config, logger} = deps;
  // -----------------------------------------------------------
  // 自前ホストタイル: 起動時に1度開く。設定済みだが使えないソースは、
  // 黙って空白の地図にせず即座に失敗させる。
  // -----------------------------------------------------------
  const tileSource =
    deps.tileSource !== undefined
      ? deps.tileSource
      : config.mapTileSource
        ? new TileSource(config.mapTileSource, config.mapTileSourceAttribution)
        : null;
  if (tileSource) {
    logger.info('self-hosted tile source ready', {
      kind: tileSource.info.kind,
      format: tileSource.info.format,
      minZoom: tileSource.info.minZoom,
      maxZoom: tileSource.info.maxZoom,
    });
    if (!tileSource.info.attribution) {
      logger.warn(
        '自前ホストタイルの帰属表示が未設定です。地図上に帰属表示が出ません。' +
          'ATLAS_MAP_TILE_SOURCE_ATTRIBUTION を設定するか、MBTiles の metadata に attribution を入れてください' +
          '（多くのタイルライセンスで帰属表示は必須です）。',
        {},
      );
    }
  }
  const hub = new EventHub(config.sseReplayBufferSize);
  const policy = resolvePublicPolicy(config);
  /*
   * ------------------
   * a2s互換API層（既定無効）
   * ------------------
   */
  const compat = new CompatApi({
    store,
    config,
    logger,
    policy,
    now: deps.now,
    fetchFn: deps.fetchFn,
    forecastPauseMs: deps.forecastPauseMs,
    aggregateCoalesceMs: deps.aggregateCoalesceMs,
    sseStallGraceMs: deps.sseStallGraceMs,
  });
  const rateLimiter = new RateLimiter(
    config.publicRateLimitCount,
    config.publicRateLimitWindowSec,
  );
  const now = deps.now ?? (() => new Date());

  /**
   * ---------------------------------------------------------------
   * Bearerトークンまたはx-atlas-tokenから呼び出し元のロールを解決する。
   * トークンが一切設定されていない場合 = ループバック限定互換モード
   * （設定では非ループバックbindに管理トークンを要求する）:
   * 呼び出し元はadminだが、管理DTOには提示トークンが依然必要で、
   * 公開面は既定で公開のまま保たれる。
   * ---------------------------------------------------------------
   */
  function resolveRole(req: Request): {role: Role; presented: boolean} {
    const header = req.headers.get('authorization') ?? '';
    const token = header.startsWith('Bearer ')
      ? header.slice(7)
      : req.headers.get('x-atlas-token');
    const presented = header !== '' || token !== null;
    const configured: [Role, string | null][] = [
      ['admin', config.adminToken],
      ['operator', config.operatorToken],
      ['viewer', config.viewerToken],
    ];
    if (!configured.some(([, t]) => t)) return {role: 'admin', presented};
    if (!presented || !token) return {role: 'anonymous', presented};
    for (const [role, expected] of configured) {
      if (expected && tokenEquals(token, expected)) return {role, presented};
    }
    return {role: 'anonymous', presented};
  }

  /**
   * ------------------
   * 管理DTO: viewer以上で、かつトークンが提示された場合のみ。
   * ------------------
   */
  function wantsAdminDto(req: Request): boolean {
    const {role, presented} = resolveRole(req);
    return presented && roleRank(role) >= roleRank('viewer');
  }

  /**
   * ------------------
   * ロールゲート: 未認証なら401、認証済みだが不足なら403。
   * ------------------
   */
  function requireRole(
    req: Request,
    min: Role,
  ): {role: Role} | {response: Response} {
    const {role} = resolveRole(req);
    if (roleRank(role) >= roleRank(min)) return {role};
    return {
      response:
        role === 'anonymous'
          ? errorJson(
              'UNAUTHENTICATED',
              '認証が必要です。Authorization: Bearer <トークン> を付けてください' +
                '（トークンが違う場合もこのエラーになります）。',
              401,
            )
          : errorJson(
              'FORBIDDEN',
              `この操作には ${min} 以上の権限が必要です。権限のあるトークンで再試行してください。`,
              403,
            ),
    };
  }

  /**
   * ---------------------------------------------------------------
   * GET /api/v1/events＋/api/v1/archive共通ハンドラ。
   * フィルタ: kind（単一）／kinds（カンマ一覧）、severity（完全一致）／
   * minSeverity、status、source、from/to（発生期間）、since
   * （最終確認差分取得）、q（アーカイブキーワード）、limit/offset、
   * カーソルページング。公開呼び出し元には公開ポリシーがSQLで適用され
   * （内部ソース／EEW-offを除外）、EEW summaryマスキングも受ける。
   * viewer以上のトークン呼び出し元は全てを受け取る。
   * ---------------------------------------------------------------
   */
  function handleEventList(
    req: Request,
    url: URL,
    opts: {keyword: boolean},
  ): Response {
    const paging = parsePaging(url);
    if (!paging) return errorJson('VALIDATION_ERROR', PAGING_HINT, 400);
    const kinds: string[] = [];
    for (const raw of [
      ...(url.searchParams.get('kind') ? [url.searchParams.get('kind')!] : []),
      ...(url.searchParams.get('kinds')?.split(',') ?? []),
    ]
      .map(v => v.trim())
      .filter(Boolean)) {
      const kind = canonicalKind(raw);
      if (!kind) {
        return errorJson(
          'VALIDATION_ERROR',
          `kind=${JSON.stringify(raw)} は未知の種別です。種別名の綴りを確認してください。`,
          400,
        );
      }
      if (!kinds.includes(kind)) kinds.push(kind);
    }
    const severity = url.searchParams.get('severity');
    if (severity && !(SEVERITIES as readonly string[]).includes(severity)) {
      return errorJson(
        'VALIDATION_ERROR',
        `severity は ${SEVERITIES.join(' / ')} のいずれかで指定してください。`,
        400,
      );
    }
    const minSeverity = url.searchParams.get('minSeverity');
    if (
      minSeverity &&
      !(SEVERITIES as readonly string[]).includes(minSeverity)
    ) {
      return errorJson(
        'VALIDATION_ERROR',
        `minSeverity は ${SEVERITIES.join(' / ')} のいずれかで指定してください。`,
        400,
      );
    }
    const status = url.searchParams.get('status');
    if (status && !EVENT_STATUSES.includes(status)) {
      return errorJson(
        'VALIDATION_ERROR',
        `status は ${EVENT_STATUSES.join(' / ')} のいずれかで指定してください。`,
        400,
      );
    }
    const fromRaw = url.searchParams.get('from');
    const toRaw = url.searchParams.get('to');
    const sinceRaw = url.searchParams.get('since');
    const from = fromRaw ? parseTimeBound(fromRaw) : null;
    const to = toRaw ? parseTimeBound(toRaw) : null;
    const since = sinceRaw ? parseTimeBound(sinceRaw) : null;
    if ((fromRaw && !from) || (toRaw && !to) || (sinceRaw && !since)) {
      return errorJson(
        'VALIDATION_ERROR',
        'from/to/since は日付（2026-12-12 = 日本時間の0時）か、' +
          'タイムゾーン付き日時（2026-12-12T00:00:00+09:00 / ...Z）で指定してください。' +
          'タイムゾーン無しの日時はサーバーのTZで解釈が変わるため受け付けません。',
        400,
      );
    }
    if (from && to && from.getTime() > to.getTime()) {
      return errorJson(
        'VALIDATION_ERROR',
        'from は to より前の時刻を指定してください。',
        400,
      );
    }
    if (from && to && to.getTime() - from.getTime() > 10 * 366 * 86400_000) {
      return errorJson(
        'VALIDATION_ERROR',
        '検索期間が長すぎます（上限10年）。期間を絞ってください。',
        400,
      );
    }
    const q = opts.keyword
      ? (url.searchParams.get('q') ?? undefined)
      : undefined;
    if (q !== undefined && q.length > 200) {
      return errorJson(
        'VALIDATION_ERROR',
        'q（キーワード）は200文字以内で指定してください。',
        400,
      );
    }
    const cursor = url.searchParams.get('cursor') ?? undefined;
    if (cursor !== undefined && !decodeArchiveCursor(cursor)) {
      return errorJson(
        'VALIDATION_ERROR',
        'cursor が不正です。前回応答の nextCursor をそのまま指定してください。',
        400,
      );
    }
    const admin = wantsAdminDto(req);
    const sourceId = url.searchParams.get('source') ?? undefined;
    // --------------------------------------------------------------
    // 未知／内部ソースで絞る公開呼び出し元には空ページを返し、
    // どの内部idが存在するかの判定材料にさせない。
    // 管理呼び出し元には黙った空一覧でなくタイプミスエラーを返す。
    // --------------------------------------------------------------
    if (sourceId && admin && !sourceMeta(sourceId)) {
      return errorJson(
        'VALIDATION_ERROR',
        `source=${JSON.stringify(sourceId)} は未知の情報源IDです。GET /api/v1/sources で確認してください。`,
        400,
      );
    }
    if (sourceId && !admin && !policy.isPublicSource(sourceId)) {
      const empty = {items: [], total: 0, ...paging, nextCursor: null};
      return cachedJson(req, empty, config.publicCacheMaxAgeSec);
    }
    // ---------------------------------------------------------------
    // listEvents＋事後フィルタでなくsearchArchiveを使い、隠れた行を
    // SQLで除外する: LIMIT後の事後フィルタでは公開ページが短くなり、
    // オフセットで可視行を飛ばしていた。
    // ---------------------------------------------------------------
    const {items, total, nextCursor} = store.searchArchive({
      from: from?.toISOString(),
      to: to?.toISOString(),
      updatedSince: since?.toISOString(),
      sourceId,
      kinds: kinds.length ? kinds : undefined,
      severity: (severity as Severity | null) ?? undefined,
      minSeverity: (minSeverity as Severity | null) ?? undefined,
      status: status ?? undefined,
      q: q || undefined,
      excludeSourceIds: admin ? undefined : policy.internalSourceIds(),
      // ----------------------------------------------------------
      // 公開一覧は経路横断事象ごとに代表1件を示し、認証済み運用者は
      // 全メンバーの報告を見る。
      // ----------------------------------------------------------
      includeDuplicates: admin,
      excludeKinds: !admin && policy.eewMode === 'off' ? ['eew'] : undefined,
      cursor,
      ...paging,
    });
    const body = {
      items: admin
        ? items.map(adminEventDto)
        : items
            .map(e => policy.maskEvent(e))
            .filter((e): e is AtlasEvent => e !== null)
            .flatMap(e => {
              const dto = publicEventDto(e, policy);
              return dto ? [dto] : [];
            }),
      total,
      ...paging,
      nextCursor,
    };
    return admin
      ? json(body)
      : cachedJson(req, body, config.publicCacheMaxAgeSec);
  }

  const PUBLIC_PATHS = new Set([
    '/api/v1/events',
    '/api/v1/archive',
    '/api/v1/sources',
    '/api/v1/stream',
    '/api/v1/console-config',
    '/api/v1/console-geo',
  ]);
  function isPublicSurface(path: string): boolean {
    return (
      PUBLIC_PATHS.has(path) ||
      /^\/api\/v1\/events\/[^/]+\/image\.(svg|png)$/.test(path)
    );
  }
  function clientIp(req: Request, remoteIp?: string | null): string {
    if (config.trustProxy) {
      const xff = req.headers.get('x-forwarded-for');
      const first = xff?.split(',')[0]?.trim();
      /* ------------------
         IPらしい形だけをキーにする。任意の巨大文字列を
         レート制限キーにするとMapを圧迫できる。
         ------------------ */
      if (first && first.length <= 45 && /^[0-9a-fA-F:.]+$/.test(first))
        return first;
    }
    return remoteIp ?? 'unknown';
  }

  /**
   * -------------------------------------------------------------
   * 外側ハンドラ: CORS（許可リストオリジンのみ、プリフライト）と
   * 公開面レート制限が内側ルータを包む。CORSは呼び出し元オリジンが
   * ATLAS_CORS_ORIGINSに列挙されない限り無効で、許可されない
   * オリジンには単にCORSヘッダーが付かない。
   * -------------------------------------------------------------
   */
  async function handle(
    req: Request,
    remoteIp?: string | null,
  ): Promise<Response> {
    const url = new URL(req.url);
    /* ------------------
       互換面を先に処理する: そのパス（/v1/*、/health）は
       コンソール／APIパスと重ならず、独自のBearerトークン認証と
       クライアント別レート制限を持ち、CORSヘッダーを決して
       受け取らない（サーバー側クライアント専用）。無効時は
       パスは通常の404へ抜ける。
       ------------------ */
    if (
      compat.enabled &&
      (url.pathname === '/health' || url.pathname.startsWith('/v1/'))
    ) {
      return compat.handle(req, url, remoteIp);
    }
    const origin = req.headers.get('origin');
    const corsAllowed = origin !== null && config.corsOrigins.includes(origin);
    const corsHeaders: Record<string, string> = corsAllowed
      ? {
          'Access-Control-Allow-Origin': origin,
          Vary: 'Origin',
          'Access-Control-Expose-Headers': 'ETag, Retry-After',
        }
      : {};
    if (
      req.method === 'OPTIONS' &&
      req.headers.get('access-control-request-method')
    ) {
      return new Response(null, {
        status: 204,
        headers: corsAllowed
          ? {
              ...corsHeaders,
              'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
              'Access-Control-Allow-Headers':
                'Authorization, Content-Type, X-Atlas-Token, ' +
                'Last-Event-ID, If-None-Match',
              'Access-Control-Max-Age': '86400',
            }
          : {Vary: 'Origin'},
      });
    }
    if (isPublicSurface(url.pathname) && !wantsAdminDto(req)) {
      const verdict = rateLimiter.check(
        clientIp(req, remoteIp),
        now().getTime(),
      );
      if (!verdict.ok) {
        const res = errorJson(
          'RATE_LIMITED',
          '公開APIへのリクエストが多すぎます。Retry-After ヘッダーの秒数だけ待って再試行してください。',
          429,
        );
        res.headers.set('Retry-After', String(verdict.retryAfterSec));
        for (const [k, v] of Object.entries(corsHeaders)) res.headers.set(k, v);
        return res;
      }
    }
    const res = await handleInner(req);
    for (const [k, v] of Object.entries(corsHeaders)) res.headers.set(k, v);
    return res;
  }

  async function handleInner(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;
    try {
      if (
        path === '/healthz' &&
        (req.method === 'GET' || req.method === 'HEAD')
      ) {
        // ------------------
        // 意図的に内部構成を何も明かさない。
        // ------------------
        return json({status: 'ok'});
      }
      if (path === '/api/v1/console-config' && req.method === 'GET') {
        // ----------------------------------------------------------
        // 公開安全なコンソール設定のみ（トークン、内部ソースのエンドポイント、
        // ファイルシステムパスは含まない）。提供元タイルURLはブラウザが
        // 直接取得し、決してプロキシしない。自前ホストレイヤーは
        // このサーバーが/tiles/で配信する。
        // ----------------------------------------------------------
        const c = config;
        return cachedJson(
          req,
          {
            map: {
              tilesEnabled: c.mapTilesEnabled,
              defaultLayer: c.mapTileLayer,
              customTileUrl: c.mapTileUrl,
              customAttribution: c.mapTileAttribution,
              selfHosted: tileSource
                ? {
                    attribution: tileSource.info.attribution,
                    minZoom: tileSource.info.minZoom,
                    maxZoom: tileSource.info.maxZoom,
                    format: tileSource.info.format,
                  }
                : null,
            },
          },
          config.publicCacheMaxAgeSec,
        );
      }
      if (path === '/api/v1/console-geo' && req.method === 'GET') {
        // ----------------------------------------------------------
        // 常時表示モードの震度分布図用に、都道府県形状（Natural Earth、
        // パブリックドメイン）をそのまま渡す。コンソールはパッケージ
        // 境界の都合で @atlas-earth-signal/earth-signal-core を直接読めないため、HTTPで配る。
        // ----------------------------------------------------------
        return cachedJson(
          req,
          {
            prefectures: JP_PREFECTURES,
            attribution: '地図データ: Natural Earth',
          },
          config.publicCacheMaxAgeSec,
        );
      }
      if (path === '/api/v1/events' && req.method === 'GET') {
        return handleEventList(req, url, {keyword: false});
      }
      if (path === '/api/v1/archive' && req.method === 'GET') {
        return handleEventList(req, url, {keyword: true});
      }
      if (path === '/api/v1/ops/status' && req.method === 'GET') {
        // -----------------------------------------------------------
        // 運用者向けヘルス要約: 古い／エラー中のソース、ダイジェストと
        // 承認の滞留、最近の配信失敗、DBサイズ、時計。
        // /healthzはロードバランサ向けの素の生存確認のまま。
        // -----------------------------------------------------------
        const gate = requireRole(req, 'operator');
        if ('response' in gate) return gate.response;
        return json(buildOpsStatus(store, config, now()));
      }
      if (path === '/api/v1/sources' && req.method === 'GET') {
        const admin = wantsAdminDto(req);
        const items = SOURCES.filter(
          src => admin || policy.isPublicSource(src.id),
        ).map(src => {
          const state = store.getSourceState(src.id);
          const base = {
            id: src.id,
            displayName: src.displayName,
            attribution: src.attribution,
            coverageNote: src.coverageNote,
            implementation: src.implementation,
            visibility: policy.isPublicSource(src.id) ? 'public' : 'internal',
            health:
              src.implementation === 'implemented'
                ? state.health
                : 'not-implemented',
            lastSuccessAt: state.lastSuccessAt,
          };
          return admin
            ? {
                ...base,
                providerName: src.providerName,
                requiresCredential: src.requiresCredential,
                consecutiveFailures: state.consecutiveFailures,
                lastAttemptAt: state.lastAttemptAt,
                lastErrorClass: state.lastErrorClass,
                // ------------------
                // 保存されたエラーテキストには認証情報を含むURLが埋め込まれ得る。
                // ------------------
                lastError: state.lastError
                  ? redactSensitiveText(state.lastError)
                  : null,
                nextRunAt: state.nextRunAt,
                circuitOpenUntil: state.circuitOpenUntil,
                lastItemCount: state.lastItemCount,
              }
            : base;
        });
        return admin
          ? json({items})
          : cachedJson(req, {items}, config.publicCacheMaxAgeSec);
      }
      if (path === '/api/v1/deliveries' && req.method === 'GET') {
        const gate = requireRole(req, 'operator');
        if ('response' in gate) return gate.response;
        const paging = parsePaging(url);
        if (!paging) return errorJson('VALIDATION_ERROR', PAGING_HINT, 400);
        if (paging.offset > 10_000) {
          return errorJson(
            'VALIDATION_ERROR',
            'offset は10000以内で指定してください（古いジョブの調査はDBバックアップ側で行ってください）。',
            400,
          );
        }
        const includePayload = url.searchParams.get('includePayload') === '1';
        // -------------------------------------------------------------
        // ペイロードは既定で省略する: 100ジョブ×全ペイロードは重い応答で、
        // 詰まったキューを切り分ける運用者にペイロードが必要なことは稀。
        // ?includePayload=1で明示的に含める。
        // -------------------------------------------------------------
        const items = store
          .listDeliveries(paging.limit + paging.offset)
          .slice(paging.offset)
          .map(job => {
            const {payload, lastError, ...rest} = job;
            return {
              ...rest,
              lastError: lastError ? redactSensitiveText(lastError) : null,
              payloadBytes: new TextEncoder().encode(payload).length,
              ...(includePayload ? {payload} : {}),
            };
          });
        return json({items, ...paging});
      }
      if (path === '/api/v1/delivery-decisions' && req.method === 'GET') {
        const gate = requireRole(req, 'operator');
        if ('response' in gate) return gate.response;
        // -----------------------------------------------------------
        // スロットリング／集約監査: 即時、集約、繰越、相殺、破棄の対比と、
        // 保留中ダイジェストのカウンタ。
        // -----------------------------------------------------------
        const paging = parsePaging(url);
        if (!paging) return errorJson('VALIDATION_ERROR', PAGING_HINT, 400);
        const decision = url.searchParams.get('decision');
        if (
          decision &&
          !(DELIVERY_DECISION_KINDS as readonly string[]).includes(decision)
        ) {
          return errorJson(
            'VALIDATION_ERROR',
            `decision は ${DELIVERY_DECISION_KINDS.join(' / ')} のいずれかで指定してください。`,
            400,
          );
        }
        const sourceId = url.searchParams.get('source') ?? undefined;
        if (sourceId && !sourceMeta(sourceId)) {
          return errorJson(
            'VALIDATION_ERROR',
            `source=${JSON.stringify(sourceId)} は未知の情報源IDです。GET /api/v1/sources で確認してください。`,
            400,
          );
        }
        const filters = {
          decision: (decision as DeliveryDecisionKind | null) ?? undefined,
          sourceId,
        };
        return json({
          items: store.listDecisions({...filters, ...paging}),
          total: store.countDecisions(filters),
          ...paging,
          stats: store.deliveryStats(),
          // --------------------------------------------------------
          // `pending`項目一覧はない: ストア読み取りは無制限（保留中ダイジェスト
          // 全項目）で、このエンドポイントは常に先頭200件しか示さなかった。
          // pendingBuckets＋statsが要約を担う。
          // --------------------------------------------------------
          pendingBuckets: store.pendingDigestBuckets(),
        });
      }
      if (path === '/api/v1/approvals' && req.method === 'GET') {
        const gate = requireRole(req, 'operator');
        if ('response' in gate) return gate.response;
        const paging = parsePaging(url);
        if (!paging) return errorJson('VALIDATION_ERROR', PAGING_HINT, 400);
        const status = url.searchParams.get('status');
        if (status && !APPROVAL_STATUSES.includes(status)) {
          return errorJson(
            'VALIDATION_ERROR',
            `status は ${APPROVAL_STATUSES.join(' / ')} のいずれかで指定してください。`,
            400,
          );
        }
        store.expireApprovals(now());
        const {items, total} = store.listApprovals({
          status: (status as ApprovalStatus | null) ?? undefined,
          ...paging,
        });
        return json({items: items.map(approvalDto), total, ...paging});
      }
      const approvalAction = path.match(
        /^\/api\/v1\/approvals\/([^/]+)\/(approve|reject)$/,
      );
      if (approvalAction && req.method === 'POST') {
        const gate = requireRole(req, 'operator');
        if ('response' in gate) return gate.response;
        const parsedBody = await readJsonBody(req);
        if (!parsedBody.ok) return parsedBody.response;
        const note = parsedBody.body.note ?? null;
        if (note !== null && (typeof note !== 'string' || note.length > 500)) {
          return errorJson(
            'VALIDATION_ERROR',
            'note は500文字以内の文字列で指定してください。',
            400,
          );
        }
        const id = safeDecode(approvalAction[1]!);
        if (id === null) {
          return errorJson(
            'VALIDATION_ERROR',
            'URLのID部分のパーセントエンコーディングが不正です。IDを正しくエンコードして再試行してください。',
            400,
          );
        }
        const action = approvalAction[2] as 'approve' | 'reject';
        const at = now();
        store.expireApprovals(at);
        if (!store.getApproval(id)) {
          return errorJson(
            'NOT_FOUND',
            '指定された承認リクエストが見つかりません。IDを確認してください。',
            404,
          );
        }
        const decided = store.decideApproval(
          id,
          action === 'approve' ? 'approved' : 'rejected',
          gate.role,
          note,
          at,
        );
        if (!decided) {
          return errorJson(
            'CONFLICT',
            'この承認リクエストは既に判定済みか期限切れです。一覧を再読み込みしてください。',
            409,
          );
        }
        if (action === 'approve') {
          try {
            deps.onApprovalApproved?.(decided, at);
          } catch (err) {
            logger.error('approval release failed', {
              approvalId: id,
              error: safeErrorMessage(err),
            });
            // ----------------------------------------------------------
            // 承認は既に承認済みとして記録されているため、approveの再試行は
            // 409を返し再解放できない。運用者が手動で照合できるようidを
            // 提示する（operations参照）。
            // ----------------------------------------------------------
            return errorJson(
              'INTERNAL_ERROR',
              `承認は記録されましたが配信への解放に失敗しました（承認ID: ${id}）。` +
                '再承認はできません。サーバーログを確認し、必要なら手動で再送してください。',
              500,
            );
          }
        }
        return json(approvalDto(decided));
      }
      if (path === '/api/v1/raw-payloads' && req.method === 'GET') {
        const gate = requireRole(req, 'operator');
        if ('response' in gate) return gate.response;
        const paging = parsePaging(url);
        if (!paging) return errorJson('VALIDATION_ERROR', PAGING_HINT, 400);
        const sourceId = url.searchParams.get('source') ?? undefined;
        if (sourceId && !sourceMeta(sourceId)) {
          return errorJson(
            'VALIDATION_ERROR',
            `source=${JSON.stringify(sourceId)} は未知の情報源IDです。GET /api/v1/sources で確認してください。`,
            400,
          );
        }
        // ------------------
        // メタデータのみ。生本文はAPIから決して返さない。
        // ------------------
        const {items, total} = store.listRawPayloads({sourceId, ...paging});
        return json({items, total, ...paging});
      }
      const reprocess = path.match(
        /^\/api\/v1\/raw-payloads\/([^/]+)\/reprocess$/,
      );
      if (reprocess && req.method === 'POST') {
        const gate = requireRole(req, 'operator');
        if ('response' in gate) return gate.response;
        const parsedBody = await readJsonBody(req);
        if (!parsedBody.ok) return parsedBody.response;
        const apply = parsedBody.body.apply ?? false;
        if (typeof apply !== 'boolean') {
          return errorJson(
            'VALIDATION_ERROR',
            'apply は true / false で指定してください。',
            400,
          );
        }
        if (apply && gate.role !== 'admin') {
          return errorJson(
            'FORBIDDEN',
            'apply=true（実際に反映する再処理）には admin 権限が必要です。' +
              'operator はドライラン（apply省略）のみ実行できます。',
            403,
          );
        }
        const payloadId = safeDecode(reprocess[1]!);
        if (payloadId === null) {
          return errorJson(
            'VALIDATION_ERROR',
            'URLのID部分のパーセントエンコーディングが不正です。IDを正しくエンコードして再試行してください。',
            400,
          );
        }
        const payload = store.getRawPayload(payloadId);
        if (!payload) {
          return errorJson(
            'NOT_FOUND',
            '指定された生ペイロードが見つかりません。IDを確認してください（保持期間切れで削除された可能性もあります）。',
            404,
          );
        }
        const adapter = adapterById(payload.sourceId);
        if (!adapter) {
          return errorJson(
            'UNPROCESSABLE',
            `情報源 ${payload.sourceId} にはポーリング用パーサが無いため再処理できません` +
              '（WebSocket系の情報源は再処理対象外です。通常の受信結果を確認してください）。',
            422,
          );
        }
        let inputs: EventInput[];
        try {
          inputs = sanitizeEvents(adapter.parse(payload.body));
        } catch (err) {
          // -----------------------------------------------------------
          // パーサメッセージはペイロード断片を引用し得る。運用者向けに
          // （秘匿化して）記録し、呼び出し元には汎用的な理由を返す。
          // -----------------------------------------------------------
          logger.warn('raw payload reprocess parse failed', {
            payloadId: payload.id,
            sourceId: payload.sourceId,
            error: safeErrorMessage(err).slice(0, 300),
          });
          return errorJson(
            'UNPROCESSABLE',
            '生ペイロードの解析に失敗しました。提供元の形式が変わった可能性があります。' +
              '詳細はサーバーログ（raw payload reprocess parse failed）を確認してください。',
            422,
          );
        }
        const at = now();
        interface Counts {
          new: number;
          updated: number;
          unchanged: number;
          recovered: number;
          expired: number;
        }
        const counts: Counts = {
          new: 0,
          updated: 0,
          unchanged: 0,
          recovered: 0,
          expired: 0,
        };
        let transitionErrors = 0;
        const examples: {
          transition: Lifecycle;
          kind: string;
          title: string;
          region: string | null;
          severity: Severity;
        }[] = [];
        if (apply) {
          for (const input of inputs) {
            const {event, transition, incident} = store.upsertEvent(input, at);
            counts[transition]++;
            if (examples.length < 10 && transition !== 'unchanged') {
              examples.push({
                transition,
                kind: event.kind,
                title: event.title,
                region: event.region,
                severity: event.severity,
              });
            }
            if (transition !== 'unchanged') {
              /* ------------------
                 フック失敗で途中終了すると部分適用のまま500になり、
                 再実行で遷移が重複する。イベント単位で隔離し、
                 失敗件数を応答に含めて最後まで適用する。
                 ------------------ */
              try {
                deps.onTransition?.(event, transition, {
                  initialSync: false,
                  duplicateOf: incident.duplicateOf,
                });
              } catch (err) {
                transitionErrors++;
                logger.error('reprocess transition hook failed', {
                  eventId: event.id,
                  error: safeErrorMessage(err),
                });
              }
            }
          }
        } else {
          // -------------------------------------------------------------
          // dry-run: 保存状態に対して遷移を予測し、同じペイロードの先行項目を
          // シミュレーションする（重複フィンガープリント）。
          // -------------------------------------------------------------
          const simulated = new Map<
            string,
            {
              status: AtlasEvent['status'];
              contentHash: string;
              metadata: Record<string, unknown>;
            }
          >();
          for (const input of inputs) {
            const fp = fingerprint(input);
            const hash = contentHash(input);
            const prev = simulated.get(fp) ?? store.getEventByFingerprint(fp);
            const transition = decideTransition(prev, input, hash);
            counts[transition]++;
            if (examples.length < 10 && transition !== 'unchanged') {
              examples.push({
                transition,
                kind: input.kind,
                title: input.title,
                region: input.region ?? null,
                severity: inferSeverity(input),
              });
            }
            simulated.set(fp, {
              status:
                (input.state ?? 'active') === 'resolved'
                  ? 'resolved'
                  : 'active',
              contentHash: hash,
              metadata: input.metadata ?? {},
            });
          }
        }
        return json({
          id: payload.id,
          sourceId: payload.sourceId,
          applied: apply,
          transitionErrors,
          total: inputs.length,
          counts,
          examples,
        });
      }
      const imageMatch = path.match(
        /^\/api\/v1\/events\/([^/]+)\/image\.(svg|png)$/,
      );
      if (imageMatch && req.method === 'GET') {
        const eventId = safeDecode(imageMatch[1]!);
        const event = eventId ? store.getEvent(eventId) : null;
        if (!event) {
          return errorJson(
            'NOT_FOUND',
            '指定されたイベントが見つかりません。IDと保持期間を確認してください。',
            404,
          );
        }
        // -------------------------------------------------------
        // 公開呼び出し元にはポリシーでマスクされたイベントを返す（内部
        // ソースとEEW-offは存在しないものと区別できず、EEW summaryは
        // マグニチュード／座標なしで描画される）。
        // -------------------------------------------------------
        const visible = wantsAdminDto(req) ? event : policy.maskEvent(event);
        if (!visible) {
          return errorJson(
            'NOT_FOUND',
            '指定されたイベントが見つかりません。IDと保持期間を確認してください。',
            404,
          );
        }
        const svg = renderAtlasEventCardSvg(visible, id => {
          const meta = sourceMeta(id);
          return {
            displayName: meta?.displayName ?? '情報源不明',
            attribution: meta?.attribution ?? null,
          };
        });
        if (imageMatch[2] === 'png') {
          const png =
            config.flashImagePng === 'auto'
              ? await tryRenderSvgPng(svg, {fontPath: config.flashFontPath})
              : null;
          if (!png) {
            return errorJson(
              'PNG_UNAVAILABLE',
              'PNG画像を生成できません（任意依存 @resvg/resvg-js とCJKフォントが必要です）。' +
                'image.svg を使うか、ATLAS_FLASH_FONT_PATH でフォントを指定してください。',
              501,
            );
          }
          return new Response(png as BodyInit, {
            headers: {
              'Content-Type': 'image/png',
              'Cache-Control': 'no-store',
              'Content-Security-Policy': "default-src 'none'; sandbox",
            },
          });
        }
        return new Response(svg, {
          headers: {
            'Content-Type': 'image/svg+xml; charset=utf-8',
            'Cache-Control': 'no-store',
            'Content-Security-Policy': "default-src 'none'; sandbox",
          },
        });
      }
      if (path === '/api/v1/discord/interactions' && req.method === 'POST') {
        // -----------------------------------------------------------
        // Discord interactionsエンドポイント（スラッシュコマンド）。
        // ATLAS_DISCORD_PUBLIC_KEY未設定なら無効。リクエストはトークンでなく
        // DiscordのEd25519署名で認証される。
        // -----------------------------------------------------------
        if (!config.discordPublicKey) {
          return errorJson(
            'NOT_FOUND',
            'このエンドポイントは有効化されていません。ATLAS_DISCORD_PUBLIC_KEY の設定を確認してください。',
            404,
          );
        }
        const signature = req.headers.get('x-signature-ed25519') ?? '';
        const timestamp = req.headers.get('x-signature-timestamp') ?? '';
        // -----------------------------------------------------------
        // リプレイ対策: 捕捉された署名済みリクエストが永遠に有効であっては
        // ならない。Discordのタイムスタンプはunix秒。
        // -----------------------------------------------------------
        const tsSec = Number(timestamp);
        if (
          !/^\d+$/.test(timestamp) ||
          Math.abs(now().getTime() / 1000 - tsSec) > 300
        ) {
          return errorJson(
            'UNAUTHENTICATED',
            '署名タイムスタンプが古すぎるか不正です（リプレイ防止のため±5分以内のみ受け付けます）。' +
              'サーバーの時計がずれていないか確認してください。',
            401,
          );
        }
        const buf = await readBodyBytes(req, 256 * 1024);
        if (buf === null) {
          return errorJson(
            'PAYLOAD_TOO_LARGE',
            'リクエストボディが大きすぎます（上限 262144 バイト）。本文を小さくして再試行してください。',
            413,
          );
        }
        const body = new TextDecoder().decode(buf);
        if (
          !(await verifyDiscordSignature(
            config.discordPublicKey,
            signature,
            timestamp,
            body,
          ))
        ) {
          return errorJson(
            'UNAUTHENTICATED',
            '署名検証に失敗しました。ATLAS_DISCORD_PUBLIC_KEY が正しいか確認してください。',
            401,
          );
        }
        let payload: {type?: number};
        try {
          payload = JSON.parse(body) as {type?: number};
        } catch {
          return errorJson(
            'VALIDATION_ERROR',
            'リクエストボディがJSONではありません。本文の形式を確認してください。',
            400,
          );
        }
        // ------------------
        // PING -> PONG
        // ------------------
        if (payload.type === 1) return json({type: 1});
        if (payload.type !== 2) {
          return errorJson(
            'VALIDATION_ERROR',
            '対応していない interaction type です。type の値を確認してください。',
            400,
          );
        }
        const parsed = parseBotCommand(payload);
        const subscriptions: SubscriptionStore = {
          list: (g, c) =>
            store
              .listDiscordSubscriptions(g, c)
              .map(k => canonicalKind(k))
              .filter(k => k !== null),
          subscribe: (g, c, kind, userId) =>
            store.subscribeDiscord(g, c, kind, userId, now()),
          unsubscribe: (g, c, kind) => store.unsubscribeDiscord(g, c, kind),
          channelsFor: kind => store.discordChannelsFor(kind),
        };
        const response = parsed.ok
          ? handleBotCommand(
              parsed.command,
              botContextFromInteraction(payload),
              {
                subscriptions,
                data: {
                  listEvents: f =>
                    store
                      .listEvents({kind: f.kind, limit: f.limit ?? 10})
                      .map(e => policy.maskEvent(e))
                      .filter((e): e is AtlasEvent => e !== null),
                  sourceStates: () =>
                    SOURCES.map(src => ({
                      sourceId: src.id,
                      health:
                        src.implementation === 'implemented'
                          ? store.getSourceState(src.id).health
                          : ('not-implemented' as const),
                    })),
                  describeSource: id => {
                    const meta = sourceMeta(id);
                    return {
                      displayName: meta?.displayName ?? '情報源不明',
                      attribution: meta?.attribution ?? null,
                    };
                  },
                },
              },
            )
          : {
              content: `コマンドを処理できませんでした: ${parsed.error}`,
              ephemeral: true,
            };
        return json({
          type: 4,
          data: {
            content: response.content,
            embeds: response.embed ? [response.embed] : undefined,
            flags: response.ephemeral ? 64 : undefined,
          },
        });
      }
      if (path === '/api/v1/stream' && req.method === 'GET') {
        if (hub.size >= MAX_SSE_LISTENERS) {
          return errorJson(
            'TOO_MANY_CONNECTIONS',
            `SSE接続数が上限（${MAX_SSE_LISTENERS}）に達しています。しばらく待って再接続してください。`,
            503,
          );
        }
        const lastIdRaw =
          req.headers.get('last-event-id') ??
          url.searchParams.get('lastEventId');
        let lastEventId: number | null = null;
        if (lastIdRaw !== null && lastIdRaw !== '') {
          if (!/^\d+$/.test(lastIdRaw)) {
            return errorJson(
              'VALIDATION_ERROR',
              'Last-Event-ID は0以上の整数で指定してください。',
              400,
            );
          }
          lastEventId = Number(lastIdRaw);
        }
        let unsubscribe: (() => void) | null = null;
        let heartbeat: ReturnType<typeof setInterval> | null = null;
        let cleanup = () => {};
        /* ------------------
           再生フレームはpullに合わせて順次送り、ReadableStreamの内部
           キューをリプレイ件数で埋めない。未読のライブ分は
           SseFrameQueueで滞留管理する: 取り込みの同期バースト
           （数百件）では切断せず、滞留が猶予を過ぎても解消せず
           排出も進まない接続だけを切断する（上限と根拠は
           sse-stream.ts参照）。ハートビートは滞留中は送らない。
           ------------------ */
        const replayFrames: string[] = [];
        let replayIndex = 0;
        let closed = false;
        /*
         * ------------------
         * 滞留切断時に閉じる対象。startで確定する。
         * ------------------
         */
        let streamController: ReadableStreamDefaultController<Uint8Array> | null =
          null;
        let wakePull: (() => void) | null = null;
        const enc = new TextEncoder();
        const notifyPull = () => {
          const wake = wakePull;
          wakePull = null;
          wake?.();
        };
        const close = (
          controller: ReadableStreamDefaultController<Uint8Array>,
        ) => {
          if (closed) return;
          closed = true;
          cleanup();
          notifyPull();
          try {
            controller.close();
          } catch {
            /*
             * ------------------
             * 既に閉じている
             * ------------------
             */
          }
        };
        const liveQueue = new SseFrameQueue({
          stallGraceMs: deps.sseStallGraceMs,
          onStall: () => {
            if (streamController) close(streamController);
          },
        });
        const pump = (
          controller: ReadableStreamDefaultController<Uint8Array>,
        ) => {
          while (!closed && (controller.desiredSize ?? 0) > 0) {
            let chunk: Uint8Array | undefined;
            if (replayIndex < replayFrames.length) {
              chunk = enc.encode(replayFrames[replayIndex]!);
              replayIndex++;
            } else {
              chunk = liveQueue.shift();
            }
            if (chunk === undefined) return;
            try {
              controller.enqueue(chunk);
            } catch (err) {
              closed = true;
              cleanup();
              notifyPull();
              throw err;
            }
          }
        };
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            streamController = controller;
            cleanup = () => {
              unsubscribe?.();
              unsubscribe = null;
              if (heartbeat) clearInterval(heartbeat);
              heartbeat = null;
              liveQueue.dispose();
              streamController = null;
            };
            const send = (frame: string) => {
              if (closed) return;
              try {
                liveQueue.push(frame);
              } catch (err) {
                /*
                 * ------------------
                 * ハード上限超過。接続を閉じてから発行元へ知らせる。
                 * ------------------
                 */
                close(controller);
                throw err;
              }
              notifyPull();
            };
            replayFrames.push(': connected\n\n');
            /* ------------------
               再生対象を確定する前に購読する。この同期処理中はpublishが
               割り込まないため、再生とライブの間に欠落や重複がない。
               ------------------ */
            unsubscribe = hub.subscribe(data => {
              try {
                send(data);
              } catch {
                cleanup();
              }
            });
            if (lastEventId !== null) {
              const {messages, gap} = hub.replay(lastEventId);
              if (gap) {
                replayFrames.push(
                  'event: resync\ndata: ' +
                    JSON.stringify({
                      reason: 'replay-gap',
                      message:
                        '欠落分がリプレイ範囲外です。一覧APIで全件を再取得してください。',
                    }) +
                    '\n\n',
                );
              }
              replayFrames.push(...messages);
            }
            heartbeat = setInterval(() => {
              /*
               * ------------------
               * 滞留中は送らない。滞留を圧迫せず切断材料にもしない。
               * ------------------
               */
              if (liveQueue.pushHeartbeat(': ping\n\n')) notifyPull();
            }, 25_000);
          },
          pull(controller) {
            pump(controller);
            if (
              !closed &&
              (controller.desiredSize ?? 0) > 0 &&
              replayIndex >= replayFrames.length &&
              liveQueue.length === 0
            ) {
              return new Promise<void>(resolve => {
                wakePull = resolve;
              }).then(() => pump(controller));
            }
          },
          cancel() {
            closed = true;
            cleanup();
            notifyPull();
          },
        });
        return new Response(stream, {
          headers: {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-store',
            Connection: 'keep-alive',
            'X-Content-Type-Options': 'nosniff',
            'X-Accel-Buffering': 'no',
          },
        });
      }
      if (
        path.startsWith('/tiles/') &&
        (req.method === 'GET' || req.method === 'HEAD')
      ) {
        return (
          handleTileRequest(tileSource, path, req) ??
          errorJson(
            'NOT_FOUND',
            'タイルが見つかりません。ズームと座標を確認してください。',
            404,
          )
        );
      }
      // -------------------------------------------------------------
      // 既知ルートだがメソッド違い: パスのタイプミスを探させる素の404でなく、
      // その旨（405）を伝える。
      // -------------------------------------------------------------
      const knownRoute =
        path === '/healthz' ||
        /^\/api\/v1\/(events|archive|sources|deliveries|delivery-decisions|approvals|raw-payloads|stream|console-config|console-geo|ops\/status|discord\/interactions)$/.test(
          path,
        ) ||
        /^\/api\/v1\/(approvals\/[^/]+\/(approve|reject)|raw-payloads\/[^/]+\/reprocess|events\/[^/]+\/image\.(svg|png))$/.test(
          path,
        ) ||
        path.startsWith('/tiles/');
      if (knownRoute) {
        return errorJson(
          'METHOD_NOT_ALLOWED',
          `${req.method} はこのエンドポイントでは使えません。メソッドを確認してください。`,
          405,
        );
      }
      if (path.startsWith('/api/')) {
        return errorJson(
          'NOT_FOUND',
          '指定されたAPIエンドポイントが存在しません。パスを確認してください。',
          404,
        );
      }
      // ---------------------------------------------------------------
      // 静的コンソール（拡張子なしパスだけSPAフォールバックし、欠けた
      // アセットはJS/CSSとして配信されるHTMLでなく本物の404にする）。
      // ---------------------------------------------------------------
      if (deps.consoleDir && (req.method === 'GET' || req.method === 'HEAD')) {
        const rel = path === '/' ? 'index.html' : path.slice(1);
        const decoded = safeDecode(rel);
        if (
          decoded !== null &&
          !decoded.split('/').includes('..') &&
          !decoded.includes('\\') &&
          !decoded.split('/').some(seg => seg.startsWith('.'))
        ) {
          /* ------------------
             シンボリックリンク経由でコンソール外へ出られないよう、
             実パスがコンソール配下にある場合だけ配信する。
             ドットファイルも配信しない。
             ------------------ */
          const file = resolveStaticFile(deps.consoleDir, decoded);
          if (file) {
            return staticFileResponse(
              req,
              file,
              decoded.startsWith('assets/')
                ? 'public, max-age=31536000, immutable'
                : 'no-cache',
            );
          }
          if (!/\.[a-z0-9]+$/i.test(decoded)) {
            const index = resolveStaticFile(deps.consoleDir, 'index.html');
            if (index) return staticFileResponse(req, index, 'no-cache');
          }
        }
      }
      if (path === '/') {
        return new Response(
          'ATLAS APIは起動しています。Webコンソールを使う場合は ATLAS_CONSOLE_DIR で静的ファイルの場所を指定して再起動してください。' +
            'APIは /api/v1/events、死活確認は /healthz です。\n',
          {headers: {'Content-Type': 'text/plain; charset=utf-8'}},
        );
      }
      return errorJson(
        'NOT_FOUND',
        '指定されたパスが存在しません。パスを確認してください。',
        404,
      );
    } catch (err) {
      logger.error('request failed', {
        method: req.method,
        path,
        error: safeErrorMessage(err),
      });
      return errorJson(
        'INTERNAL_ERROR',
        'サーバー内部でエラーが発生しました。サーバーログ（request failed）を確認してください。',
        500,
      );
    }
  }

  return {handle, hub, policy, compat};
}
