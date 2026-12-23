/* 🚨 停電カード集約 */
/* 🗺️ 速報カード（参照デザインの停電カード）は事業者管内単位で
   市区町村一覧を出すため、カード生成時に同じ事業者
   （metadata.company）の停電イベントを集め、metadataへ
   outageMunicipalities / outageScope を上書きしてレンダラーへ
   渡す。集約に失敗しても単独カード生成は壊さない。
 */
import type {AtlasEvent} from '@atlas-earth-signal/earth-signal-core';

/**
 * 🚨 停電カードの市区町村1件。statusは継続／復旧、changeは
 * 戸数増減の区分（互換DTOの市区町村別差分と同判定）。
 */
export interface OutageCardMunicipality {
  name: string;
  prefecture: string;
  households: number;
  previousHouseholds: number | null;
  status: 'active' | 'resolved';
  change:
    'new' | 'increased' | 'decreased' | 'ongoing' | 'recovered' | 'unknown';
}

/**
 * 🚨 停電カードの管内集計（事業者名・合計戸数・報告時刻）。
 */
export interface OutageCardScope {
  companyName: string;
  totalHouseholds: number;
  reportedAt: string | null;
}

/* 🕐 復旧市区町村をカードへ残す期間。対象イベントの更新時刻から
   前後24時間以内の復旧だけを載せ、古い復旧行で一覧を汚さない。
 */
const RESOLVED_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_MUNICIPALITIES = 500;

/**
 * ✅ 範囲内の整数だけを通す。
 */
function intInRange(value: unknown, min: number, max: number): number | null {
  return typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= min &&
    value <= max
    ? value
    : null;
}

/**
 * ✅ 長さ上限内の空でない文字列だけを通す。
 */
function textInRange(value: unknown, maxLength: number): string | null {
  return typeof value === 'string' &&
    value.trim() !== '' &&
    value.length <= maxLength
    ? value
    : null;
}

/**
 * 🕐 イベントの代表時刻（更新時刻優先）をミリ秒で返す。
 */
function eventTimeMs(event: AtlasEvent): number | null {
  const raw = event.updatedAt ?? event.lastSeenAt ?? event.occurredAt;
  const ms = raw ? Date.parse(raw) : NaN;
  return Number.isNaN(ms) ? null : ms;
}

/**
 * 🚨 市区町村の差分区分。互換DTO（compat-dto.tsのoutageChangeOf）と
 * 同じ判定で、復旧／新たに／増加／減少／継続／不明を返す。
 */
function changeOf(event: AtlasEvent): OutageCardMunicipality['change'] {
  const meta = event.metadata ?? {};
  const households = intInRange(meta.households, 0, 100_000_000);
  const previousHouseholds = intInRange(
    meta.previousHouseholds,
    0,
    100_000_000,
  );
  const previousStatus = textInRange(meta.previousStatus, 50);
  if (event.status !== 'active') return 'recovered';
  if (previousStatus !== null && previousStatus !== 'active') return 'new';
  if (previousHouseholds === null) {
    return event.firstSeenAt === (event.updatedAt ?? event.lastSeenAt)
      ? 'new'
      : 'unknown';
  }
  if (households === null) return 'unknown';
  if (households > previousHouseholds) return 'increased';
  if (households < previousHouseholds) return 'decreased';
  return 'ongoing';
}

/**
 * 🚨 同じ事業者の停電イベント群からカード用集約を作る。
 * 対象に事業者識別子が無い、または集約対象が空ならnull。
 */
