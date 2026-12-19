/* ==============================
   a2s互換API層
   ============================== */
/* ------------------
   a2sコントラクト（GET /v1/events、/v1/status、/v1/stream、
   /v1/master/<name>、/health）向けに作られたクライアント用の互換面:
   Webサイトとボット群等の既存クライアント。ATLAS_COMPAT_API=onでない限り無効。
   各クライアントは固有のBearerトークンで認証し、その面ポリシーが
   許可するソースだけを見る: 既定ではカタログの公開ソース、内部
   （opt-in）ソースはそのクライアントへ明示的に許可された場合のみ、
   EEWはクライアント設定の詳細度（既定summary）で見る。
   運用とポリシーの詳細はdocs/compat-api.md参照。
   ------------------ */
import {createHash, timingSafeEqual} from 'node:crypto';
import {gzipSync} from 'node:zlib';
import {existsSync, readFileSync, statSync} from 'node:fs';
import {join} from 'node:path';
import {
  KINDS,
  decodeArchiveCursor,
  encodeArchiveCursor,
  type AtlasConfig,
  type AtlasEvent,
  type CompatClientConfig,
  type Lifecycle,
  type Logger,
  type Store,
} from '@atlas-earth-signal/earth-signal-core';
import {SOURCES, sourceMeta} from '@atlas-earth-signal/earth-signal-ingest';
import {
  renderAtlasEventCardSvg,
  tryRenderSvgPng,
} from '@atlas-earth-signal/earth-signal-delivery';
import {maskEewSummary, type PublicPolicy} from './public-policy.ts';
import {redactSensitiveText, safeErrorMessage} from './redact.ts';
import {SseFrameQueue} from './sse-stream.ts';

import {
  COMPAT_VERSION,
  LIST_KINDS,
  MAX_LIMIT,
  MAX_SSE_LISTENERS,
  QUAKE_RETENTION_MS,
  REPLAY_EXCLUDED,
  RETENTION_MS,
  SNAPSHOT_KINDS,
  aggregateGroupOf,
  arr,
  clientSeesSource,
  compatDtos,
  compatEventDto,
  foldGroup,
  hiddenSourceIds,
  isoMs,
  num,
  obj,
  parseKawabouNames,
  sha,
  str,
  strList,
  stripRowid,
  type CompatClientView,
  type KawabouNames,
  type Obj,
} from './compat-dto.ts';
import {
  COMPARE_MODELS,
  FORECAST_CAPITALS,
  MASTER_BY_NAME,
  MASTER_DATASETS,
  type CompareModel,
  type DayPair,
  type ForecastCapital,
  type RuntimeCache,
} from './compat-master-data.ts';
export {
  COMPAT_KINDS,
  COMPAT_VERSION,
  clientSeesSource,
  compatDtos,
  compatEventDto,
  compatKey,
  parseKawabouNames,
  type CompatClientView,
  type CompatDtoOptions,
  type KawabouNames,
} from './compat-dto.ts';
export {
  FORECAST_CAPITALS,
  MASTER_DATASETS,
  type ForecastCapital,
  type MasterDataset,
} from './compat-master-data.ts';

/* ==============================
   互換API本体
   ============================== */
/**
 * ------------------
 * CompatApiの依存。ストア・設定・ロガー・公開ポリシーとテスト用の差し替え口。
 * ------------------
 */
export interface CompatDeps {
  store: Store;
  config: AtlasConfig;
  logger: Logger;
  policy: PublicPolicy;
  now?: () => Date;
  fetchFn?: typeof fetch;
  /*
   * ------------------
   * テスト用に短縮できる取得間隔
   * ------------------
   */
  forecastPauseMs?: number;
  /* ------------------
     集約単位フレームの合流待ち（ms）。同一ポーリングで複数市区町村が
     同時に遷移すると、畳み込み単位ごとにほぼ同一のフレームが連続し
     クライアント側で重複投稿になるため、短時間だけ束ねて最終状態を
     1フレームで送る。0で無効（即時送信）。
     ------------------ */
  aggregateCoalesceMs?: number;
  /*
   * ------------------
   * SSE滞留の切断猶予の差し替え（テスト用、ミリ秒）
   * ------------------
   */
  sseStallGraceMs?: number;
}

interface SseListener {
  client: CompatClientView;
  send: (frame: string) => void;
  /*
   * ------------------
   * 合流待ちの集約フレーム（グループキーごと）
   * ------------------
   */
  pendingAggregate: Map<
    string,
    {
      event: AtlasEvent;
      transition: Lifecycle;
      timer: ReturnType<typeof setTimeout>;
    }
  >;
}

function compatJson(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      ...headers,
    },
  });
}
function compatError(error: string, status: number): Response {
  return compatJson({error}, status);
}
function tokenEquals(presented: string, expected: string): boolean {
  const a = createHash('sha256').update(presented).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}

/**
 * ------------------
 * a2s互換API本体。認証・レート制限・一覧・SSE・マスター配信を担う。
 * ------------------
 */
export class CompatApi {
  private listeners = new Set<SseListener>();
  private rateBuckets = new Map<string, {count: number; resetAt: number}>();
  private staticCache = new Map<string, {mtimeMs: number; body: string}>();
  private masterCountCache = new Map<
    string,
    {mtimeMs: number; count: number | null}
  >();
  private amedasCache: RuntimeCache | null = null;
  private amedasInflight: Promise<RuntimeCache | null> | null = null;
  /*
   * ------------------
   * 取得失敗後の再試行抑制（上流を叩き続けない）
   * ------------------
   */
  private amedasNextRetryAtMs = 0;
  private forecastNextRetryAtMs = 0;
  private forecastCache:
    | (RuntimeCache & {
        perSourceFetchedAt: Record<string, number>;
      })
    | null = null;
  private forecastInflight: Promise<RuntimeCache | null> | null = null;
  private kawabouNamesCache: {mtimeMs: number; names: KawabouNames} | null =
    null;

  private readonly deps: CompatDeps;

  constructor(deps: CompatDeps) {
    this.deps = deps;
  }

  get enabled(): boolean {
    return this.deps.config.compatApi;
  }
  get listenerCount(): number {
    return this.listeners.size;
  }
  private now(): Date {
    return this.deps.now ? this.deps.now() : new Date();
  }
  private fetchFn(): typeof fetch {
    return this.deps.fetchFn ?? fetch;
  }

  /*
   * ------------------
   * 認証とレート制限
   * ------------------
   */
  /* ------------------
     Bearerトークンは、設定済み全クライアントに対して定数時間で比較する
     （一致しても早期終了せず、タイミングでどのクライアントに一致したか
     漏らさない）。トークン値は決して記録も保存もしない。匿名アクセスは
     公開ソースのみ＋summary EEWの、別途明示的なopt-inであり、
     プロキシで公開リスナーと認証済みリスナーを分ける構成向け。
     ------------------ */
  private authenticate(
    req: Request,
    remoteIp?: string | null,
  ): {client: CompatClientView; rateKey: string} | null {
    const header = req.headers.get('authorization');
    /* ------------------
       Authorizationヘッダーが提示されているのにBearer形式でない
       （Basic、空トークン、壊れた形式）場合は、匿名アクセスへ
       倒さず認証失敗にする。倒すと、トークンを送ったつもりの
       クライアントが黙って公開範囲だけを見続ける。
       ------------------ */
    const bearer = header?.match(/^Bearer[ \t]+([^ \t]+)[ \t]*$/i);
    if (header !== null && !bearer) return null;
    const presented = bearer?.[1] ?? '';
    let matched: CompatClientConfig | null = null;
    if (presented) {
      for (const client of this.deps.config.compatClients) {
        if (tokenEquals(presented, client.token)) matched = client;
      }
    }
    if (matched) {
      return {
        client: {...matched, anonymous: false},
        rateKey: `client:${matched.name}`,
      };
    }
    if (presented) return null;
    if (!this.deps.config.compatAllowAnonymous) return null;
    return {
      client: {
        name: 'anonymous',
        eewMode: 'summary',
        sources: [],
        masters: null,
        rateLimitPerMin: this.deps.config.compatAnonymousRateLimitPerMin,
        anonymous: true,
      },
      rateKey: `anonymous:${(remoteIp ?? 'unknown').slice(0, 64)}`,
    };
  }

