/* ==============================
   互換DTO変換
   ============================== */
/* ------------------
   互換APIのイベントDTO変換とクライアント可視性判定。
   外部契約（フィールド名・集約単位・保持期間）はcompat.tsの
   API本体と分離してここで維持する。
   ------------------ */
import {createHash} from 'node:crypto';
import {
  JP_PREFECTURES,
  KINDS,
  prefectureAt,
  type AtlasEvent,
  type CompatClientConfig,
  type Kind,
} from '@atlas-earth-signal/earth-signal-core';
import {SOURCES} from '@atlas-earth-signal/earth-signal-ingest';
import {prefectureWithinBounds} from '@atlas-earth-signal/earth-signal-delivery';
import type {PublicPolicy} from './public-policy.ts';

/**
 * ------------------
 * 互換APIが名乗るバージョン文字列。クライアントの互換判定に使われるため勝手に変えない。
 * ------------------
 */
export const COMPAT_VERSION = '2.0.0-alpha.1';

/*
 * ------------------
 * 種別分類
 * ------------------
 */
/* ------------------
   Webクライアント契約が検証する27種別と、botクライアントが使う残りの
   ATLAS種別。一覧種別は保持期間内の解決済み行を残し、有効集合種別と
   スナップショット種別はREST／再生では現在有効なもののみで、
   その終了は配信専用SSEフレームで通知する。
   ------------------ */
/**
 * ------------------
 * 互換APIが扱う全イベント種別（coreのKINDSそのまま）。
 * ------------------
 */
export const COMPAT_KINDS: readonly Kind[] = KINDS;
/**
 * ------------------
 * 一覧として保持期間内の解決済み行も返す種別。
 * ------------------
 */
export const LIST_KINDS: readonly Kind[] = [
  'quake',
  'typhoon',
  'flood',
  'tornado',
  'record-rain',
  'linear-rain',
  'volcano',
  'weather-info',
  'marine-warning',
  'marine-forecast',
  'forecast',
  'outlook',
  'quake-advisory',
  'fdma-report',
  'userquake',
  'global-alert',
  'tide-info',
  'traffic-anomaly',
];
/**
 * ------------------
 * 現在有効なものだけを返すスナップショット種別（河川・ダム・潮位など）。
 * ------------------
 */
export const SNAPSHOT_KINDS: readonly Kind[] = [
  'river',
  'dam',
  'tide',
  'road-closure',
  'wave',
];
/**
 * ------------------
 * SSE再生の対象から外す種別。終了は配信専用フレームで通知する。
 * ------------------
 */
export const REPLAY_EXCLUDED: ReadonlySet<string> = new Set([
  'river',
  'dam',
  'tide',
  'road-closure',
]);
/**
 * ------------------
 * 互換APIがイベントを返す保持期間（72時間、ミリ秒）。
 * ------------------
 */
export const RETENTION_MS = 72 * 3600_000;
/*
 * ------------------
 * 地震履歴は発生時刻基準で90日分（統計の最長期間と揃える）。
 * ------------------
 */
/**
 * ------------------
 * 地震履歴の保持期間（発生時刻基準で90日、ミリ秒）。統計の最長期間と揃える。
 * ------------------
 */
export const QUAKE_RETENTION_MS = 90 * 24 * 3600_000;
/**
 * ------------------
 * 互換API一覧のlimit上限（件）。
 * ------------------
 */
export const MAX_LIMIT = 20_000;
/**
 * ------------------
 * 互換APIのSSE同時接続上限。超えた接続は503で断る。
 * ------------------
 */
export const MAX_SSE_LISTENERS = 200;

/**
 * ------------------
 * 互換DTOの素のオブジェクト。フィールド名は外部契約どおりに保つ。
 * ------------------
 */
export interface Obj {
  [key: string]: unknown;
}

/*
 * ------------------
 * 小さな変換ヘルパー
 * ------------------
 */
/**
 * ------------------
 * 未知の値をオブジェクトとして読む。オブジェクトでなければ空オブジェクトを返す。
 * ------------------
 */
export function obj(v: unknown): Obj {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : {};
}
/**
 * ------------------
 * 未知の値を配列として読む。配列でなければ空配列を返す。
 * ------------------
 */
export function arr(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}
/**
 * ------------------
 * 空でない文字列だけを通し、それ以外はnullにする。
 * ------------------
 */
export function str(v: unknown): string | null {
  return typeof v === 'string' && v.trim() !== '' ? v : null;
}
/**
 * ------------------
 * 数値または数値文字列を有限の数へ変換し、変換できなければnullにする。
 * ------------------
 */
export function num(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return null;
}
function bool(v: unknown): boolean | null {
  return typeof v === 'boolean' ? v : null;
}
/**
 * ------------------
 * 配列から空でない文字列だけを取り出す。
 * ------------------
 */
export function strList(v: unknown): string[] {
  return arr(v).filter((x): x is string => typeof x === 'string' && x !== '');
}
/**
 * ------------------
 * ISO日時文字列をミリ秒へ変換し、解釈できなければnullにする。
 * ------------------
 */
export function isoMs(v: string | null | undefined): number | null {
  if (!v) return null;
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : t;
}
function isoUtc(v: string | null | undefined, fallback: string): string {
  const t = isoMs(v);
  return new Date(t ?? Date.parse(fallback)).toISOString();
}
/* ------------------
   コントラクトの地震／EEW／津波／河川方言で使うJSTテキスト形式
   （YYYY/MM/DD HH:MM:SS）。クライアントはHH:MMを切り出すため、
   レイアウトをずらしてはならない。
   ------------------ */
function jstText(v: string | null | undefined, fallback: string): string {
  const t = isoMs(v) ?? Date.parse(fallback);
  const d = new Date(t + 9 * 3600_000);
  const p = (n: number) => String(n).padStart(2, '0');
  return (
    `${d.getUTCFullYear()}/${p(d.getUTCMonth() + 1)}/` +
    `${p(d.getUTCDate())} ${p(d.getUTCHours())}:` +
    `${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`
  );
}
/* ------------------
   河川・ダムの観測時刻は秒なしJSTテキスト形式
   （YYYY/MM/DD HH:MM）で出す。a2s契約の河川方言であり、
   クライアントはこの形をそのまま表示・解析する。
   ------------------ */
function jstTextShort(v: string | null | undefined, fallback: string): string {
  return jstText(v, fallback).slice(0, 16);
}
/*
 * ------------------
 * ISO 8601 +09:00形式
 * ------------------
 */
function isoJst(v: string | null | undefined, fallback: string): string {
  const t = isoMs(v) ?? Date.parse(fallback);
  const d = new Date(t + 9 * 3600_000);
  const p = (n: number) => String(n).padStart(2, '0');
  return (
    `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-` +
    `${p(d.getUTCDate())}T${p(d.getUTCHours())}:` +
    `${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}+09:00`
  );
}
/**
 * ------------------
 * 文字列のSHA-256を16進で返す。ETagやキー生成に使う。
 * ------------------
 */
export function sha(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}
function severityNumber(event: AtlasEvent): number {
  return (
    {info: 0, low: 1, medium: 2, high: 3, critical: 4}[event.severity] ?? 0
  );
}
function prefCodeOf(prefName: string | null): string {
  if (!prefName) return '';
  const idx = JP_PREFECTURES.findIndex(p => p.name === prefName);
  return idx >= 0 ? String(idx + 1).padStart(2, '0') : '';
}
/*
 * ------------------
 * タイル範囲内の陸地による都道府県判定
 * ------------------
 */
/* ------------------
   タイル中心が海上だと中心判定では都道府県が決まらず、集約単位が
   「不明」になってスナップショットごとに再投稿される。中心で
   決まる既存の帰属は変えず、決まらない場合だけ、タイル範囲内に
   ある陸地（市区町村ポリゴン、国土数値情報N03由来）で最も広い
   都道府県へ帰属させる。範囲内に陸地が無ければ不明のままにする。
   タイル座標はmetadata.tileの{x, y, zoom}（Webメルカトル、
   キキクル／雷ナウキャストはzoom 8）から範囲を復元する。
   ------------------ */
const tilePrefectureCache = new Map<string, string | null>();