export function outageCardMetadata(
  target: AtlasEvent,
  events: AtlasEvent[],
): {
  outageMunicipalities: OutageCardMunicipality[];
  outageScope: OutageCardScope;
} | null {
  if (target.kind !== 'power-outage') return null;
  const company = textInRange(target.metadata?.company, 100);
  if (!company) return null;
  const referenceMs = eventTimeMs(target);
  const candidates = events.filter(event => {
    if (event.kind !== 'power-outage') return false;
    if (textInRange(event.metadata?.company, 100) !== company) return false;
    if (event.status === 'active') return true;
    if (event.status !== 'resolved') return false;
    // 🕐 直近に復旧した市区町村だけを残す。時刻不明の復旧行は載せない。
    const ms = eventTimeMs(event);
    return (
      ms !== null &&
      referenceMs !== null &&
      Math.abs(ms - referenceMs) <= RESOLVED_WINDOW_MS
    );
  });
  // 💡 対象自身が候補に無くても集約へ含める（呼び出し側の取得漏れ対策）。
  if (!candidates.some(event => event.id === target.id)) {
    candidates.push(target);
  }
  /* 💡 同一市区町村の重複行は最新の1件だけを数える。市区町村名が
     無い都道府県集約行は地域名で区別する。
   */
  const newestByMunicipality = new Map<string, AtlasEvent>();
  for (const event of [...candidates].sort(
    (a, b) => (eventTimeMs(b) ?? 0) - (eventTimeMs(a) ?? 0),
  )) {
    const meta = event.metadata ?? {};
    const prefecture =
      textInRange(meta.prefecture, 50) ?? textInRange(meta.prefName, 50) ?? '';
    const name =
      textInRange(meta.municipality, 100) ?? event.region ?? event.id;
    const key = `${prefecture}\u0000${name}`;
    if (!newestByMunicipality.has(key)) {
      newestByMunicipality.set(key, event);
    }
  }
  const municipalities: OutageCardMunicipality[] = [];
  let totalHouseholds = 0;
  let reportedAt: string | null = null;
  let reportedAtMs = -Infinity;
  for (const event of newestByMunicipality.values()) {
    const meta = event.metadata ?? {};
    const resolved = event.status !== 'active';
    const households = resolved
      ? 0
      : (intInRange(meta.households, 0, 100_000_000) ?? 0);
    const previousHouseholds =
      intInRange(meta.previousHouseholds, 0, 100_000_000) ??
      (resolved ? intInRange(meta.households, 0, 100_000_000) : null);
    totalHouseholds += households;
    municipalities.push({
      name: textInRange(meta.municipality, 100) ?? event.region ?? '',
      prefecture:
        textInRange(meta.prefecture, 50) ??
        textInRange(meta.prefName, 50) ??
        '',
      households,
      previousHouseholds,
      status: resolved ? 'resolved' : 'active',
      change: changeOf(event),
    });
    const reported = textInRange(meta.reportedAt, 100);
    const reportedMs = reported ? Date.parse(reported) : NaN;
    if (!Number.isNaN(reportedMs) && reportedMs > reportedAtMs) {
      reportedAtMs = reportedMs;
      reportedAt = new Date(reportedMs).toISOString();
    }
  }
  if (!municipalities.length) return null;
  // 📋 継続中を戸数の多い順、復旧を前回戸数の多い順に後ろへ並べる。
  municipalities.sort(
    (a, b) =>
      Number(a.status === 'resolved') - Number(b.status === 'resolved') ||
      (b.status === 'resolved'
        ? (b.previousHouseholds ?? 0) - (a.previousHouseholds ?? 0)
        : b.households - a.households) ||
      a.prefecture.localeCompare(b.prefecture, 'ja') ||
      a.name.localeCompare(b.name, 'ja'),
  );
  return {
    outageMunicipalities: municipalities.slice(0, MAX_MUNICIPALITIES),
    outageScope: {
      companyName: textInRange(target.metadata?.companyName, 100) ?? company,
      totalHouseholds,
      reportedAt:
        reportedAt ??
        (referenceMs !== null ? new Date(referenceMs).toISOString() : null),
    },
  };
}

/**
 * 🚨 停電イベントへカード用集約metadataを上書きした複製を返す。
 * 集約できない・取得に失敗した場合は元のイベントをそのまま返す。
 */
export function withOutageCardMetadata(
  event: AtlasEvent,
  loadEvents: () => AtlasEvent[],
): AtlasEvent {
  if (event.kind !== 'power-outage') return event;
  try {
    const aggregated = outageCardMetadata(event, loadEvents());
    if (!aggregated) return event;
    return {
      ...event,
      metadata: {
        ...(event.metadata ?? {}),
        outageMunicipalities: aggregated.outageMunicipalities,
        outageScope: aggregated.outageScope,
      },
    };
  } catch {
    // 🚨 集約は補助表示。失敗しても単独カード生成を止めない。
    return event;
  }
}