  private rateCheck(
    key: string,
    limitPerMin: number,
  ): {ok: boolean; retryAfterSec: number} {
    if (limitPerMin <= 0) return {ok: true, retryAfterSec: 0};
    const nowMs = this.now().getTime();
    const bucket = this.rateBuckets.get(key);
    if (!bucket || bucket.resetAt <= nowMs) {
      if (!bucket && this.rateBuckets.size >= 10_000) {
        /* ------------------
           期限切れを掃除しても満杯なら最古を退避する。
           未期限切れの新規IP洪水でMapが無制限に育たない。
           ------------------ */
        while (this.rateBuckets.size >= 10_000) {
          const oldest = this.rateBuckets.keys().next().value;
          if (oldest === undefined) break;
          this.rateBuckets.delete(oldest);
        }
      }
      this.rateBuckets.set(key, {count: 1, resetAt: nowMs + 60_000});
      return {ok: true, retryAfterSec: 0};
    }
    bucket.count++;
    if (bucket.count <= limitPerMin) {
      return {ok: true, retryAfterSec: 0};
    }
    return {
      ok: false,
      retryAfterSec: Math.max(1, Math.ceil((bucket.resetAt - nowMs) / 1000)),
    };
  }

  /*
   * ------------------
   * 河川・ダム名称マスタの読込
   * ------------------
   */
  private kawabouNames(): KawabouNames | null {
    const dir = this.deps.config.compatMasterDir;
    if (!dir) return null;
    const file = join(dir, 'kawabou-names.json');
    try {
      const mtimeMs = statSync(file).mtimeMs;
      if (this.kawabouNamesCache?.mtimeMs === mtimeMs) {
        return this.kawabouNamesCache.names;
      }
      const names = parseKawabouNames(JSON.parse(readFileSync(file, 'utf8')));
      this.kawabouNamesCache = {mtimeMs, names};
      return names;
    } catch {
      /*
       * ------------------
       * 無い・壊れている場合は暫定名で出す
       * ------------------
       */
      return null;
    }
  }

  /*
   * ------------------
   * 現在集合の取得
   * ------------------
   */
  private currentEvents(
    client: CompatClientView,
    opts: {
      kind?: string;
      excludeKinds?: string[];
      sourceId?: string;
      sinceIso?: string;
      cursor?: string;
      limit: number;
    },
  ): {dtos: Obj[]; nextCursor: string | null; rawCount: number} {
    const listSinceIso = new Date(
      this.now().getTime() -
        (opts.kind === 'quake' ? QUAKE_RETENTION_MS : RETENTION_MS),
    ).toISOString();
    const {items, nextCursor} = this.deps.store.listCurrentEvents({
      kinds: opts.kind ? [opts.kind] : undefined,
      excludeKinds: [
        ...(opts.excludeKinds ?? []),
        ...(client.eewMode === 'off' ? ['eew'] : []),
      ],
      sourceId: opts.sourceId,
      excludeSourceIds: hiddenSourceIds(client, this.deps.policy),
      resolvedKinds: [...LIST_KINDS],
      listSinceIso,
      updatedSinceIso: opts.sinceIso,
      cursor: opts.cursor,
      limit: opts.limit,
    });
    /* ------------------
       保持期間より古い一覧種別は、ストアでまだ有効でも現在値ではない
       （1週間前の予報電文は現在のイベントではない）。有効集合種別と
       スナップショット種別は、明示的クローズで終了するため、どれだけ
       古くても残る。
       ------------------ */
    const fresh = items.filter(event => {
      if (!LIST_KINDS.includes(event.kind)) return true;
      /* ------------------
         地震は発生時刻で判定する。更新時刻で判定すると、初期同期で
         取り込んだ数か月前の地震が「最新」として混ざり、逆に補完した
         過去地震がすぐ消えてしまう。
         ------------------ */
      if (event.kind === 'quake') {
        const occurred = isoMs(event.occurredAt);
        /* ------------------
           種別指定なしの一般取得では直近72時間分だけに絞る。履歴
           全量を混ぜるとダッシュボードのシード枠を過去地震が占める。
           履歴が要るクライアントはkind=quakeで明示取得する。
           ------------------ */
        const windowMs =
          opts.kind === 'quake' ? QUAKE_RETENTION_MS : RETENTION_MS;
        return occurred !== null && occurred >= this.now().getTime() - windowMs;
      }
      return (
        (isoMs(event.updatedAt ?? event.lastSeenAt) ?? 0) >=
        this.now().getTime() - RETENTION_MS
      );
    });
    return {
      dtos: compatDtos(fresh, client, this.deps.policy, {
        kawabouNames: this.kawabouNames(),
      }),
      nextCursor,
      rawCount: items.length,
    };
  }

  /*
   * ------------------
   * ライブ遷移の配信
   * ------------------
   */
  /* ------------------
     unchangedでない全遷移（スケジューラ、WebSocket、現在集合クローズ、
     期限切れ）で呼ばれる。各リスナーは自身の面ポリシーの下でDTOを
     受け取り、ソースが見えない場合は何も受け取らない。有効集合種別の
     クローズは、クライアントが削除に使う配信専用の
     released/lifted/recoveredフレームになる。集約種別はグループ全体を
     ストアから再畳み込みし、フレームが常に現在の単位を持つようにする。
     ------------------ */
  publishTransition(
    event: AtlasEvent,
    transition: Lifecycle,
    ctx: {duplicateOf?: string | null} = {},
  ): void {
    if (!this.enabled || ctx.duplicateOf || !this.listeners.size) return;
    /* ------------------
       過去地震の補完（深掘り取得）で入った古い地震は、履歴として
       RESTに残すだけでライブ配信しない。新規投稿として流すと
       ボットが過去の地震を今起きたように投稿してしまう。
       ------------------ */
    if (event.kind === 'quake' && transition !== 'expired') {
      const occurred = isoMs(event.occurredAt);
      if (occurred !== null && occurred < this.now().getTime() - RETENTION_MS)
        return;
    }
    const group = aggregateGroupOf(event);
    const coalesceMs = this.deps.aggregateCoalesceMs ?? 1500;
    for (const listener of this.listeners) {
      const {client} = listener;
      if (!clientSeesSource(client, this.deps.policy, event.sourceId)) {
        continue;
      }
      if (event.kind === 'eew' && client.eewMode === 'off') continue;
      if (group && coalesceMs > 0) {
        /* ------------------
           集約単位は即送せず短時間束ねる。同一ポーリング内の連続遷移は
           最終状態の1フレームに合流し、ほぼ同一内容の重複フレームで
           クライアントが二重投稿するのを防ぐ。DTOは送信時点で
           再畳み込みするため、待ち時間中の遷移も取りこぼさない。
           ------------------ */
        const pending = listener.pendingAggregate.get(group);
        if (pending) clearTimeout(pending.timer);
        const timer = setTimeout(() => {
          listener.pendingAggregate.delete(group);
          if (!this.listeners.has(listener)) return;
          const dto = this.liveDto(event, transition, client);
          if (!dto) return;
          try {
            listener.send(
              `event: ${event.kind}\ndata: ` +
                `${JSON.stringify(stripRowid(dto))}\n\n`,
            );
            this.markLatencySent(event, transition);
          } catch {
            this.listeners.delete(listener);
          }
        }, coalesceMs);
        listener.pendingAggregate.set(group, {event, transition, timer});
        continue;
      }
      const dto = this.liveDto(event, transition, client);
      if (!dto) continue;
      try {
        listener.send(
          `event: ${event.kind}\ndata: ` +
            `${JSON.stringify(stripRowid(dto))}\n\n`,
        );
        this.markLatencySent(event, transition);
      } catch {
        this.listeners.delete(listener);
      }
    }
  }