function tilePrefectureOf(event: AtlasEvent): string | null {
  const tile = obj(event.metadata.tile);
  const x = num(tile.x);
  const y = num(tile.y);
  const zoom = num(tile.zoom);
  if (
    x === null ||
    y === null ||
    zoom === null ||
    !Number.isInteger(x) ||
    !Number.isInteger(y) ||
    !Number.isInteger(zoom) ||
    zoom < 0 ||
    zoom > 22
  ) {
    return null;
  }
  const n = 2 ** zoom;
  if (x < 0 || x >= n || y < 0 || y >= n) return null;
  const cacheKey = `${zoom}/${x}/${y}`;
  const cached = tilePrefectureCache.get(cacheKey);
  if (cached !== undefined) return cached;
  const latitudeAt = (tileY: number): number =>
    (Math.atan(Math.sinh(Math.PI - (2 * Math.PI * tileY) / n)) * 180) / Math.PI;
  const pref = prefectureWithinBounds(
    (x / n) * 360 - 180,
    latitudeAt(y + 1),
    ((x + 1) / n) * 360 - 180,
    latitudeAt(y),
  );
  // ------------------
  // 任意座標でキャッシュが際限なく増えないよう上限で捨てる。
  // ------------------
  if (tilePrefectureCache.size >= 1024) tilePrefectureCache.clear();
  tilePrefectureCache.set(cacheKey, pref);
  return pref;
}