  /* ------------------
     配信時間の実測: SSEフレームを実際に送出した時刻を記録する。
     計測の失敗で配信を壊さない。複数リスナーへの送出では
     最初の送出時刻が保持される（store側で上書きしない）。
     ------------------ */
  private markLatencySent(event: AtlasEvent, transition: Lifecycle): void {
    try {
      this.deps.store.markLatencyCompatSent(event.id, transition, this.now());
    } catch {
      /*
       * ------------------
       * 計測失敗は配信に影響させない
       * ------------------
       */
    }
  }

  private liveDto(
    event: AtlasEvent,
    transition: Lifecycle,
    client: CompatClientView,
  ): Obj | null {
    const group = aggregateGroupOf(event);
    if (group) {
      const {items} = this.deps.store.listCurrentEvents({
        kinds: [event.kind],
        excludeSourceIds: hiddenSourceIds(client, this.deps.policy),
        resolvedKinds: [...LIST_KINDS],
        listSinceIso: new Date(
          this.now().getTime() - RETENTION_MS,
        ).toISOString(),
        limit: MAX_LIMIT,
      });
      const members = items.filter(e => aggregateGroupOf(e) === group);
      /* ------------------
         停電の部分復旧: 復旧した市区町村は現在集合から外れるため、
         そのままでは集約DTOから消えるだけで復旧と分からない。
         遷移の起点イベントが現在集合に無ければ畳み込みへ加え、
         municipalitiesに復旧差分として残す（合計は0戸寄与）。
         ------------------ */
      if (
        event.kind === 'power-outage' &&
        event.status !== 'active' &&
        !members.some(e => e.id === event.id)
      ) {
        members.push(event as (typeof members)[number]);
      }
      if (members.length) {
        return foldGroup(group, members, client, this.deps.policy, {
          live: true,
          kawabouNames: this.kawabouNames(),
        });
      }
      /* ------------------
         グループが空になった: 単位の終了フレーム（released／recovered）を
         送り、クライアントに削除させる。
         ------------------ */
      const dto = compatEventDto(
        {...event, status: 'resolved'},
        client,
        this.deps.policy,
        {live: true, kawabouNames: this.kawabouNames()},
      );
      if (dto) dto.key = group;
      return dto;
    }
    if (
      transition === 'expired' &&
      LIST_KINDS.includes(event.kind) &&
      event.kind !== 'flood'
    ) {
      return null;
    }
    return compatEventDto(event, client, this.deps.policy, {
      live: true,
      kawabouNames: this.kawabouNames(),
    });
  }

  /*
   * ------------------
   * ルーティング
   * ------------------
   */
  async handle(
    req: Request,
    url: URL,
    remoteIp?: string | null,
  ): Promise<Response> {
    const res = await this.handleCompat(req, url, remoteIp);
    return this.maybeGzip(req, url.pathname, res);
  }

  /* ------------------
     gzip応答: Accept-Encoding: gzip を受けたJSON応答は圧縮して
     返す。河川全量シード（1.6万件規模）は痩身DTOでも素のJSONで
     数MBになるため、狭窄プロキシの応答上限には圧縮が要る。
     SSE（/v1/stream）と304・HEADは圧縮しない。
     ------------------ */
  private async maybeGzip(
    req: Request,
    path: string,
    res: Response,
  ): Promise<Response> {
    if (
      req.method === 'HEAD' ||
      path === '/v1/stream' ||
      res.status === 304 ||
      !res.body ||
      (res.headers.get('content-type') ?? '').startsWith('image/')
    ) {
      return res;
    }
    const accept = req.headers.get('accept-encoding') ?? '';
    if (
      !/(^|,)\s*gzip\s*(;|,|$)/.test(accept) ||
      /gzip\s*;\s*q=0(\.0+)?\s*(,|$)/.test(accept)
    ) {
      return res;
    }
    const body = await res.text();
    if (Buffer.byteLength(body) < 1024) {
      return new Response(body, {
        status: res.status,
        headers: res.headers,
      });
    }
    const headers = new Headers(res.headers);
    headers.set('Content-Encoding', 'gzip');
    headers.set('Vary', 'Accept-Encoding');
    headers.delete('Content-Length');
    return new Response(gzipSync(Buffer.from(body)), {
      status: res.status,
      headers,
    });
  }