function prefNameOf(event: AtlasEvent): string | null {
  const meta = event.metadata;
  const named = str(meta.prefName) ?? str(meta.prefecture);
  if (named) return named;
  if (event.region && JP_PREFECTURES.some(p => p.name === event.region)) {
    return event.region;
  }
  if (event.latitude !== null && event.longitude !== null) {
    const byCenter = prefectureAt(event.latitude, event.longitude);
    if (byCenter) return byCenter;
  }
  return tilePrefectureOf(event);
}
function sourceUrlOf(event: AtlasEvent): string | null {
  const meta = event.metadata;
  for (const key of ['sourceUrl', 'link', 'pdfUrl', 'url']) {
    const v = str(meta[key]);
    if (v && /^https?:\/\//.test(v)) return v;
  }
  return null;
}

/* ==============================
   河川・ダム名称マスタ（運用者ファイル）
   ============================== */
/* ------------------
   川の防災情報の現在値ファイル（tm）と水系索引には観測所名・
   河川名・水系名・ダム名が含まれない（2026-12-12 実取得で
   確認。コードのみ）。名称は運用者が ATLAS_MASTER_DIR に置く
   kawabou-names.json で補完する。形は
   {stations:{<観測所コード>:{stationName,riverName,systemName}},
    dams:{<ダムコード>:{name,riverName,systemName}},
    rivers:{<河川コード>:{riverName,systemName}},
    systems:{<水系コード>:{systemName}}}。
   このファイルはマスター配信の対象ではない（索引にも出ない）。
   マスタに無い観測所・ダムは、空欄ではなく都道府県名＋コードを
   暫定名として出す（名称の捏造はしない）。
   ------------------ */
/**
 * ------------------
 * 河川・ダム観測所名マスターの索引。コードから名称レコードを引く。
 * ------------------
 */
export interface KawabouNames {
  stations: Map<string, Obj>;
  dams: Map<string, Obj>;
  rivers: Map<string, Obj>;
  systems: Map<string, Obj>;
}
/**
 * ------------------
 * 河川・ダム名マスターの生データを、観測所・ダム・河川・水系の索引へ整える。
 * ------------------
 */
export function parseKawabouNames(raw: unknown): KawabouNames {
  const root = obj(raw);
  const section = (key: string): Map<string, Obj> => {
    const out = new Map<string, Obj>();
    for (const [code, value] of Object.entries(obj(root[key]))) {
      const entry = obj(value);
      if (Object.keys(entry).length) out.set(code, entry);
    }
    return out;
  };
  return {
    stations: section('stations'),
    dams: section('dams'),
    rivers: section('rivers'),
    systems: section('systems'),
  };
}

/*
 * ------------------
 * クライアント面ポリシー
 * ------------------
 */
/**
 * ------------------
 * 互換クライアント1件分の可視範囲。許可経路・EEW表示方式・レート制限を持つ。
 * ------------------
 */
export interface CompatClientView {
  name: string;
  eewMode: CompatClientConfig['eewMode'];
  sources: string[];
  masters: string[] | null;
  rateLimitPerMin: number;
  anonymous: boolean;
}

/**
 * ------------------
 * クライアントがその情報源を見てよいか。明示許可か公開経路の場合だけ真。
 * ------------------
 */
export function clientSeesSource(
  client: CompatClientView,
  policy: PublicPolicy,
  sourceId: string,
): boolean {
  if (sourceId === 'dummy') return false;
  if (client.sources.includes(sourceId)) return true;
  return policy.isPublicSource(sourceId);
}
/**
 * ------------------
 * クライアントに見せない情報源IDの一覧。SQL側の除外条件に使う。
 * ------------------
 */
export function hiddenSourceIds(
  client: CompatClientView,
  policy: PublicPolicy,
): string[] {
  return SOURCES.filter(s => !clientSeesSource(client, policy, s.id)).map(
    s => s.id,
  );
}

/*
 * ------------------
 * イベントキーと封筒
 * ------------------
 */
/* ------------------
   keyは種別内の安定した同一性: ソース＋ソース固有の外部id
   （フィンガープリント入力）で、続報でもupdatedAtが進む間
   keyは保たれる。summaryモードのEEWはkeyをハッシュし、中継の
   イベントidが同一性フィールドから漏れないようにする。
   ------------------ */
/**
 * ------------------
 * 互換DTOの安定キー。外部IDがあればそれを、無ければフィンガープリントを使う。
 * ------------------
 */
export function compatKey(event: AtlasEvent, client: CompatClientView): string {
  const raw = event.externalId
    ? `${event.sourceId}:${event.externalId}`
    : `${event.sourceId}:${event.fingerprint}`;
  if (event.kind === 'eew' && client.eewMode !== 'full') {
    return `eew:${sha(raw).slice(0, 32)}`;
  }
  return raw.length > 512 ? `${event.sourceId}:${sha(raw)}` : raw;
}

/**
 * ------------------
 * 互換DTOの共通封筒（キー・種別・更新時刻・出典など）を組み立てる。
 * ------------------
 */
export function envelope(
  event: AtlasEvent,
  client: CompatClientView,
  policy: PublicPolicy,
): Obj {
  const updatedAt = isoUtc(
    event.updatedAt ?? event.lastSeenAt,
    event.lastSeenAt,
  );
  const sources = [
    ...new Set(
      (event.sources ?? [])
        .filter(s => clientSeesSource(client, policy, s.sourceId))
        .map(s => s.sourceId),
    ),
  ];
  if (!sources.includes(event.sourceId)) sources.unshift(event.sourceId);
  return {
    kind: event.kind,
    // ------------------
    // 同一現象の続報は系列idを共有し、利用側の編集追従に使う。
    // ------------------
    id: event.incidentId ?? event.id,
    key: compatKey(event, client),
    source: event.sourceId,
    sources,
    receivedAt: isoUtc(event.firstSeenAt, updatedAt),
    updatedAt,
    title: event.title,
    severity: event.severity,
    status: event.status,
    region: event.region,
  };
}

/*
 * ------------------
 * 震度コード変換
 * ------------------
 */
function scaleCode(v: unknown): number | null {
  const n = num(v);
  if (n !== null && [10, 20, 30, 40, 45, 50, 55, 60, 70].includes(n)) {
    return n;
  }
  const text = str(v);
  if (!text) return null;
  const table: Record<string, number> = {
    '1': 10,
    '2': 20,
    '3': 30,
    '4': 40,
    '5弱': 45,
    '5強': 50,
    '6弱': 55,
    '6強': 60,
    '7': 70,
    震度1: 10,
    震度2: 20,
    震度3: 30,
    震度4: 40,
    震度5弱: 45,
    震度5強: 50,
    震度6弱: 55,
    震度6強: 60,
    震度7: 70,
  };
  return table[text.trim()] ?? null;
}

/**
 * ------------------
 * 津波コメント文から契約語彙へ変換する。
 * ------------------
 */
function tsunamiKindFromComment(comment: string | null): string | null {
  if (!comment) return null;
  if (comment.includes('大津波警報') || comment.includes('津波警報'))
    return 'Warning';
  if (comment.includes('津波注意報')) return 'Advisory';
  if (comment.includes('心配はありません') || comment.includes('心配なし')) {
    return comment.includes('若干の海面変動') ? 'NonEffective' : 'None';
  }
  if (comment.includes('若干の海面変動')) return 'NonEffective';
  if (comment.includes('調査中')) return 'Checking';
  return null;
}

/* ==============================
   種別別DTO変換
   ============================== */
/* ------------------
   各分岐はコントラクト必須フィールドを、まずメタデータから、次に
   title/region/bodyフォールバックから埋める。ATLASが元のhubより
   少ない構造しか保存していないという理由だけで、検証するクライアントに
   イベントを黙って落とさせないためである。ATLASが保持しない
   フィールドは捏造せずnull／空のままにする。
   ------------------ */
/**
 * ------------------
 * 互換DTO生成の選択肢。ライブ配信かREST／再生かで痩身DTOの要否が変わる。
 * ------------------
 */
export interface CompatDtoOptions {
  /* ------------------
     ライブSSEフレームかどうか。スナップショット種別（river/dam/
     tide）はREST・再生では痩身DTO（kind/key/updatedAt＋種別
     フィールドのみ）で出し、全量シードがプロキシの応答上限に
     収まるようにする。ライブフレームは1件ずつで上限の問題が
     ないため、従来の封筒と全フィールドを保つ（botクライアントが
     id・receivedAt・thresholds等を消費するため）。
     ------------------ */
  live?: boolean;
  kawabouNames?: KawabouNames | null;
}
/* ------------------
   停電の市区町村別差分。storeが保持する前回戸数・前回状態から、
   新たに（new）／継続（ongoing）／増加（increased）／減少
   （decreased）／復旧（recovered）を判定する。前回値が無く
   初検知でもない既存行は unknown とし、推測で新たにしない。
   ------------------ */
function outageChangeOf(event: AtlasEvent): {
  status: 'ongoing' | 'recovered';
  change:
    'new' | 'ongoing' | 'increased' | 'decreased' | 'recovered' | 'unknown';
  previousHouseholds: number | null;
  deltaHouseholds: number | null;
} {
  const meta = event.metadata ?? {};
  const households = num(meta.households);
  const previousHouseholds = num(meta.previousHouseholds);
  const previousStatus = str(meta.previousStatus);
  if (event.status !== 'active') {
    const previous = previousHouseholds ?? households;
    return {
      status: 'recovered',
      change: 'recovered',
      previousHouseholds: previous,
      deltaHouseholds: previous === null ? null : -previous,
    };
  }
  const firstSeen = event.firstSeenAt === (event.updatedAt ?? event.lastSeenAt);
  if (previousStatus !== null && previousStatus !== 'active') {
    return {
      status: 'ongoing',
      change: 'new',
      previousHouseholds,
      deltaHouseholds:
        households === null ? null : households - (previousHouseholds ?? 0),
    };
  }
  if (previousHouseholds === null) {
    return {
      status: 'ongoing',
      change: firstSeen ? 'new' : 'unknown',
      previousHouseholds: null,
      deltaHouseholds: firstSeen ? households : null,
    };
  }
  const delta = households === null ? null : households - previousHouseholds;
  return {
    status: 'ongoing',
    change:
      delta === null
        ? 'unknown'
        : delta > 0
          ? 'increased'
          : delta < 0
            ? 'decreased'
            : 'ongoing',
    previousHouseholds,
    deltaHouseholds: delta,
  };
}

/**
 * ------------------
 * イベント1件を互換クライアント向けDTOへ変換する。見せない場合はnull。
 * ------------------
 */
export function compatEventDto(
  event: AtlasEvent,
  client: CompatClientView,
  policy: PublicPolicy,
  opts: CompatDtoOptions = {},
): Obj | null {
  if (event.kind === 'eew' && client.eewMode === 'off') return null;
  const meta = event.metadata ?? {};
  const base = envelope(event, client, policy);
  /*
   * ------------------
   * スナップショット痩身封筒
   * ------------------
   */
  const snapshotBase: Obj = opts.live
    ? base
    : {
        kind: event.kind,
        key: base.key,
        updatedAt: base.updatedAt,
      };
  const updatedAt = base.updatedAt as string;
  const occurred = event.occurredAt;
  const reportDatetime = isoJst(
    str(meta.reportDatetime) ?? occurred,
    updatedAt,
  );
  const headline = str(meta.headline) ?? event.body ?? event.title;
  const text = event.body;
  const office = str(meta.author) ?? str(meta.office) ?? '気象庁';
  const areas = strList(meta.detailAreas).length
    ? strList(meta.detailAreas)
    : strList(meta.areas).length
      ? strList(meta.areas)
      : event.region
        ? [event.region]
        : [];
  const phenomena = strList(meta.phenomena);
  const released = event.status !== 'active';
  const telegram = {
    office,
    areas,
    headline,
    text,
    reportDatetime,
    sourceUrl: sourceUrlOf(event),
  };

  switch (event.kind) {
    case 'quake': {
      /* ------------------
         p2pは観測点別震度を intensityPoints（{pref,addr,scale,
         isArea}）で保存する。互換契約の points（{pref,name,...}）
         へ写し、prefScales は都道府県ごとの最大震度として導出する。
         ------------------ */
      const rawPoints = arr(meta.points).length
        ? arr(meta.points)
        : arr(meta.intensityPoints);
      const points = rawPoints
        .map(raw => {
          const p = obj(raw);
          return {
            pref: str(p.pref) ?? '',
            name: str(p.name) ?? str(p.addr) ?? '',
            isArea: bool(p.isArea) ?? false,
            scale: scaleCode(p.scale) ?? num(p.scale) ?? -1,
          };
        })
        .filter(p => p.name !== '' || p.pref !== '');
      let prefScales = arr(meta.prefScales)
        .map(raw => {
          const p = obj(raw);
          return {
            pref: str(p.pref) ?? '',
            scale: scaleCode(p.scale) ?? num(p.scale) ?? -1,
          };
        })
        .filter(p => p.pref !== '');
      if (!prefScales.length && points.length) {
        const byPref = new Map<string, number>();
        for (const point of points) {
          if (!point.pref) continue;
          byPref.set(
            point.pref,
            Math.max(byPref.get(point.pref) ?? -1, point.scale),
          );
        }
        prefScales = [...byPref.entries()].map(([pref, scale]) => ({
          pref,
          scale,
        }));
      }
      const foreign =
        bool(meta.foreign) ??
        ['usgs', 'emsc', 'bmkg', 'cwa', 'hko', 'gdacs', 'ptwc'].includes(
          event.sourceId,
        );
      const hypocenter = event.region ?? str(meta.hypocenter) ?? '不明';
      const maxScale =
        scaleCode(meta.maxScale) ??
        num(meta.maxScale) ??
        scaleCode(meta.maxIntensity) ??
        (points.length ? Math.max(...points.map(pt => pt.scale)) : -1);
      const magnitude =
        event.magnitude !== null && event.magnitude >= 0
          ? event.magnitude
          : null;
      /* ------------------
         プレースホルダ地震を出さない: jma-xmlフィード由来の
         「震源・震度情報」は電文タイトルだけで震源名・マグニ
         チュード・最大震度を持たず、実地震（p2p等）と並ぶと
         空の地震として表示される。実値を持つ地震だけを出す。
         ------------------ */
      if (
        magnitude === null &&
        maxScale < 0 &&
        (hypocenter === '震源・震度情報' ||
          hypocenter === '不明' ||
          event.sourceId === 'jma-xml')
      ) {
        return null;
      }
      /*
       * ------------------
       * p2p津波区分から契約語彙へ
       * ------------------
       */
      const tsunamiKind =
        str(meta.tsunamiKind) ??
        (
          {
            none: 'None',
            unknown: 'Unknown',
            checking: 'Checking',
            'non-effective': 'NonEffective',
            watch: 'Advisory',
            warning: 'Warning',
          } as Record<string, string>
        )[str(meta.tsunamiStatus) ?? ''] ??
        tsunamiKindFromComment(str(meta.tsunamiComment)) ??
        'Unknown';
      return {
        ...base,
        time: jstText(occurred, updatedAt),
        announcedTime: jstText(
          str(meta.sourceUpdatedAt) ?? occurred,
          updatedAt,
        ),
        hypocenter,
        maxScale,
        points,
        prefScales,
        telegramId: event.externalId ?? base.key,
        issueType: str(meta.issueType),
        magnitude,
        /*
         * ------------------
         * 深さは整数km（契約表示は整数前提）
         * ------------------
         */
        depthKm:
          event.depthKm !== null && event.depthKm >= 0
            ? Math.round(event.depthKm)
            : null,
        lat: event.latitude,
        lon: event.longitude,
        foreign,
        tsunamiKind,
        tsunamiText: str(meta.tsunamiText) ?? str(meta.tsunamiComment),
        lg: meta.lg && typeof meta.lg === 'object' ? meta.lg : null,
        body: text,
      };
    }
    case 'eew': {
      const estScale =
        scaleCode(meta.estScale) ?? scaleCode(meta.maxIntensity) ?? -1;
      const common = {
        ...base,
        time: jstText(
          str(meta.announcedAt) ?? str(meta.sourceUpdatedAt) ?? occurred,
          updatedAt,
        ),
        originTime: jstText(occurred, updatedAt),
        estScale,
        isWarn: bool(meta.isWarn) ?? event.title.includes('警報'),
        cancel: bool(meta.isCancel) ?? bool(meta.cancel) ?? released,
        isFinal: bool(meta.isFinal) ?? false,
        hypocenter: event.region ?? '不明',
        /* ------------------
           対象都道府県は警報対象（warnAreas）を優先し、予報級で
           空の場合は予想震度分布（areaScales）の都道府県で補う。
           ------------------ */
        prefs: strList(meta.warnAreas).length
          ? strList(meta.warnAreas)
          : [
              ...new Set(
                arr(meta.areaScales)
                  .map(raw => str(obj(raw).pref))
                  .filter((p): p is string => p !== null),
              ),
            ],
      };
      if (client.eewMode === 'summary') {
        /* ------------------
           summary EEW: 表示フィールドのみ。このモードではマグニチュード、
           深さ、座標、報数、イベントid、地域震度がサーバーを出ない。
           ------------------ */
        return {
          ...common,
          title: `緊急地震速報${event.region ? ` ${event.region}` : ''}`,
          region: event.region,
          body: null,
          magnitude: null,
          depthKm: null,
          lat: null,
          lon: null,
          estMagnitude: null,
          serial: null,
          eventId: null,
          isAssumption: bool(meta.isAssumption) ?? false,
          areaScales: [],
          areaArrivals: [],
          lgForecast: null,
        };
      }
      return {
        ...common,
        body: text,
        serial: num(meta.serial),
        eventId: str(meta.eventId) ?? event.externalId,
        isAssumption: bool(meta.isAssumption) ?? false,
        depthKm: event.depthKm,
        estMagnitude: event.magnitude,
        magnitude: event.magnitude,
        lat: event.latitude,
        lon: event.longitude,
        areaScales: arr(meta.areaScales).map(raw => {
          const a = obj(raw);
          return {
            pref: str(a.pref) ?? '',
            name: str(a.name) ?? '',
            scale: scaleCode(a.scale) ?? num(a.scale) ?? estScale,
            /*
             * ------------------
             * 上限不明（null）と「程度以上」（99）を区別して渡す。
             * ------------------
             */
            scaleTo: a.scaleTo === null ? null : (num(a.scaleTo) ?? 99),
            lgFrom: num(a.lgFrom),
            lgTo: num(a.lgTo),
          };
        }),
        areaArrivals: arr(meta.areaArrivals).map(raw => {
          const a = obj(raw);
          return {
            pref: str(a.pref) ?? '',
            /*
             * ------------------
             * 到達予想時刻は契約のJSTテキスト形式で渡す。
             * ------------------
             */
            arrivalTime: str(a.arrivalTime)
              ? jstText(str(a.arrivalTime), updatedAt)
              : '',
          };
        }),
        lgForecast:
          meta.lgForecast && typeof meta.lgForecast === 'object'
            ? meta.lgForecast
            : null,
      };
    }
    case 'tsunami': {
      const grade =
        str(meta.grade) ??
        (event.title.includes('大津波警報')
          ? 'MajorWarning'
          : event.title.includes('津波警報')
            ? 'Warning'
            : event.title.includes('津波注意報')
              ? 'Watch'
              : event.title.includes('津波予報')
                ? 'Forecast'
                : 'Unknown');
      const tsunamiAreas = arr(meta.areas)
        .map(raw => {
          const a = obj(raw);
          return {
            name: str(a.name) ?? '',
            grade: str(a.grade) ?? grade,
            maxHeightLabel: str(a.maxHeightLabel),
            maxHeightValue: num(a.maxHeightValue),
            arrivalLabel: str(a.arrivalLabel),
            // --------------------------------------------------
            // 津波新電文（VTSE42/53）由来の追加項目。現行電文
            // 由来では code/kindName/arrivalTime のみ入り、
            // areaDetail は null、cities は空になる。
            // --------------------------------------------------
            code: str(a.code),
            kindName: str(a.kindName),
            arrivalTime: str(a.arrivalTime),
            areaDetail: str(a.areaDetail),
            cities: arr(a.cities)
              .map(rawCity => {
                const c = obj(rawCity);
                return {name: str(c.name) ?? '', code: str(c.code)};
              })
              .filter(c => c.name !== ''),
          };
        })
        .filter(a => a.name !== '');
      return {
        ...base,
        time: jstText(occurred, updatedAt),
        grade,
        cancelled: bool(meta.cancelled) ?? released,
        areas: tsunamiAreas.length
          ? tsunamiAreas
          : event.region && grade !== 'Unknown'
            ? [
                {
                  name: event.region,
                  grade,
                  maxHeightLabel: null,
                  maxHeightValue: null,
                  arrivalLabel: null,
                  code: null,
                  kindName: null,
                  arrivalTime: null,
                  areaDetail: null,
                  cities: [],
                },
              ]
            : [],
        observations: arr(meta.observations),
        magnitude: event.magnitude,
        lat: event.latitude,
        lon: event.longitude,
        body: text,
      };
    }
    case 'quake-advisory': {
      const category =
        str(meta.category) ??
        (event.title.includes('北海道') || event.title.includes('三陸')
          ? 'hokkaido-sanriku'
          : event.title.includes('南海トラフ') &&
              (event.title.includes('臨時') || text?.includes('調査中'))
            ? 'nankai-temporary'
            : event.title.includes('南海トラフ')
              ? 'nankai-commentary'
              : 'other');
      const keyword =
        ['巨大地震警戒', '巨大地震注意', '調査終了', '調査中'].find(
          k => event.title.includes(k) || text?.includes(k),
        ) ?? null;
      return {
        ...base,
        ...telegram,
        category,
        keyword,
        title: event.title,
      };
    }
    case 'warning': {
      const warnings = arr(meta.warnings).length
        ? arr(meta.warnings)
            .map(raw => {
              const w = obj(raw);
              return {
                code: str(w.code) ?? '',
                name: str(w.name) ?? '',
                status: str(w.status) ?? '発表',
                severity: num(w.severity) ?? severityNumber(event),
              };
            })
            .filter(w => w.name !== '')
        : phenomena.map(name => ({
            code: '',
            name,
            status: '発表',
            severity: name.includes('特別警報')
              ? 4
              : name.includes('警報')
                ? 3
                : 2,
          }));
      const maxSeverity =
        num(meta.maxSeverity) ??
        (warnings.length
          ? Math.max(...warnings.map(w => w.severity))
          : severityNumber(event));
      return {
        ...base,
        prefName: prefNameOf(event) ?? event.region ?? '不明',
        /* ------------------
           areaNameは詳細XMLの対象区域（detailAreas）を使う。
           regionは都道府県名と重複するため使わず、無ければ空。
           ------------------ */
        areaName: str(meta.areaName) ?? strList(meta.detailAreas).join('、'),
        headline,
        reportDatetime,
        time: reportDatetime,
        released,
        warnings,
        maxSeverity,
        body: text,
      };
    }
    case 'typhoon': {
      const numberMatch = event.title.match(/台風第?\s*(\d+)\s*号/);
      return {
        ...base,
        time: jstText(occurred, updatedAt),
        number: str(meta.number) ?? (numberMatch ? numberMatch[1]! : null),
        name: str(meta.name),
        englishName: str(meta.englishName),
        lines: text ? text.split('\n').filter(Boolean) : [event.title],
        body: text,
      };
    }
    case 'flood': {
      const river =
        str(meta.river) ?? event.region ?? prefNameOf(event) ?? event.title;
      return {
        ...base,
        ...telegram,
        severity:
          num(meta.severity) ?? num(meta.level) ?? severityNumber(event),
        river,
        rivers: strList(meta.rivers).length ? strList(meta.rivers) : [river],
        area: event.region,
        category: str(meta.category) ?? str(meta.element),
        cancelled: released,
        title: event.title,
        stations: arr(meta.stations),
        level: num(meta.level),
        lat: event.latitude,
        lon: event.longitude,
      };
    }
    case 'sediment': {
      const prefName = prefNameOf(event) ?? event.region ?? '不明';
      return {
        ...base,
        prefName,
        cityName:
          str(meta.cityName) ?? str(meta.city) ?? event.region ?? prefName,
        cityCode: str(meta.cityCode),
        reportDatetime,
        headline,
        released,
        level: num(meta.level),
        lat: event.latitude,
        lon: event.longitude,
        body: text,
      };
    }
    case 'tornado':
      return {
        ...base,
        ...telegram,
        validUntil: event.expiresAt ? isoJst(event.expiresAt, updatedAt) : null,
        witnessed: bool(meta.witnessed) ?? false,
        title: event.title,
      };
    case 'record-rain': {
      const rainMatch = text?.match(/(\d+(?:\.\d+)?)\s*(?:ミリ|mm)/);
      return {
        ...base,
        ...telegram,
        station: str(meta.station) ?? event.region,
        rainfallMm:
          num(meta.rainfallMm) ?? (rainMatch ? Number(rainMatch[1]) : null),
        rainfallLabel: str(meta.rainfallLabel),
        rainfallType: str(meta.rainfallType) ?? 'observed',
        title: event.title,
      };
    }
    case 'linear-rain':
      return {...base, ...telegram, title: event.title};
    case 'volcano':
      return {
        ...base,
        ...telegram,
        volcanoName: str(meta.volcanoName) ?? event.region ?? event.title,
        category:
          str(meta.category) ??
          (event.title.includes('降灰')
            ? '降灰予報'
            : event.title.includes('噴火警報')
              ? '噴火警報'
              : event.title.includes('噴火速報')
                ? '噴火速報'
                : '火山情報'),
        level: num(meta.level),
        levelName: str(meta.volcanoLevelLabel) ?? str(meta.levelName),
        title: event.title,
        lat: event.latitude,
        lon: event.longitude,
        volcanoCode: str(meta.volcanoCode),
        plume: meta.plume ?? null,
        eruption: meta.eruption ?? null,
        ashfall: meta.ashfall ?? null,
      };
    case 'heat': {
      const level = num(meta.level) ?? 1;
      return {
        ...base,
        areaName: str(meta.areaName) ?? event.region ?? event.title,
        areaCode: str(meta.areaCode),
        prefName: prefNameOf(event) ?? event.region,
        level,
        levelName:
          str(meta.levelName) ??
          (level >= 3 ? '熱中症特別警戒アラート' : '熱中症警戒アラート'),
        reportDatetime,
        released,
        target1:
          meta.target1 && typeof meta.target1 === 'object'
            ? meta.target1
            : {date: str(meta.targetDate1), flag: level},
        target2:
          meta.target2 && typeof meta.target2 === 'object'
            ? meta.target2
            : {date: str(meta.targetDate2), flag: level},
        maxWbgt: num(meta.maxWbgt),
        maxWbgtStation: str(meta.maxWbgtStation),
        stations: arr(meta.stations),
        body: text,
      };
    }
    case 'weather-info': {
      /* ------------------
         categoryは日本語語彙（大雨／大雪・暴風雪／台風／高温／
         低温／少雨／早期天候／その他）で出す。クライアントは
         そのまま「分類」として表示するため、英語コードを出さない。
         判定はタイトル・見出し・本文のキーワードによる。
         ------------------ */
      const vocab = [
        '大雨',
        '大雪・暴風雪',
        '台風',
        '高温',
        '低温',
        '少雨',
        '早期天候',
        'その他',
      ];
      const given = str(meta.category);
      const haystack = `${event.title} ${headline ?? ''} ${text ?? ''}`;
      const category =
        given && vocab.includes(given)
          ? given
          : /台風/.test(haystack)
            ? '台風'
            : /大雪|暴風雪/.test(haystack)
              ? '大雪・暴風雪'
              : /大雨|豪雨|線状降水帯/.test(haystack)
                ? '大雨'
                : /高温|猛暑/.test(haystack)
                  ? '高温'
                  : /低温/.test(haystack)
                    ? '低温'
                    : /少雨/.test(haystack)
                      ? '少雨'
                      : /早期天候/.test(haystack)
                        ? '早期天候'
                        : 'その他';
      return {
        ...base,
        ...telegram,
        category,
        title: event.title,
      };
    }
    case 'marine-warning':
    case 'marine-forecast': {
      const warnings = arr(meta.warnings).length
        ? arr(meta.warnings)
            .map(raw => {
              const w = obj(raw);
              return {
                name: str(w.name) ?? '',
                code: str(w.code) ?? '',
                areas: strList(w.areas),
              };
            })
            .filter(w => w.name !== '')
        : phenomena.map(name => ({name, code: '', areas}));
      return {
        ...base,
        ...telegram,
        warnings,
        category:
          str(meta.category) ??
          (event.title.includes('全般') ? 'general' : 'local'),
        title: event.title,
        targetDateTime: occurred ? isoJst(occurred, updatedAt) : null,
        validUntil: event.expiresAt ? isoJst(event.expiresAt, updatedAt) : null,
      };
    }
    case 'forecast':
      return {
        ...base,
        ...telegram,
        category:
          str(meta.category) ??
          (event.title.includes('週間')
            ? 'weekly'
            : event.title.includes('概況')
              ? 'overview'
              : 'daily'),
        title: event.title,
        targetDateTime: occurred ? isoJst(occurred, updatedAt) : null,
        validUntil: event.expiresAt ? isoJst(event.expiresAt, updatedAt) : null,
      };
    case 'outlook':
      return {
        ...base,
        ...telegram,
        category:
          str(meta.category) ??
          (event.title.includes('2週間') || event.title.includes('２週間')
            ? 'two-week'
            : event.title.includes('季節') ||
                event.title.includes('か月予報') ||
                event.title.includes('暖候期') ||
                event.title.includes('寒候期')
              ? 'seasonal'
              : event.title.includes('早期天候')
                ? 'early-weather'
                : 'possibility'),
        title: event.title,
        targetDateTime: occurred ? isoJst(occurred, updatedAt) : null,
        validUntil: event.expiresAt ? isoJst(event.expiresAt, updatedAt) : null,
      };
    case 'lightning': {
      const prefName = prefNameOf(event) ?? event.region ?? '不明';
      const maxLevel = num(meta.maxLevel) ?? num(meta.level) ?? 0;
      const names = ['', '雷可能性あり', '雷あり', 'やや激しい雷', '激しい雷'];
      return {
        ...base,
        prefCode: str(meta.prefCode) ?? prefCodeOf(prefName),
        prefName,
        maxLevel,
        maxLevelName: str(meta.maxLevelName) ?? names[maxLevel] ?? '',
        municipalities: arr(meta.municipalities),
        meshCount: num(meta.meshCount) ?? 1,
        levelCounts:
          meta.levelCounts && typeof meta.levelCounts === 'object'
            ? meta.levelCounts
            : {[String(maxLevel)]: 1},
        released,
        baseTime: str(meta.baseTime),
        validTime:
          str(meta.validTime) ??
          (occurred ? isoJst(occurred, updatedAt) : null),
        sourceUrl: sourceUrlOf(event),
        lat: event.latitude,
        lon: event.longitude,
      };
    }
    case 'river': {
      const ovlvl = num(meta.ovlvl);
      const stateSeverity =
        num(meta.stateSeverity) ??
        (ovlvl === null
          ? severityNumber(event)
          : ovlvl >= 90
            ? 5
            : ovlvl >= 70
              ? 4
              : ovlvl >= 50
                ? 3
                : ovlvl >= 20
                  ? 2
                  : ovlvl >= 10
                    ? 1
                    : 0);
      const stationCode =
        str(meta.stationCode) ??
        str(meta.stationCd) ??
        (event.externalId ?? (base.key as string)).replace(
          /^kawabou-(rain-)?/,
          '',
        );
      const prefName = prefNameOf(event) ?? event.region;
      /*
       * ------------------
       * 名称はメタデータ→運用者マスタ→暫定名の順
       * ------------------
       */
      const names = opts.kawabouNames;
      const masterStation = names?.stations.get(stationCode);
      const masterRiver =
        meta.riverCd !== null && meta.riverCd !== undefined
          ? names?.rivers.get(String(meta.riverCd))
          : undefined;
      const masterSystem =
        meta.rsysCd !== null && meta.rsysCd !== undefined
          ? names?.systems.get(String(meta.rsysCd))
          : undefined;
      const stationName =
        str(meta.stationName) ??
        str(masterStation?.stationName) ??
        str(masterStation?.name) ??
        (prefName ? `${prefName} ${stationCode}` : stationCode);
      const riverName =
        str(meta.riverName) ??
        str(masterStation?.riverName) ??
        str(masterRiver?.riverName) ??
        str(masterRiver?.name) ??
        '';
      const systemName =
        str(meta.systemName) ??
        str(masterStation?.systemName) ??
        str(masterRiver?.systemName) ??
        str(masterSystem?.systemName) ??
        str(masterSystem?.name) ??
        '';
      const observedAt = jstTextShort(
        str(meta.observedAt) ?? occurred,
        updatedAt,
      );
      const thresholdsRaw = obj(meta.thresholds);
      const thresholds = {
        standby: num(thresholdsRaw.standby),
        caution: num(thresholdsRaw.caution),
        refuge: num(thresholdsRaw.refuge),
        danger: num(thresholdsRaw.danger),
        flood: num(thresholdsRaw.flood),
      };
      const rain10m = num(meta.rain10m);
      return {
        ...snapshotBase,
        stationCode,
        levelState: released
          ? '平常'
          : (str(meta.levelState) ?? str(meta.state) ?? event.title),
        observedAt,
        /* ------------------
           痩身DTOでは既定の metric=level と空の河川名・水系名を
           省略する（欠落は level／空文字として読まれる）。
           ------------------ */
        ...(opts.live || str(meta.metric) === 'rain'
          ? {metric: str(meta.metric) ?? 'level'}
          : {}),
        stationName,
        ...(opts.live || riverName ? {riverName} : {}),
        ...(opts.live || systemName ? {systemName} : {}),
        value: num(meta.value) ?? num(meta.levelM),
        /* ------------------
           痩身DTOではnullの rain10m と全nullの thresholds を
           省略する（クライアントは欠落をnullとして読む）。
           ライブフレームでは従来どおり常に出す。
           ------------------ */
        ...(opts.live || rain10m !== null ? {rain10m} : {}),
        stateSeverity: released ? 0 : stateSeverity,
        ...(opts.live || Object.values(thresholds).some(v => v !== null)
          ? {thresholds}
          : {}),
        ...(opts.live ? {time: observedAt, prefName, body: text} : {}),
      };
    }
    case 'dam': {
      const damCode =
        str(meta.damCode) ??
        (event.externalId ?? (base.key as string)).replace(/^kawabou-dam-/, '');
      const prefName = prefNameOf(event) ?? event.region;
      const names = opts.kawabouNames;
      const masterDam = names?.dams.get(damCode);
      const masterRiver =
        meta.riverCd !== null && meta.riverCd !== undefined
          ? names?.rivers.get(String(meta.riverCd))
          : undefined;
      const masterSystem =
        meta.rsysCd !== null && meta.rsysCd !== undefined
          ? names?.systems.get(String(meta.rsysCd))
          : undefined;
      const observedAt = jstTextShort(
        str(meta.observedAt) ?? occurred,
        updatedAt,
      );
      const quantities: Obj = {};
      for (const field of [
        'storageLevel',
        'storageRate',
        'inflow',
        'outflow',
      ]) {
        const value = num(meta[field]);
        if (opts.live || value !== null) quantities[field] = value;
      }
      return {
        ...snapshotBase,
        damCode,
        observedAt,
        discharging: released ? false : (bool(meta.discharging) ?? false),
        /* ------------------
           ダム名はメタデータ→運用者マスタ→都道府県＋コードの
           暫定名。空欄のまま出さない。
           ------------------ */
        name:
          str(meta.name) ??
          str(masterDam?.name) ??
          (prefName ? `${prefName} ${damCode}` : damCode),
        ...(() => {
          const riverName =
            str(meta.riverName) ??
            str(masterDam?.riverName) ??
            str(masterRiver?.riverName) ??
            str(masterRiver?.name) ??
            '';
          const systemName =
            str(meta.systemName) ??
            str(masterDam?.systemName) ??
            str(masterRiver?.systemName) ??
            str(masterSystem?.systemName) ??
            str(masterSystem?.name) ??
            '';
          return {
            ...(opts.live || riverName ? {riverName} : {}),
            ...(opts.live || systemName ? {systemName} : {}),
          };
        })(),
        ...quantities,
        ...(opts.live ? {time: observedAt, prefName, body: text} : {}),
      };
    }
    case 'tide': {
      const levelCm =
        num(meta.levelCm) ??
        num(event.title.match(/(-?\d+(?:\.\d+)?)\s*cm/)?.[1]) ??
        0;
      const level4 = num(meta.standardLevel4Cm) ?? num(meta.standardLevel4);
      const level5 = num(meta.standardLevel5Cm) ?? num(meta.standardLevel5);
      const departureCm = num(meta.departureCm);
      const observedAt = isoJst(occurred, updatedAt);
      return {
        ...snapshotBase,
        stationCode:
          str(meta.stationCode) ??
          (typeof meta.stationCode === 'number'
            ? String(meta.stationCode)
            : (event.externalId ?? (base.key as string))
                .replace(/^tide-/, '')
                .replace(/-\d{8}$/, '')),
        stationName: str(meta.stationName) ?? event.region ?? '不明',
        observedAt,
        levelCm,
        operatorType: str(meta.operatorType),
        operatorName: str(meta.operatorName),
        address: str(meta.address),
        lat: event.latitude,
        lon: event.longitude,
        cityCode: str(meta.cityCode),
        cityName: str(meta.cityName),
        warningAreaCode: str(meta.warningAreaCode),
        standardLevel4Cm: level4,
        standardLevel5Cm: level5,
        standardState:
          str(meta.standardState) ??
          (level5 !== null && levelCm >= level5
            ? 'above-level5'
            : level4 !== null && levelCm >= level4
              ? 'above-level4'
              : level4 !== null || level5 !== null
                ? 'below'
                : 'unknown'),
        astroCm:
          num(meta.astroCm) ??
          (departureCm !== null ? levelCm - departureCm : null),
        departureCm,
        maxLevelCm: num(meta.maxLevelCm) ?? levelCm,
        maxDepartureCm: num(meta.maxDepartureCm) ?? departureCm,
        sourceUrl: sourceUrlOf(event),
        ...(opts.live ? {time: observedAt, body: text} : {}),
      };
    }
    case 'road-closure': {
      const roadName = str(meta.roadName) ?? event.title;
      return {
        ...base,
        roadName,
        section: str(meta.section) ?? event.region ?? '',
        title: event.title,
        time: isoJst(occurred, updatedAt),
        status: released ? 'lifted' : 'active',
        provider: str(meta.provider) ?? str(meta.source),
        administrator: str(meta.administrator),
        routeCode: str(meta.routeCode),
        direction: str(meta.direction),
        sectionStart: str(meta.sectionStart),
        sectionEnd: str(meta.sectionEnd),
        category: str(meta.category),
        causeText: str(meta.causeText) ?? str(meta.cause),
        startedAt: occurred ? isoJst(occurred, updatedAt) : null,
        liftPlannedAt: str(meta.liftPlannedAt),
        announcedAt: isoJst(str(meta.announcedAt) ?? occurred, updatedAt),
        prefecture: str(meta.prefecture) ?? event.region,
        roadClass: str(meta.roadClass),
        winter: bool(meta.winter) ?? false,
        lengthKm: num(meta.lengthKm),
        note: str(meta.note),
        sourceUrl: sourceUrlOf(event),
        body: text,
      };
    }
    case 'evacuation': {
      const cityName =
        str(meta.cityName) ?? str(meta.city) ?? event.region ?? '不明';
      const districts = arr(meta.districts).map(raw => {
        const d = obj(raw);
        return {
          name: str(d.name) ?? cityName,
          category: str(d.category) ?? '',
          level: num(d.level),
          status: str(d.status) ?? (released ? 'lifted' : 'issued'),
          issuedAt: str(d.issuedAt),
          households: num(d.households),
          people: num(d.people),
        };
      });
      const badges = strList(meta.badges);
      return {
        ...base,
        prefName:
          str(meta.prefName) ??
          str(meta.prefecture) ??
          prefNameOf(event) ??
          '不明',
        prefCode: str(meta.prefCode) ?? str(meta.prefectureCode),
        cityName,
        cityCode: str(meta.cityCode),
        districts: districts.length
          ? districts
          : badges.map(badge => ({
              name: cityName,
              category: badge,
              level: num(meta.level),
              status: released ? 'lifted' : 'issued',
              issuedAt: null,
              households: null,
              people: null,
            })),
        official: bool(meta.official) ?? event.sourceId === 'evac-portal',
        status: released ? 'lifted' : 'issued',
        maxLevel: num(meta.maxLevel) ?? num(meta.level),
        headline: str(meta.headline) ?? headline,
        announcedAt: occurred ? isoJst(occurred, updatedAt) : null,
        time: isoJst(occurred, updatedAt),
        totalHouseholds: num(meta.totalHouseholds),
        totalPeople: num(meta.totalPeople),
        sourceUrl: sourceUrlOf(event),
        body: text,
      };
    }
    case 'power-outage': {
      const households = num(meta.households);
      const lessThan = bool(meta.lessThan) ?? false;
      const label =
        str(meta.householdsLabel) ??
        (households === null
          ? null
          : `${lessThan ? '約' : ''}${households}戸${lessThan ? '未満' : ''}`);
      const muniName = str(meta.municipality) ?? event.region ?? '不明';
      const change = outageChangeOf(event);
      /* ------------------
         市区町村ごとに状態と差分を付ける。復旧した市区町村は
         households=0 とし、前回戸数と差分で復旧が分かるようにする
         （集約DTOの合計にも0として寄与する）。メタデータに
         市区町村一覧を持つ形式では前回値が市区町村単位で無いため、
         復旧以外は unknown とする。
         ------------------ */
      const municipalities = arr(meta.municipalities).length
        ? arr(meta.municipalities).map(raw => {
            const muni = obj(raw);
            return {
              ...muni,
              status: released ? 'recovered' : 'ongoing',
              change: released ? 'recovered' : 'unknown',
              previousHouseholds: null,
              deltaHouseholds: null,
            };
          })
        : [
            {
              name: muniName,
              households: released ? 0 : households,
              householdsLabel: released ? '0戸' : label,
              lessThan: released ? false : lessThan,
              districts: arr(meta.districts),
              status: change.status,
              change: change.change,
              previousHouseholds: change.previousHouseholds,
              deltaHouseholds: change.deltaHouseholds,
            },
          ];
      return {
        ...base,
        utilityId: str(meta.utilityId) ?? str(meta.company),
        utilityName:
          str(meta.utilityName) ?? str(meta.companyName) ?? event.title,
        prefName:
          str(meta.prefName) ?? str(meta.prefecture) ?? event.region ?? '不明',
        prefCode: str(meta.prefCode) ?? str(meta.prefectureCode),
        municipalities,
        status: released ? 'recovered' : 'ongoing',
        totalHouseholds: num(meta.totalHouseholds) ?? households,
        totalHouseholdsLabel: str(meta.totalHouseholdsLabel) ?? label,
        reportedAt: isoJst(str(meta.reportedAt) ?? occurred, updatedAt),
        transition: str(meta.transition),
        sourceUrl: sourceUrlOf(event),
        body: text,
      };
    }
    case 'telecom-outage': {
      const carrierRaw = str(meta.carrier) ?? '';
      const carrier = ['docomo', 'rakuten', 'softbank'].includes(carrierRaw)
        ? carrierRaw
        : event.title.includes('ドコモ')
          ? 'docomo'
          : event.title.includes('楽天')
            ? 'rakuten'
            : 'softbank';
      const statusRaw = str(meta.status);
      return {
        ...base,
        carrier,
        carrierName:
          str(meta.carrierName) ??
          (
            {
              docomo: 'NTTドコモ',
              rakuten: '楽天モバイル',
              softbank: 'ソフトバンク',
            } as Record<string, string>
          )[carrier]!,
        areas: arr(meta.areas)
          .map(raw => {
            const a = obj(raw);
            return {
              name: str(a.name) ?? '',
              status: str(a.status),
            };
          })
          .filter(a => a.name !== ''),
        status: released
          ? 'recovered'
          : statusRaw === 'down'
            ? 'down'
            : 'degraded',
        startedAt:
          str(meta.startedAt) ??
          (occurred ? isoJst(occurred, updatedAt) : null),
        endedAt: released ? updatedAt : str(meta.endedAt),
        detail: str(meta.detail) ?? text,
        reportedAt: isoJst(str(meta.reportedAt) ?? occurred, updatedAt),
        time: isoJst(occurred, updatedAt),
        sourceUrl: sourceUrlOf(event),
        body: text,
      };
    }
    case 'fdma-report': {
      const damageRaw = obj(meta.damage);
      const totalRaw = obj(damageRaw.total);
      const damageFields = [
        'deaths',
        'deathsRelated',
        'missing',
        'injuredSerious',
        'injuredMinor',
        'injuredTotal',
        'humanTotal',
        'housesDestroyed',
        'housesHalfDestroyed',
        'housesFloodAbove',
        'housesFloodBelow',
        'housesPartial',
        'housesTotal',
      ];
      const damageRow = (raw: Obj, fallbackName = ''): Obj => {
        const row: Obj = {name: str(raw.name) ?? fallbackName};
        for (const field of damageFields) row[field] = num(raw[field]);
        return row;
      };
      /* ------------------
         被害表が抽出できていない報告でも、合計行の名前は
         「合計」とし（空欄の合計行を出さない）、対象区域は
         被害表の都道府県行から導出する。数値は捏造せずnullの
         まま（未報告）とする。
         ------------------ */
      const prefectureRows = arr(damageRaw.prefectures)
        .map(raw => damageRow(obj(raw)))
        .filter(row => row.name !== '');
      const fdmaAreas = areas.length
        ? areas
        : prefectureRows.map(row => String(row.name));
      return {
        ...base,
        stem:
          str(meta.stem) ??
          (event.externalId ?? (base.key as string)).replace(/^fdma-/, ''),
        title: event.title,
        titleCore: str(meta.titleCore),
        reportNo: num(meta.reportNo) ?? num(meta.reportNumber) ?? 0,
        publishedAt: isoJst(str(meta.publishedAt) ?? occurred, updatedAt),
        issuer: str(meta.issuer) ?? '総務省消防庁',
        areas: fdmaAreas,
        damage: {
          prefectures: prefectureRows,
          total: damageRow(totalRaw, '合計'),
        },
        evacuation:
          meta.evacuation && typeof meta.evacuation === 'object'
            ? meta.evacuation
            : null,
        hq: arr(meta.hq),
        sourceUrl: sourceUrlOf(event),
        body: text,
      };
    }
    default: {
      /* ------------------
         bot専用種別: 封筒と、ATLASがその種別について実際に保持する
         構造化メタデータを許可リストの下で出す。内部管理情報（scopeキー、
         原本、クローズ記録）が決して出ないようにするため。
         ------------------ */
      const allow: Record<string, string[]> = {
        userquake: ['count', 'confidence'],
        'hazard-risk': [
          'prefCode',
          'prefName',
          'maxLevel',
          'maxLevelName',
          'elements',
          'tileCount',
          'baseTime',
          'validTime',
        ],
        'air-quality': [
          'pm25',
          'stationCode',
          'station',
          'prefectureCode',
          'municipality',
        ],
        'traffic-anomaly': ['roadName', 'section', 'value'],
        wave: [
          'stationCode',
          'stationName',
          'waveHeightM',
          'wavePeriodS',
          'waveDirection',
          'waveDirectionJa',
          'estimated',
          'observedAt',
        ],
        'global-alert': ['eventType', 'alertLevel', 'episodeId'],
        'tide-info': ['code', 'author'],
      };
      const extra: Obj = {};
      for (const key of allow[event.kind] ?? []) {
        if (meta[key] !== undefined) extra[key] = meta[key];
      }
      return {
        ...base,
        ...extra,
        time: isoJst(occurred, updatedAt),
        reportDatetime,
        headline,
        text,
        body: text,
        lat: event.latitude,
        lon: event.longitude,
        magnitude: event.magnitude,
        depthKm: event.depthKm,
        released,
        sourceUrl: sourceUrlOf(event),
      };
    }
  }
}

/* ==============================
   集約単位への畳み込み
   ============================== */
/* ------------------
   ATLASは一部種別をコントラクト単位より細かく保存する: 停電は
   市区町村ごと（コントラクト: 電力会社×都道府県）、雷はタイルごと
   （コントラクト: 都道府県）、タイル土砂／洪水はメッシュごと
   （コントラクト: 市区町村／河川）。これらは最新のupdatedAtを持つ
   コントラクト単位ごとのDTO 1件へ畳み込まれ、件数、REST、再生、
   ライブフレームが全て同じ集合を表す。
   ------------------ */
/**
 * ------------------
 * 集約フレームで束ねるグループ名を返す。束ねない種別はnull。
 * ------------------
 */
export function aggregateGroupOf(event: AtlasEvent): string | null {
  const meta = event.metadata ?? {};
  if (event.kind === 'power-outage') {
    const utility =
      str(meta.company) ??
      str(meta.utilityId) ??
      str(meta.companyName) ??
      'unknown';
    const pref =
      str(meta.prefectureCode) ??
      str(meta.prefCode) ??
      str(meta.prefecture) ??
      event.region ??
      'unknown';
    return `power-outage:${utility}:${pref}`;
  }
  if (event.kind === 'lightning') {
    return `lightning:${prefNameOf(event) ?? event.region ?? '不明'}`;
  }
  if (event.kind === 'sediment' && event.sourceId === 'jma-risk') {
    return `sediment-tile:${prefNameOf(event) ?? '不明'}`;
  }
  if (event.kind === 'flood' && event.sourceId === 'jma-risk') {
    return (
      `flood-tile:${prefNameOf(event) ?? '不明'}:` +
      `${str(meta.element) ?? 'flood'}`
    );
  }
  return null;
}

/**
 * ------------------
 * 同一グループの複数イベントを、クライアントが読む1件の集約DTOへ畳む。
 * ------------------
 */
export function foldGroup(
  groupKey: string,
  events: AtlasEvent[],
  client: CompatClientView,
  policy: PublicPolicy,
  opts: CompatDtoOptions = {},
): Obj | null {
  const sorted = [...events].sort((a, b) =>
    (b.updatedAt ?? b.lastSeenAt).localeCompare(a.updatedAt ?? a.lastSeenAt),
  );
  const newest = sorted[0]!;
  const dto = compatEventDto(newest, client, policy, opts);
  if (!dto) return null;
  dto.key = groupKey;
  dto._rowid = Math.max(
    ...sorted.map(e => (e as AtlasEvent & {rowid?: number}).rowid ?? 0),
  );
  dto.receivedAt = isoUtc(
    sorted.map(e => e.firstSeenAt).sort()[0]!,
    dto.updatedAt as string,
  );
  /* ------------------
     集約状態はグループ全体で決める。最新メンバーが解決済みでも
     他に有効なメンバーが残っていれば、集約DTOは有効として出す
     （最新イベントを土台にしたDTOの終了状態をそのまま出さない）。
     ------------------ */
  const anyActive = sorted.some(e => e.status === 'active');
  if (anyActive) {
    dto.status = 'active';
    if ('released' in dto) dto.released = false;
    if ('cancelled' in dto) dto.cancelled = false;
    if (newest.kind === 'power-outage') dto.status = 'ongoing';
    if ('endedAt' in dto) dto.endedAt = null;
  }
  if (newest.kind === 'power-outage') {
    const byName = new Map<string, Obj>();
    let total = 0;
    let anyTotal = false;
    for (const event of sorted) {
      const one = compatEventDto(event, client, policy, opts);
      for (const raw of arr(one?.municipalities)) {
        const muni = obj(raw);
        const name = str(muni.name) ?? '';
        if (name && !byName.has(name)) byName.set(name, muni);
      }
    }
    for (const muni of byName.values()) {
      const households = num(muni.households);
      if (households !== null) {
        total += households;
        anyTotal = true;
      }
    }
    dto.municipalities = [...byName.values()];
    dto.totalHouseholds = anyTotal ? total : null;
    dto.totalHouseholdsLabel = anyTotal ? `${total}戸` : null;
  } else if (newest.kind === 'lightning') {
    const levelCounts: Record<string, number> = {};
    let maxLevel = 0;
    for (const event of sorted) {
      const level =
        num(event.metadata.level) ?? num(event.metadata.maxLevel) ?? 0;
      maxLevel = Math.max(maxLevel, level);
      levelCounts[String(level)] = (levelCounts[String(level)] ?? 0) + 1;
    }
    const names = ['', '雷可能性あり', '雷あり', 'やや激しい雷', '激しい雷'];
    dto.maxLevel = maxLevel;
    dto.maxLevelName = names[maxLevel] ?? '';
    dto.meshCount = sorted.length;
    dto.levelCounts = levelCounts;
    dto.released = sorted.every(e => e.status !== 'active');
  } else if (newest.kind === 'sediment') {
    dto.level = Math.max(...sorted.map(e => num(e.metadata.level) ?? 0));
    dto.cityName = dto.prefName;
    dto.released = sorted.every(e => e.status !== 'active');
  } else if (newest.kind === 'flood') {
    dto.severity = Math.max(...sorted.map(e => num(e.metadata.level) ?? 0));
    dto.level = dto.severity;
    dto.cancelled = sorted.every(e => e.status !== 'active');
  }
  return dto;
}

/*
 * ------------------
 * 現在集合のDTO化
 * ------------------
 */
/**
 * ------------------
 * 現在集合のイベント群を、クライアント可視範囲でDTO一覧へ変換する。
 * ------------------
 */
export function compatDtos(
  events: AtlasEvent[],
  client: CompatClientView,
  policy: PublicPolicy,
  opts: CompatDtoOptions = {},
): Obj[] {
  const groups = new Map<string, AtlasEvent[]>();
  const singles: AtlasEvent[] = [];
  for (const event of events) {
    const group = aggregateGroupOf(event);
    if (group) {
      const list = groups.get(group) ?? [];
      list.push(event);
      groups.set(group, list);
    } else {
      singles.push(event);
    }
  }
  const out: Obj[] = [];
  for (const [group, members] of groups) {
    const dto = foldGroup(group, members, client, policy, opts);
    if (dto) out.push(dto);
  }
  const seenSingleton = new Set<string>();
  /*
   * ------------------
   * 単体種別は入力順でなく更新時刻の新しい順に選ぶ
   * ------------------
   */
  singles.sort((a, b) =>
    (b.updatedAt ?? b.lastSeenAt).localeCompare(a.updatedAt ?? a.lastSeenAt),
  );
  for (const event of singles) {
    /* ------------------
       EEWと津波は最新1件のみの種別: 中継や続報が何件保存されていても、
       最新の報告だけが現在値である。
       ------------------ */
    if (event.kind === 'eew' || event.kind === 'tsunami') {
      if (seenSingleton.has(event.kind)) continue;
      seenSingleton.add(event.kind);
    }
    const dto = compatEventDto(event, client, policy, opts);
    if (dto) {
      dto._rowid = (event as AtlasEvent & {rowid?: number}).rowid ?? 0;
      out.push(dto);
    }
  }
  out.sort(
    (a, b) =>
      String(b.updatedAt).localeCompare(String(a.updatedAt)) ||
      String(a.key).localeCompare(String(b.key)),
  );
  return out;
}

/*
 * ------------------
 * 内部カーソル用rowidの除去
 * ------------------
 */
/**
 * ------------------
 * 内部カーソル用のrowidをDTOから取り除く。外部へ漏らさないための最終処理。
 * ------------------
 */
export function stripRowid(dto: Obj): Obj {
  const {_rowid, ...rest} = dto;
  void _rowid;
  return rest;
}

/* ==============================
   マスターデータ
   ============================== */
/* ------------------
   データセット本文はATLAS_MASTER_DIR内の運用者提供ファイル
   （<name>.json）で、リポジトリには何も同梱しない。amedasと
   forecast-compareは代わりに実行時取得する（日次／30分更新、
   失敗時は最後の正常コピーを保持し古いと印付ける）。内部と印付けられた
   データセットは、マスター許可リストに明示されたクライアントにだけ
   配信され、それ以外には存在しないものとして扱う。
   ------------------ */