  private async handleCompat(
    req: Request,
    url: URL,
    remoteIp?: string | null,
  ): Promise<Response> {
    const path = url.pathname;
    if (path === '/health') {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return compatError('method_not_allowed', 405);
      }
      return compatJson({ok: true, version: COMPAT_VERSION});
    }
    const imageMatch = path.match(/^\/v1\/events\/([^/]+)\/image\.(png|svg)$/);
    const isCompatPath =
      imageMatch !== null ||
      path === '/v1/events' ||
      path === '/v1/status' ||
      path === '/v1/stream' ||
      path === '/v1/master' ||
      path.startsWith('/v1/master/');
    if (!isCompatPath) return compatError('not_found', 404);
    if (req.method !== 'GET') {
      return compatError('method_not_allowed', 405);
    }
    const auth = this.authenticate(req, remoteIp);
    if (!auth) {
      return compatJson({error: 'unauthorized'}, 401, {
        'WWW-Authenticate': 'Bearer',
      });
    }
    const verdict = this.rateCheck(auth.rateKey, auth.client.rateLimitPerMin);
    if (!verdict.ok) {
      return compatJson({error: 'rate_limited'}, 429, {
        'Retry-After': String(verdict.retryAfterSec),
      });
    }
    const {client} = auth;
    if (imageMatch) {
      let eventId: string;
      try {
        eventId = decodeURIComponent(imageMatch[1]!);
      } catch {
        /*
         * ------------------
         * 不正なパーセントエンコーディングは未処理例外にしない
         * ------------------
         */
        return compatError('not_found', 404);
      }
      return this.handleEventImage(eventId, imageMatch[2]!, client);
    }
    if (path === '/v1/events') return this.handleEvents(url, client);
    if (path === '/v1/status') return this.handleStatus(client);
    if (path === '/v1/stream') return this.handleStream(client);
    if (path === '/v1/master') return this.handleMasterIndex(client);
    let name: string;
    try {
      name = decodeURIComponent(path.slice('/v1/master/'.length));
    } catch {
      /*
       * ------------------
       * 不正なパーセントエンコーディングは未処理例外にしない
       * ------------------
       */
      return compatJson({error: 'unknown_master_dataset'}, 404);
    }
    return this.handleMaster(req, name, client);
  }

  /*
   * ------------------
   * GET /v1/events/<id>/image.(png|svg)
   * ------------------
   */
  /* ------------------
     ATLAS速報カード画像。idは互換DTOのid（系列id優先）でも
     イベントidでもよい。面ポリシーはDTOと同じ: クライアントに
     見えないソースとeewMode=offのEEWは存在しないものとして404、
     eewMode=summaryのEEWはマスク済みで描画する。PNG生成不可
     （任意依存・フォント無し）は501で、クライアントは自前描画へ
     フォールバックできる。
     ------------------ */
  private async handleEventImage(
    id: string,
    format: string,
    client: CompatClientView,
  ): Promise<Response> {
    const direct = this.deps.store.getEvent(id);
    const members = this.deps.store.getIncidentEvents(direct?.incidentId ?? id);
    const candidates = (members.length ? members : direct ? [direct] : [])
      .filter(event =>
        clientSeesSource(client, this.deps.policy, event.sourceId),
      )
      .filter(event => event.kind !== 'eew' || client.eewMode !== 'off');
    if (!candidates.length) return compatError('not_found', 404);
    /* ------------------
       代表報の選定: 系列代表を優先し、次に観測点別震度を持つ報
       （震度分布図になる）、次に新しい報。直接指定されたイベントが
       系列外ならそのまま使う。
       ------------------ */
    const score = (event: AtlasEvent): number =>
      (event.incidentRepresentative ? 4 : 0) +
      (Array.isArray(event.metadata?.intensityPoints) &&
      event.metadata.intensityPoints.length
        ? 2
        : 0) +
      (direct && event.id === direct.id ? 1 : 0);
    const chosen = [...candidates].sort(
      (a, b) =>
        score(b) - score(a) ||
        String(b.updatedAt ?? b.lastSeenAt).localeCompare(
          String(a.updatedAt ?? a.lastSeenAt),
        ),
    )[0]!;
    /* ------------------
       集約種別（停電は電力会社×都道府県、雷・タイル系は都道府県等）
       のカードは、DTOと同じ集約単位の状態で描く。個別市区町村が
       復旧済みでも他に停電中が残れば継続中とし、全て終わっていれば
       復旧・解除として描く。個別イベントの停電中本文をそのまま
       出すと、復旧投稿に停電中カードが付く不一致になる。
       ------------------ */
    const group = aggregateGroupOf(chosen);
    /* ------------------
       集約の現在状態はアクティブ行だけで決める（DTOの現在集合と
       同じ）。履歴全件を読むと保持期間に比例して重くなり、復旧済み
       行の戸数が合計へ混ざる。アクティブが無ければ、選ばれた
       イベント自身の終了状態（復旧／解除／終了）で描く。
       ------------------ */
    const activeMembers = group
      ? this.deps.store
          .getActiveEventsByKind(chosen.kind)
          .filter(
            event =>
              aggregateGroupOf(event) === group &&
              clientSeesSource(client, this.deps.policy, event.sourceId),
          )
      : [];
    const anyActive = group
      ? activeMembers.length > 0
      : chosen.status === 'active';
    const aggregateStatus: AtlasEvent['status'] = anyActive
      ? 'active'
      : chosen.status;
    let cardEvent: AtlasEvent = {...chosen, status: aggregateStatus};
    if (chosen.kind === 'power-outage' && group) {
      const meta = chosen.metadata ?? {};
      const pref =
        str(meta.prefName) ?? str(meta.prefecture) ?? chosen.region ?? '';
      const utility =
        str(meta.utilityName) ?? str(meta.companyName) ?? '電力会社';
      if (!anyActive) {
        cardEvent = {
          ...cardEvent,
          title: `停電復旧 ${pref}`,
          body: pref ? `${pref}の停電は復旧しました。` : '停電は復旧しました。',
          region: pref || chosen.region,
          metadata: {
            ...meta,
            households: 0,
            totalHouseholds: 0,
            lessThan: false,
            restorationEstimate: undefined,
          },
        };
      } else {
        /* ------------------
           戸数は市区町村ごとに最新のアクティブ行だけを数える
           （DTOのfoldGroupと同じ）。同一市区町村の重複行を全て
           足すと二重計上になる。
           ------------------ */
        const newestByMunicipality = new Map<string, AtlasEvent>();
        for (const event of [...activeMembers].sort((a, b) =>
          String(b.updatedAt ?? b.lastSeenAt).localeCompare(
            String(a.updatedAt ?? a.lastSeenAt),
          ),
        )) {
          const key =
            str(event.metadata?.municipality) ?? event.region ?? event.id;
          if (!newestByMunicipality.has(key)) {
            newestByMunicipality.set(key, event);
          }
        }
        const total = [...newestByMunicipality.values()].reduce(
          (sum, event) =>
            sum + Math.max(0, num(event.metadata?.households) ?? 0),
          0,
        );
        cardEvent = {
          ...cardEvent,
          title: `停電情報 ${utility} ${pref}`,
          body:
            pref && total > 0
              ? `${pref}で約${total}軒が停電しています。` +
                '復旧見込みは電力会社の発表を確認してください。'
              : chosen.body,
          region: pref || chosen.region,
          /* ------------------
             個別市区町村の「10軒未満」・復旧見込みを集約全体の
             値として出さない。
             ------------------ */
          metadata: {
            ...meta,
            households: total,
            totalHouseholds: total,
            lessThan: false,
            restorationEstimate: undefined,
          },
        };
      }
    }
    const visible: AtlasEvent =
      cardEvent.kind === 'eew' && client.eewMode === 'summary'
        ? maskEewSummary(cardEvent)
        : {
            ...cardEvent,
            /*
             * ------------------
             * 見えない経路の内部idを画像へ漏らさない
             * ------------------
             */
            sources: (cardEvent.sources ?? []).filter(src =>
              clientSeesSource(client, this.deps.policy, src.sourceId),
            ),
          };
    const svg = renderAtlasEventCardSvg(
      visible,
      sourceId => {
        const meta = sourceMeta(sourceId);
        return {
          displayName: meta?.displayName ?? '情報源不明',
          attribution: meta?.attribution ?? null,
        };
      },
      visible.status === 'resolved'
        ? 'recovered'
        : visible.status === 'expired'
          ? 'expired'
          : undefined,
    );
    const headers = {
      'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'X-Content-Type-Options': 'nosniff',
    };
    if (format === 'svg') {
      return new Response(svg, {
        headers: {'Content-Type': 'image/svg+xml; charset=utf-8', ...headers},
      });
    }
    const png =
      this.deps.config.flashImagePng === 'auto'
        ? await tryRenderSvgPng(svg, {
            fontPath: this.deps.config.flashFontPath,
          })
        : null;
    if (!png) return compatError('png_unavailable', 501);
    return new Response(png as BodyInit, {
      headers: {'Content-Type': 'image/png', ...headers},
    });
  }

  /*
   * ------------------
   * GET /v1/events
   * ------------------
   */
  private handleEvents(url: URL, client: CompatClientView): Response {
    const kindRaw = url.searchParams.get('kind');
    if (kindRaw && !(KINDS as readonly string[]).includes(kindRaw)) {
      return compatError('invalid_parameter', 400);
    }
    const sourceRaw = url.searchParams.get('source');
    if (sourceRaw && !clientSeesSource(client, this.deps.policy, sourceRaw)) {
      /* ------------------
         未知のソースと見えないソースは同じ空ページで答える:
         このエンドポイントは、どの内部経路が存在するかの判定材料にしない。
         ------------------ */
      return compatJson({events: [], nextCursor: null, truncated: false});
    }
    const limitRaw = url.searchParams.get('limit');
    let limit = 50;
    if (limitRaw !== null && limitRaw !== '') {
      /*
       * ------------------
       * 十進整数のみ（1e3、0x10、+5、空白付きは拒否）
       * ------------------
       */
      if (!/^\d+$/.test(limitRaw)) {
        return compatError('invalid_parameter', 400);
      }
      limit = Math.min(Math.max(Number(limitRaw), 1), MAX_LIMIT);
    }
    const sinceRaw = url.searchParams.get('since');
    let sinceIso: string | undefined;
    if (sinceRaw) {
      // ------------------
      // タイムゾーン無しの日時は日本時間として解釈する。
      // サーバーのTZで解釈が変わる形にしない。
      // ------------------
      const sinceText =
        /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(sinceRaw)
          ? `${sinceRaw.replace(' ', 'T')}+09:00`
          : sinceRaw;
      const ms = /^\d+$/.test(sinceRaw)
        ? Number(sinceRaw)
        : Date.parse(sinceText);
      /* ------------------
         Dateが表現できる範囲（±8.64e15ms）外はtoISOStringが
         RangeErrorを投げるため、ここで400にする。
         ------------------ */
      if (!Number.isFinite(ms) || Math.abs(ms) > 8.64e15) {
        return compatError('invalid_parameter', 400);
      }
      sinceIso = new Date(ms).toISOString();
    }
    const cursor = url.searchParams.get('cursor') ?? undefined;
    if (cursor !== undefined && !decodeArchiveCursor(cursor)) {
      return compatError('invalid_parameter', 400);
    }
    /* ------------------
       集約により保存行複数がDTO 1件へ畳まれるため、ページ上限を超える
       余裕分を取得してDTOをページングする。カーソルは保存行で再開し、
       畳まれた単位がページ境界をまたいで繰り返され得るが、クライアントの
       key＋updatedAt重複排除が吸収する。
       ------------------ */
    const fetchLimit = Math.min(limit * 4 + 100, 25_000);
    /* ------------------
       kind未指定の一般RESTからはスナップショット種別
       （river/dam/tide/road-closure）を除外し、SSEリプレイと
       整合させる。現在値はkind指定取得が正である。例外として
       名前に aegis を含むbotクライアントは、再起動時の状態シードと
       切断中の回収を一般RESTに依存するため例外として含める。
       ------------------ */
    const excludeSnapshots =
      !kindRaw && !client.name.toLowerCase().includes('aegis');
    const {dtos, nextCursor} = this.currentEvents(client, {
      kind: kindRaw ?? undefined,
      excludeKinds: excludeSnapshots ? [...REPLAY_EXCLUDED] : undefined,
      sourceId: sourceRaw ?? undefined,
      sinceIso,
      cursor,
      limit: fetchLimit,
    });
    const page = dtos.slice(0, limit);
    const truncated = dtos.length > limit || nextCursor !== null;
    const lastPage = page[page.length - 1];
    return compatJson({
      events: page.map(stripRowid),
      nextCursor:
        truncated && lastPage
          ? encodeArchiveCursor(
              String(lastPage.updatedAt),
              typeof lastPage._rowid === 'number' ? lastPage._rowid : 0,
            )
          : null,
      truncated,
    });
  }

  /*
   * ------------------
   * GET /v1/status
   * ------------------
   */
  private handleStatus(client: CompatClientView): Response {
    /* -------------------------------------------------------------
       スナップショット種別（river 全観測所など）は DTO へ変換せず
       SQL 件数で数える。畳み込みも保持期間フィルタも無い種別
       なので件数は一致し、status のたびに全量変換するメモリ
       スパイクを避けられる。
       ------------------------------------------------------------- */
    const {dtos} = this.currentEvents(client, {
      limit: 25_000,
      excludeKinds: [...SNAPSHOT_KINDS],
    });
    const counts: Record<string, number> = {total: 0};
    for (const kind of KINDS) counts[kind] = 0;
    for (const dto of dtos) {
      counts[String(dto.kind)] = (counts[String(dto.kind)] ?? 0) + 1;
      counts.total = (counts.total ?? 0) + 1;
    }
    const snapshotCounts = this.deps.store.countCurrentEvents({
      kinds: [...SNAPSHOT_KINDS],
      excludeSourceIds: hiddenSourceIds(client, this.deps.policy),
      resolvedKinds: [],
      listSinceIso: new Date(this.now().getTime() - RETENTION_MS).toISOString(),
    });
    for (const kind of SNAPSHOT_KINDS) {
      counts[kind] = snapshotCounts[kind] ?? 0;
      counts.total = (counts.total ?? 0) + counts[kind];
    }
    const lastEventAt = this.deps.store.sourceLastEventAt();
    const sources: Record<string, Obj> = {};
    for (const source of SOURCES) {
      if (!clientSeesSource(client, this.deps.policy, source.id)) {
        continue;
      }
      const state = this.deps.store.getSourceState(source.id);
      sources[source.id] = {
        lastPollAt: state.lastAttemptAt,
        lastSuccessAt: state.lastSuccessAt,
        lastEventAt: lastEventAt[source.id] ?? null,
        lastError: state.lastError
          ? redactSensitiveText(state.lastError).slice(0, 200)
          : null,
        health:
          source.implementation === 'implemented'
            ? state.health
            : 'not-implemented',
      };
    }
    return compatJson({
      ok: true,
      version: COMPAT_VERSION,
      eewDelivery: client.eewMode !== 'off',
      eewMode: client.eewMode,
      counts,
      sources,
    });
  }

  /*
   * ------------------
   * GET /v1/stream
   * ------------------
   */
  /* ------------------
     現在集合を再生し（スナップショット種別は除外。その現在値はRESTから
     来る）、次にreadyフレーム、次にライブ遷移を送る。再生とライブの間で
     何も失われず重複もしないよう、同期処理内で再生前に購読する。
     再生データは読み手の要求に応じて順次送り、ReadableStreamの内部
     キューを埋めない。未読のライブ分はSseFrameQueueで滞留管理する:
     取り込みの同期バースト（数百件）では切断せず、滞留が猶予を
     過ぎても解消せず排出も進まない接続だけを切断してリスナーと
     タイマーを解放する（上限と根拠はsse-stream.ts参照）。
     ハートビートはコメントフレームで、滞留がある間は送らない。
     ------------------ */
  private handleStream(client: CompatClientView): Response {
    if (this.listeners.size >= MAX_SSE_LISTENERS) {
      return compatError('too_many_connections', 503);
    }
    const {dtos} = this.currentEvents(client, {limit: 25_000});
    const replay = dtos
      .filter(dto => !REPLAY_EXCLUDED.has(String(dto.kind)))
      .slice(0, 5000)
      .reverse();
    let listener: SseListener | null = null;
    let heartbeat: ReturnType<typeof setInterval> | null = null;
    let cleanup = () => {};
    let replayIndex = 0;
    let readySent = false;
    let closed = false;
    /*
     * ------------------
     * 滞留切断時に閉じる対象。startで確定する。
     * ------------------
     */
    let streamController: ReadableStreamDefaultController<Uint8Array> | null =
      null;
    let wakePull: (() => void) | null = null;
    const notifyPull = () => {
      const wake = wakePull;
      wakePull = null;
      wake?.();
    };
    const readyFrame = `event: ready\ndata: ${JSON.stringify({
      ok: true,
      replayed: replay.length,
      eewDelivery: client.eewMode !== 'off',
    })}\n\n`;
    const close = (controller: ReadableStreamDefaultController<Uint8Array>) => {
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
      stallGraceMs: this.deps.sseStallGraceMs,
      onStall: () => {
        if (streamController) close(streamController);
      },
    });
    const pump = (controller: ReadableStreamDefaultController<Uint8Array>) => {
      const enc = new TextEncoder();
      while (!closed && (controller.desiredSize ?? 0) > 0) {
        let chunk: Uint8Array | undefined;
        if (replayIndex < replay.length) {
          const dto = replay[replayIndex];
          if (dto === undefined) {
            throw new Error('互換SSE再生データが見つかりません');
          }
          replayIndex++;
          chunk = enc.encode(
            `event: ${String(dto.kind)}\n` +
              `data: ${JSON.stringify(stripRowid(dto))}\n\n`,
          );
        } else if (!readySent) {
          readySent = true;
          chunk = enc.encode(readyFrame);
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
      start: controller => {
        streamController = controller;
        cleanup = () => {
          if (heartbeat) clearInterval(heartbeat);
          heartbeat = null;
          liveQueue.dispose();
          streamController = null;
          if (listener) {
            for (const pending of listener.pendingAggregate.values()) {
              clearTimeout(pending.timer);
            }
            listener.pendingAggregate.clear();
            this.listeners.delete(listener);
            listener = null;
          }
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
        listener = {client, send, pendingAggregate: new Map()};
        this.listeners.add(listener);
        heartbeat = setInterval(() => {
          /*
           * ------------------
           * 滞留中は送らない。滞留を圧迫せず切断材料にもしない。
           * ------------------
           */
          if (liveQueue.pushHeartbeat(': heartbeat\n\n')) notifyPull();
        }, 25_000);
      },
      pull: controller => {
        pump(controller);
        if (
          !closed &&
          (controller.desiredSize ?? 0) > 0 &&
          replayIndex >= replay.length &&
          readySent &&
          liveQueue.length === 0
        ) {
          return new Promise<void>(resolve => {
            wakePull = resolve;
          }).then(() => pump(controller));
        }
      },
      cancel: () => {
        closed = true;
        cleanup();
        notifyPull();
      },
    });
    return new Response(stream, {
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Content-Type-Options': 'nosniff',
        'X-Accel-Buffering': 'no',
      },
    });
  }

  /*
   * ------------------
   * マスター可視性
   * ------------------
   */
  private masterInternal(name: string): boolean {
    const dataset = MASTER_BY_NAME.get(name);
    if (!dataset) return false;
    return (
      dataset.internalByDefault ||
      this.deps.config.compatMasterInternal.includes(name)
    );
  }
  private clientSeesMaster(client: CompatClientView, name: string): boolean {
    if (!MASTER_BY_NAME.has(name)) return false;
    if (client.masters !== null) return client.masters.includes(name);
    return !this.masterInternal(name);
  }
  private masterFile(name: string): string | null {
    const dir = this.deps.config.compatMasterDir;
    if (!dir) return null;
    const file = join(dir, `${name}.json`);
    return existsSync(file) ? file : null;
  }
  private readStaticMaster(name: string): string | null {
    const file = this.masterFile(name);
    if (!file) return null;
    try {
      const st = statSync(file);
      const mtimeMs = st.mtimeMs;
      const cached = this.staticCache.get(name);
      if (cached && cached.mtimeMs === mtimeMs) return cached.body;
      /*
       * ------------------
       * 巨大な運用者ファイルでメモリを圧迫しない
       * ------------------
       */
      if (st.size > 64 * 1024 * 1024) {
        throw new Error(`マスターファイルが大きすぎます: ${st.size} バイト`);
      }
      const body = readFileSync(file, 'utf8');
      JSON.parse(body);
      this.staticCache.set(name, {mtimeMs, body});
      return body;
    } catch (err) {
      this.deps.logger.warn('compat master file unreadable', {
        dataset: name,
        error: safeErrorMessage(err),
      });
      return null;
    }
  }

  /* -------------------------------------------------------------
     マスター索引の件数。bot の /status が count を表示するため、
     a2s 契約どおり count / generatedAt を返す。件数はラップ形
     （stations / prefs / zones / rivers / regions / capitals）
     の中身、素の配列・マップはその長さ。ファイルは mtime で
     キャッシュし、本文は保持しない。
     ------------------------------------------------------------- */
  private masterCount(name: string, file: string | null): number | null {
    const countOf = (value: unknown): number | null => {
      if (Array.isArray(value)) return value.length;
      const record = obj(value);
      for (const key of [
        'stations',
        'prefs',
        'zones',
        'rivers',
        'regions',
        'capitals',
        'municipalities',
        'areas',
        'volcanoes',
        'features',
        'datasets',
      ]) {
        if (key in record) return countOf(record[key]);
      }
      const keys = Object.keys(record);
      return keys.length ? keys.length : null;
    };
    if (!file) {
      const runtime =
        name === 'amedas'
          ? this.amedasCache
          : name === 'forecast-compare'
            ? this.forecastCache
            : null;
      if (!runtime) return null;
      try {
        return countOf(JSON.parse(runtime.body));
      } catch {
        return null;
      }
    }
    try {
      const mtimeMs = statSync(file).mtimeMs;
      const cached = this.masterCountCache.get(name);
      if (cached && cached.mtimeMs === mtimeMs) return cached.count;
      const count = countOf(JSON.parse(readFileSync(file, 'utf8')));
      this.masterCountCache.set(name, {mtimeMs, count});
      return count;
    } catch (err) {
      this.deps.logger.warn('compat master count unreadable', {
        dataset: name,
        error: safeErrorMessage(err),
      });
      return null;
    }
  }

  /*
   * ------------------
   * GET /v1/master
   * ------------------
   */
  private handleMasterIndex(client: CompatClientView): Response {
    const datasets = MASTER_DATASETS.filter(d =>
      this.clientSeesMaster(client, d.name),
    ).map(d => {
      const file = this.masterFile(d.name);
      const runtimeReady =
        d.runtime === 'amedas'
          ? this.amedasCache !== null
          : d.runtime === 'forecast-compare'
            ? this.forecastCache !== null
            : null;
      const updatedAt =
        d.runtime === 'amedas' && this.amedasCache
          ? new Date(this.amedasCache.fetchedAtMs).toISOString()
          : d.runtime === 'forecast-compare' && this.forecastCache
            ? new Date(this.forecastCache.fetchedAtMs).toISOString()
            : file
              ? (() => {
                  try {
                    return new Date(statSync(file).mtimeMs).toISOString();
                  } catch {
                    return null;
                  }
                })()
              : null;
      return {
        name: d.name,
        description: d.description,
        source: d.runtime ? 'runtime' : 'file',
        available: d.runtime ? true : file !== null,
        ready: runtimeReady,
        internal: this.masterInternal(d.name),
        count: this.masterCount(d.name, file),
        generatedAt: updatedAt,
        updatedAt,
      };
    });
    return compatJson({datasets});
  }

  /*
   * ------------------
   * GET /v1/master/<name>
   * ------------------
   */
  private async handleMaster(
    req: Request,
    name: string,
    client: CompatClientView,
  ): Promise<Response> {
    const dataset = MASTER_BY_NAME.get(name);
    if (!dataset || !this.clientSeesMaster(client, name)) {
      return compatJson({error: 'unknown_master_dataset'}, 404);
    }
    let body: string | null = null;
    let cacheControl = 'private, max-age=3600, stale-while-revalidate=86400';
    const extra: Record<string, string> = {};
    if (dataset.runtime === 'amedas') {
      const runtime = await this.amedas();
      body = runtime?.body ?? this.readStaticMaster(name);
      cacheControl = runtime?.stale
        ? 'private, max-age=300, stale-while-revalidate=300'
        : 'private, max-age=3600, stale-while-revalidate=86400';
      if (runtime) {
        extra['X-Atlas-Fetched-At'] = new Date(
          runtime.fetchedAtMs,
        ).toISOString();
        extra['X-Atlas-Stale'] = runtime.stale ? 'true' : 'false';
      }
    } else if (dataset.runtime === 'forecast-compare') {
      const runtime = await this.forecastCompare();
      body = runtime?.body ?? this.readStaticMaster(name);
      cacheControl = 'private, max-age=300, stale-while-revalidate=300';
      if (runtime) {
        extra['X-Atlas-Fetched-At'] = new Date(
          runtime.fetchedAtMs,
        ).toISOString();
        extra['X-Atlas-Stale'] = runtime.stale ? 'true' : 'false';
      }
    } else {
      body = this.readStaticMaster(name);
    }
    if (body === null) {
      return compatJson({error: 'master_unavailable', dataset: name}, 503);
    }
    const etag = `"${sha(body)}"`;
    const headers = {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': cacheControl,
      ETag: etag,
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      ...extra,
    };
    const inm = req.headers.get('if-none-match');
    if (
      inm &&
      inm
        .split(',')
        .some(
          tag => tag.trim().replace(/^W\//, '') === etag || tag.trim() === '*',
        )
    ) {
      return new Response(null, {status: 304, headers});
    }
    return new Response(body, {status: 200, headers});
  }

  /*
   * ------------------
   * 実行時取得の共通部
   * ------------------
   */
  /* ------------------
     取得先は固定URLだが、リダイレクトを追うと内部アドレスへの
     SSRFや巨大応答によるメモリ圧迫に繋がるため、リダイレクトは
     拒否し、本文は上限付きでストリーミング読みする。
     ------------------ */
  private async fetchJson(url: string, timeoutMs = 15_000): Promise<unknown> {
    const res = await this.fetchFn()(url, {
      headers: {
        'User-Agent': 'ATLAS/2.0 (disaster information aggregator)',
        Accept: 'application/json',
      },
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok)
      throw new Error(`取得に失敗しました（HTTP ${res.status}）: ${url}`);
    const maxBytes = 16 * 1024 * 1024;
    const declared = Number(res.headers.get('content-length') ?? 0);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new Error(`応答が大きすぎるため取得を中止しました: ${url}`);
    }
    if (!res.body) return res.json() as Promise<unknown>;
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const {done, value} = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new Error(`応答が大きすぎるため取得を中止しました: ${url}`);
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const buf = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      buf.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return JSON.parse(new TextDecoder().decode(buf)) as unknown;
  }

  /*
   * ------------------
   * amedas観測所表
   * ------------------
   */
  /* ------------------
     JMA観測所表、日次更新。形はコードをキーとするマップで、クライアントは
     観測値をこれに結合する。kjName項目のない応答はキャッシュせず
     拒否する。失敗時は最後の正常コピーを古いものとして保持する。
     ------------------ */
  private async amedas(): Promise<RuntimeCache | null> {
    const freshMs = 24 * 3600_000;
    if (
      this.amedasCache &&
      this.now().getTime() - this.amedasCache.fetchedAtMs < freshMs
    ) {
      return {...this.amedasCache, stale: false};
    }
    if (this.now().getTime() < this.amedasNextRetryAtMs) {
      return this.amedasCache ? {...this.amedasCache, stale: true} : null;
    }
    if (!this.amedasInflight) {
      this.amedasInflight = (async (): Promise<RuntimeCache | null> => {
        try {
          const json = await this.fetchJson(
            'https://www.jma.go.jp/bosai/amedas/const/amedastable.json',
            20_000,
          );
          const table = obj(json);
          const entries = Object.values(table);
          const named = entries.filter(
            entry => typeof obj(entry).kjName === 'string',
          ).length;
          const valid = entries.length > 100 && named > entries.length * 0.9;
          if (!valid) throw new Error('アメダス表の形式が想定と違います');
          this.amedasCache = {
            body: JSON.stringify(table),
            fetchedAtMs: this.now().getTime(),
            stale: false,
          };
          return this.amedasCache;
        } catch (err) {
          this.amedasNextRetryAtMs = this.now().getTime() + 5 * 60_000;
          this.deps.logger.warn('compat amedas fetch failed', {
            error: safeErrorMessage(err),
          });
          return this.amedasCache ? {...this.amedasCache, stale: true} : null;
        } finally {
          this.amedasInflight = null;
        }
      })();
    }
    return this.amedasInflight;
  }

  /*
   * ------------------
   * forecast-compare取得
   * ------------------
   */
  private capitals(): ForecastCapital[] {
    const dir = this.deps.config.compatMasterDir;
    if (dir) {
      const file = join(dir, 'forecast-capitals.json');
      if (existsSync(file)) {
        try {
          const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown;
          const rows = arr(parsed).map(raw => {
            const row = obj(raw);
            return {
              city: str(row.city) ?? '',
              office: str(row.office) ?? '',
              lat: num(row.lat) ?? Number.NaN,
              lon: num(row.lon) ?? Number.NaN,
            };
          });
          if (
            rows.length === 47 &&
            rows.every(
              r =>
                r.city &&
                /^\d{6}$/.test(r.office) &&
                Number.isFinite(r.lat) &&
                Number.isFinite(r.lon),
            )
          ) {
            return rows;
          }
          this.deps.logger.warn(
            'compat forecast-capitals.json invalid; using built-in table',
            {},
          );
        } catch (err) {
          this.deps.logger.warn('compat forecast-capitals unreadable', {
            error: safeErrorMessage(err),
          });
        }
      }
    }
    return [...FORECAST_CAPITALS];
  }

  private parseJmaCompare(
    json: unknown,
    city: string,
  ): {days: DayPair; reportDatetime: string | null} | null {
    const report = Array.isArray(json) ? obj(json[0]) : obj(json);
    const series = arr(report.timeSeries).map(obj);
    if (series.length < 2) return null;
    const weatherSeries = series[0]!;
    const defines = strList(weatherSeries.timeDefines);
    const weatherArea = obj(arr(weatherSeries.areas)[0]);
    const weathers = arr(weatherArea.weathers).map(v =>
      typeof v === 'string' ? v : '',
    );
    if (!defines.length || !weathers.length) return null;
    const dates = defines.slice(0, 2).map(t => t.slice(0, 10));
    const popByDate = new Map<string, number>();
    const popSeries = series[1]!;
    const popDefines = strList(popSeries.timeDefines);
    const pops = arr(obj(arr(popSeries.areas)[0]).pops);
    pops.forEach((value, i) => {
      const date = (popDefines[i] ?? '').slice(0, 10);
      const n = num(value);
      if (!date || n === null) return;
      popByDate.set(date, Math.max(popByDate.get(date) ?? n, n));
    });
    const tempByDate = new Map<
      string,
      {tMin: number | null; tMax: number | null}
    >();
    const tempSeries = series[2];
    if (tempSeries) {
      const point = arr(tempSeries.areas)
        .map(obj)
        .find(a => str(obj(a.area).name) === city);
      const tempDefines = strList(tempSeries.timeDefines);
      if (point) {
        arr(point.temps).forEach((value, i) => {
          const define = tempDefines[i] ?? '';
          const date = define.slice(0, 10);
          const hour = define.slice(11, 13);
          if (!date) return;
          const entry = tempByDate.get(date) ?? {tMin: null, tMax: null};
          if (hour === '00') entry.tMin = num(value);
          else if (hour === '09') entry.tMax = num(value);
          tempByDate.set(date, entry);
        });
      }
    }
    const day = (i: number): Obj => {
      const date = dates[i] ?? '';
      const temps = tempByDate.get(date);
      return {
        weather: weathers[i] ? weathers[i]!.replaceAll('　', ' ') : null,
        popMax: popByDate.get(date) ?? null,
        tMin: temps?.tMin ?? null,
        tMax: temps?.tMax ?? null,
      };
    };
    return {
      days: [day(0), day(1)],
      reportDatetime: str(report.reportDatetime),
    };
  }

  private async fetchJmaCompare(
    capitals: ForecastCapital[],
  ): Promise<{rows: DayPair[]; reportDatetime: string | null}> {
    const rows: DayPair[] = capitals.map(() => null);
    let reportDatetime: string | null = null;
    const offices = [...new Set(capitals.map(c => c.office))];
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < offices.length) {
        const office = offices[next++]!;
        try {
          const json = await this.fetchJson(
            'https://www.jma.go.jp/bosai/forecast/data/forecast/' +
              `${office}.json`,
          );
          capitals.forEach((capital, i) => {
            if (capital.office !== office) return;
            const parsed = this.parseJmaCompare(json, capital.city);
            if (parsed) {
              rows[i] = parsed.days;
              if (
                parsed.reportDatetime &&
                (!reportDatetime || parsed.reportDatetime > reportDatetime)
              ) {
                reportDatetime = parsed.reportDatetime;
              }
            }
          });
        } catch {
          /* ------------------
             1官署の失敗ではその庁所在地がnullのままになる。
             列全体で準備完了を判定する。
             ------------------ */
        }
      }
    };
    await Promise.all(Array.from({length: 6}, () => worker()));
    return {rows, reportDatetime};
  }

  private async fetchModelCompare(
    capitals: ForecastCapital[],
    model: CompareModel,
  ): Promise<DayPair[]> {
    const rows: DayPair[] = capitals.map(() => null);
    const chunkSize = 12;
    const pauseMs = this.deps.forecastPauseMs ?? 250;
    for (let start = 0; start < capitals.length; start += chunkSize) {
      const chunk = capitals.slice(start, start + chunkSize);
      const params = new URLSearchParams({
        latitude: chunk.map(c => String(c.lat)).join(','),
        longitude: chunk.map(c => String(c.lon)).join(','),
        models: model,
        daily:
          'weather_code,temperature_2m_max,' +
          'temperature_2m_min,precipitation_probability_max',
        timezone: 'Asia/Tokyo',
        forecast_days: '2',
      });
      const json = await this.fetchJson(
        `https://api.open-meteo.com/v1/forecast?${params.toString()}`,
        20_000,
      );
      const items = Array.isArray(json) ? json : [json];
      chunk.forEach((_, offset) => {
        const daily = obj(obj(items[offset]).daily);
        const pick = (base: string): unknown[] => {
          const suffixed = daily[`${base}_${model}`];
          if (Array.isArray(suffixed)) return suffixed;
          const plain = daily[base];
          return Array.isArray(plain) ? plain : [];
        };
        const codes = pick('weather_code');
        const maxs = pick('temperature_2m_max');
        const mins = pick('temperature_2m_min');
        const pops = pick('precipitation_probability_max');
        if (!codes.length && !maxs.length && !mins.length) return;
        const day = (k: number): Obj => ({
          code: num(codes[k]),
          tMin: num(mins[k]),
          tMax: num(maxs[k]),
          /* ------------------
             JMAモデルは降水確率を公開していない。
             借用せずnullのままにする。
             ------------------ */
          popMax: model === 'jma_seamless' ? null : num(pops[k]),
        });
        rows[start + offset] = [day(0), day(1)];
      });
      if (pauseMs > 0 && start + chunkSize < capitals.length) {
        await new Promise(resolve => setTimeout(resolve, pauseMs));
      }
    }
    return rows;
  }

  /* ------------------
     更新は最大30分に1回。ソースごとに、更新失敗時は最後の正常な列を
     保持し古いと印付ける。スナップショットが利用不可（上流で503）に
     なるのは、どのソースも一度も成功していない場合のみ。fetchedAtは
     読み取り時刻でなく、ソース別成功のうち最新である。
     ------------------ */
  private async forecastCompare(): Promise<RuntimeCache | null> {
    const freshMs = 30 * 60_000;
    if (
      this.forecastCache &&
      this.now().getTime() - this.forecastCache.fetchedAtMs < freshMs
    ) {
      return {...this.forecastCache, stale: false};
    }
    if (this.now().getTime() < this.forecastNextRetryAtMs) {
      return this.forecastCache ? {...this.forecastCache, stale: true} : null;
    }
    if (!this.forecastInflight) {
      this.forecastInflight = (async (): Promise<RuntimeCache | null> => {
        try {
          const capitals = this.capitals();
          const previous = this.forecastCache
            ? obj(JSON.parse(this.forecastCache.body))
            : null;
          const perSourceFetchedAt: Record<string, number> = {
            ...(this.forecastCache?.perSourceFetchedAt ?? {}),
          };
          const staleSources = new Set<string>();
          const nowMs = this.now().getTime();

          const jma = await this.fetchJmaCompare(capitals);
          let jmaRows = jma.rows;
          let jmaReady = jmaRows.some(row => row !== null);
          let jmaReportDatetime = jma.reportDatetime;
          if (jmaReady) {
            perSourceFetchedAt.jma = nowMs;
          } else if (previous && arr(previous.jma).some(row => row !== null)) {
            jmaRows = arr(previous.jma) as DayPair[];
            jmaReady = true;
            jmaReportDatetime = str(previous.jmaReportDatetime);
            staleSources.add('jma');
          }

          const models: Record<string, DayPair[]> = {};
          const modelReady: Record<string, boolean> = {};
          for (const model of COMPARE_MODELS) {
            let rows: DayPair[] = capitals.map(() => null);
            try {
              rows = await this.fetchModelCompare(capitals, model);
            } catch (err) {
              this.deps.logger.warn('compat forecast model failed', {
                model,
                error: safeErrorMessage(err),
              });
            }
            let ready = rows.some(row => row !== null);
            if (ready) {
              perSourceFetchedAt[model] = nowMs;
            } else if (
              previous &&
              arr(obj(previous.models)[model]).some(row => row !== null)
            ) {
              rows = arr(obj(previous.models)[model]) as DayPair[];
              ready = true;
              staleSources.add(model);
            }
            models[model] = rows;
            modelReady[model] = ready;
          }

          const sourceOk: Record<string, boolean> = {
            jma: jmaReady,
            ...modelReady,
          };
          if (!Object.values(sourceOk).some(Boolean)) {
            return this.forecastCache
              ? {...this.forecastCache, stale: true}
              : null;
          }
          const fetchedAt =
            Math.max(...Object.values(perSourceFetchedAt), 0) || nowMs;
          const sources: Record<string, Obj> = {};
          for (const key of ['jma', ...COMPARE_MODELS]) {
            sources[key] = {
              ready: sourceOk[key] ?? false,
              stale: staleSources.has(key),
              fetchedAt: perSourceFetchedAt[key]
                ? new Date(perSourceFetchedAt[key]!).toISOString()
                : null,
            };
          }
          const payload = {
            version: 1,
            fetchedAt,
            jmaReportDatetime,
            capitals: capitals.map(c => ({
              city: c.city,
              office: c.office,
            })),
            jma: jmaRows,
            models,
            sources,
            sourceOk,
            stale: staleSources.size > 0,
          };
          if (staleSources.size > 0) {
            this.forecastNextRetryAtMs = nowMs + 5 * 60_000;
          }
          this.forecastCache = {
            body: JSON.stringify(payload),
            fetchedAtMs: fetchedAt,
            stale: staleSources.size > 0,
            perSourceFetchedAt,
          };
          return this.forecastCache;
        } catch (err) {
          this.forecastNextRetryAtMs = this.now().getTime() + 5 * 60_000;
          this.deps.logger.warn('compat forecast-compare failed', {
            error: safeErrorMessage(err),
          });
          return this.forecastCache
            ? {...this.forecastCache, stale: true}
            : null;
        } finally {
          this.forecastInflight = null;
        }
      })();
    }
    return this.forecastInflight;
  }
}
