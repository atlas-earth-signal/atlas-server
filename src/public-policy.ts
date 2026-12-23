import {
  magnitudeTypeOf,
  reviewStatusOf,
  type AtlasConfig,
  type AtlasEvent,
} from '@atlas-earth-signal/earth-signal-core';
import {SOURCES, sourceMeta} from '@atlas-earth-signal/earth-signal-ingest';
import {
  intensityPointsOf,
  maxIntensityOf,
  tsunamiStatusOf,
  INTENSITY_LABELS,
} from '@atlas-earth-signal/earth-signal-delivery';

/**
 * 🔐 面ごとの公開ポリシー: 無認証の公開面（公開DTO、SSE、速報画像、
 * コンソールの匿名表示、botコマンド返信）が、どのソースとどのEEW詳細を
 * 表示してよいか。
 *
 * ソースごとの解決順序:
 *   1. ATLAS_INTERNAL_SOURCES  -> 内部
 *   2. ATLAS_PUBLIC_SOURCES    -> 公開
 *   3. カタログ既定       -> opt-inソース（再配布条件が制限付き）と
 *      dummyはinternal_only、それ以外は公開。したがってopt-inソースの
 *      有効化だけでは公開されず、公開は別途明示的な判断である
 *      （提供元ごとの条件確認が前提）。
 * 未知のソースidは内部扱い（判定材料にも公開にも決してしない）。
 *
 * EEW（kind=eew）は、表示／通知利用が許可される中継でもEEWデータ再配布が
 * 制限される場合があるため、ATLAS_PUBLIC_EEWでも追加でゲートされる
 * （提供元ごとの条件確認が前提）:
 *   off     = EEWを公開面から完全に隠す
 *   summary = 表示フィールドのみ（地域から合成したタイトル、
 *             severity/status/時刻/帰属表示。本文、マグニチュード、
 *             深さ、座標はなし）— 既定
 *   full    = 保存形式のまま。有効な全EEW中継について必要な再配布許可を
 *             持つ運用者のみ
 * 認証済み（viewer以上）呼び出し元は常に全てを見る。
 */
export interface PublicPolicy {
  eewMode: AtlasConfig['publicEew'];
  isPublicSource(sourceId: string): boolean;
  /**
   * 💡 公開面から隠れる全カタログid。
   */
  internalSourceIds(): string[];
  /**
   * 🌋 公開面が表示してよい形のイベント。表示してはならない場合（内部ソース、
   * またはmode=offのEEW）はnull。
   */
  maskEvent(event: AtlasEvent): AtlasEvent | null;
}

/* 🌋 EEW summaryマスク。表示に必要なものを残し、データペイロード
   （本文・マグニチュード・深さ・座標・内部id）を落とす。
   公開面と互換クライアント面（eewMode=summary）で共用する。
 */
/**
 * 🌋 EEWをsummary表示用にマスクする。
 */
export function maskEewSummary(event: AtlasEvent): AtlasEvent {
  return {
    ...event,
    title: `緊急地震速報${event.region ? ` ${event.region}` : ''}`,
    body: null,
    magnitude: null,
    depthKm: null,
    latitude: null,
    longitude: null,
    externalId: null,
    /*
     * 🌦️ 取消・警報／予報・最終報の区分だけは安全な列挙値として
     * 残す。取消後も全画面表示が続く事故を防ぐため。
     */
    metadata: {
      // 💡 取消・最終報・警報の真偽だけは残す。速報カード描画が
      // isCancel を読むため、落とすと取消報が「発表中」に見える。
      isCancel: event.metadata?.isCancel === true,
      isFinal: event.metadata?.isFinal === true,
      isWarn: event.metadata?.isWarn === true,
      eewState:
        event.metadata?.isCancel === true
          ? 'cancelled'
          : event.metadata?.isFinal === true
            ? 'final'
            : event.metadata?.isWarn === true
              ? 'warning'
              : 'forecast',
    },
    /* 🖼️ 経路横断の内部情報も落とす。maskEventの利用先はDTO以外
           （bot返信・画像描画）にもあり、内部ソースidや事象idを
           残すとそちらから漏れる。
     */
    fingerprint: '',
    incidentId: null,
    incidentPrimary: false,
    incidentRepresentative: false,
    sources: [],
  };
}

/**
 * 🔐 設定から公開面ポリシーを決める。どの情報源を無認証で見せるかの単一の判定元。
 */
export function resolvePublicPolicy(
  config: Pick<AtlasConfig, 'publicSources' | 'internalSources' | 'publicEew'>,
): PublicPolicy {
  const publicOverride = new Set(config.publicSources);
  const internalOverride = new Set(config.internalSources);
  const isPublicSource = (sourceId: string): boolean => {
    if (internalOverride.has(sourceId)) return false;
    if (publicOverride.has(sourceId)) return sourceMeta(sourceId) !== null;
    return sourceMeta(sourceId)?.publicVisibility === 'public';
  };
  return {
    eewMode: config.publicEew,
    isPublicSource,
    internalSourceIds: () =>
      SOURCES.filter(s => !isPublicSource(s.id)).map(s => s.id),
    maskEvent(event) {
      if (!isPublicSource(event.sourceId)) return null;
      if (event.kind !== 'eew' || config.publicEew === 'full') return event;
      if (config.publicEew === 'off') return null;
      return maskEewSummary(event);
    },
  };
}

/* ✅ 表示用メタデータの検証。公開DTOへ出す値は、保存形式をそのまま
   信頼せず、型・範囲・件数をここで絞る。EEW summaryでは
   maskEewSummaryがmetadata自体を落とすため、以下の抽出は
   自動的に空・nullになる。
 */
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
 * 🌋 EEW警報対象地域（都道府県名）の検証済み一覧。
 */
function warnAreasOf(metadata: Record<string, unknown> | undefined): string[] {
  if (!Array.isArray(metadata?.warnAreas)) return [];
  const out: string[] = [];
  for (const raw of metadata.warnAreas.slice(0, 200)) {
    const area = textInRange(raw, 50);
    if (area && !out.includes(area)) out.push(area);
    if (out.length >= 47) break;
  }
  return out;
}

/**
 * 🌋 EEW細分区域ごとの予想震度1件（公開DTO用）。
 */
export interface PublicAreaScale {
  pref: string;
  name: string;
  scale: number;
  scaleTo: number | null;
  lgFrom: number | null;
  lgTo: number | null;
}

const AREA_SCALE_CODES = [10, 20, 30, 40, 45, 50, 55, 60, 70];

/**
 * 🌋 EEW細分区域ごとの予想震度の検証済み一覧。
 */
function areaScalesOf(
  metadata: Record<string, unknown> | undefined,
): PublicAreaScale[] {
  if (!Array.isArray(metadata?.areaScales)) return [];
  const out: PublicAreaScale[] = [];
  for (const raw of metadata.areaScales.slice(0, 500)) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const rec = raw as Record<string, unknown>;
    const pref = textInRange(rec.pref, 50) ?? '';
    const name = textInRange(rec.name, 100) ?? '';
    const scale = intInRange(rec.scale, 10, 70);
    if ((!pref && !name) || scale === null) continue;
    if (!AREA_SCALE_CODES.includes(scale)) continue;
    out.push({
      pref,
      name,
      scale,
      scaleTo: rec.scaleTo === 99 ? 99 : intInRange(rec.scaleTo, 10, 70),
      lgFrom: intInRange(rec.lgFrom, 1, 4),
      lgTo: intInRange(rec.lgTo, 1, 4),
    });
  }
  return out;
}

/**
 * 🌋 長周期地震動階級（1〜4）。明示値が無ければ予想区域の最大値。
 */
function longPeriodClassOf(
  metadata: Record<string, unknown> | undefined,
  areaScales: PublicAreaScale[],
): number | null {
  const explicit = intInRange(metadata?.longPeriodClass, 1, 4);
  if (explicit !== null) return explicit;
  let best: number | null = null;
  for (const area of areaScales) {
    const value = area.lgTo ?? area.lgFrom;
    if (value !== null && (best === null || value > best)) best = value;
  }
  return best;
}

/**
 * ✅ 範囲内の有限数だけを通す（小数可）。
 */
function numInRange(value: unknown, min: number, max: number): number | null {
  return typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= min &&
    value <= max
    ? value
    : null;
}

/**
 * ✅ 許可列挙値の文字列だけを通す。
 */
function enumText(value: unknown, allowed: readonly string[]): string | null {
  return typeof value === 'string' && allowed.includes(value) ? value : null;
}

/**
 * ✅ ISO時刻として読める文字列だけを正規化して通す。
 */
function isoText(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 64) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

/**
 * ✅ ISO時刻として読める文字列だけを通す（表記は元のまま保持する）。
 */
function isoTextPreserving(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 64) return null;
  return Number.isNaN(Date.parse(value)) ? null : value;
}

/**
 * ✅ 文字列配列を検証・重複除去・上限付きで通す。
 */
function textList(
  value: unknown,
  maxItems: number,
  maxLength: number,
): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const raw of value.slice(0, maxItems * 4)) {
    const text = textInRange(raw, maxLength);
    if (text && !out.includes(text)) out.push(text);
    if (out.length >= maxItems) break;
  }
  return out;
}

/**
 * ✅ metadataが素のオブジェクトならそのまま、でなければ空。
 */
function metaRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/**
 * 🌊 津波予報区1件（公開DTO用）。
 */
export interface PublicTsunamiArea {
  name: string;
  grade: string | null;
  maxHeightValue: number | null;
  maxHeightLabel: string | null;
  arrivalTime: string | null;
  arrivalLabel: string | null;
}

/**
 * 🌊 津波予報区一覧（metadata.areas）の検証済み形。
 */
function tsunamiAreasOf(
  metadata: Record<string, unknown> | undefined,
): PublicTsunamiArea[] {
  if (!Array.isArray(metadata?.areas)) return [];
  const out: PublicTsunamiArea[] = [];
  for (const raw of metadata.areas.slice(0, 200)) {
    const rec = metaRecord(raw);
    const name = textInRange(rec.name, 100);
    if (!name) continue;
    out.push({
      name,
      grade: textInRange(rec.grade, 50),
      maxHeightValue: numInRange(rec.maxHeightValue, 0, 100),
      maxHeightLabel: textInRange(rec.maxHeightLabel, 50),
      arrivalTime: isoText(rec.arrivalTime),
      arrivalLabel: textInRange(rec.arrivalLabel, 100),
    });
    if (out.length >= 100) break;
  }
  return out;
}

/**
 * 🚨 避難対象地区1件（公開DTO用）。
 */
export interface PublicEvacDistrict {
  name: string;
  category: string | null;
  level: number | null;
}

/**
 * 🚨 避難対象地区一覧（metadata.districts）の検証済み形。
 */
function evacDistrictsOf(
  metadata: Record<string, unknown> | undefined,
): PublicEvacDistrict[] {
  if (!Array.isArray(metadata?.districts)) return [];
  const out: PublicEvacDistrict[] = [];
  for (const raw of metadata.districts.slice(0, 500)) {
    const rec = metaRecord(raw);
    const name = textInRange(rec.name, 100);
    if (!name) continue;
    out.push({
      name,
      category: textInRange(rec.category, 50),
      level: intInRange(rec.level, 1, 5),
    });
    if (out.length >= 100) break;
  }
  return out;
}

/**
 * 🌋 カタログ既定＋EEW summaryのポリシー（env上書きなし）。
 */
export const DEFAULT_PUBLIC_POLICY: PublicPolicy = resolvePublicPolicy({
  publicSources: [],
  internalSources: [],
  publicEew: 'summary',
});

/**
 * 🔐 公開DTO: 内部id、エンドポイント、エラー、認証情報状態を含まない。
 * このDTO自体がpolicy.maskEventを強制するため、呼び出し元が
 * マスクを忘れても内部ソース／EEW-offはnullになり、
 * EEW summaryはマスク済みの形で出る。
 */
export function publicEventDto(
  input: AtlasEvent,
  policy: PublicPolicy = DEFAULT_PUBLIC_POLICY,
) {
  const e = policy.maskEvent(input);
  if (!e) return null;
  const meta = sourceMeta(e.sourceId);
  const areaScales = e.kind === 'eew' ? areaScalesOf(e.metadata) : [];
  const isOutage = e.kind === 'power-outage';
  const tsunamiAreas = e.kind === 'tsunami' ? tsunamiAreasOf(e.metadata) : [];
  return {
    id: e.id,
    kind: e.kind,
    title: e.title,
    body: e.body,
    region: e.region,
    severity: e.severity,
    status: e.status,
    magnitude: e.magnitude,
    // 🌋 値の確定度は表示メタデータで公開面でも安全。EEW summaryマスキングが
    // 先にメタデータを消すため、そこではnullになる。生ソースステータスは
    // 管理者専用のまま。
    magnitudeType: magnitudeTypeOf(e.metadata),
    reviewStatus: reviewStatusOf(e.metadata),
    sourceUpdatedAt: isoTextPreserving(e.metadata?.sourceUpdatedAt),
    // 🌋 観測点別震度・津波区分・最大震度は表示用に公開する。
    // EEW summaryマスキングが先にメタデータを消すため、そこでは
    // 空/nullになる（EEWデータ再配布制限を維持）。
    maxIntensity: (() => {
      const intensity = maxIntensityOf(e);
      return intensity ? INTENSITY_LABELS[intensity] : null;
    })(),
    tsunamiStatus: tsunamiStatusOf(e),
    intensityPoints: intensityPointsOf(e),
    depthKm: e.depthKm,
    latitude: e.latitude,
    longitude: e.longitude,
    occurredAt: e.occurredAt,
    firstSeenAt: e.firstSeenAt,
    updatedAt: e.updatedAt ?? null,
    eewState:
      e.kind === 'eew' && typeof e.metadata?.eewState === 'string'
        ? e.metadata.eewState
        : e.kind === 'eew'
          ? e.metadata?.isCancel === true
            ? 'cancelled'
            : e.metadata?.isFinal === true
              ? 'final'
              : e.metadata?.isWarn === true
                ? 'warning'
                : 'forecast'
          : null,
    // 🌋 EEW表示用（報数・警報対象・区域別予想震度）。summaryでは
    // metadataが落ちているためnull／空になる。認証済みDTOは
    // adminEventDtoが全公開ポリシーでこのDTOを作るため同じ値が出る。
    eewSerial: e.kind === 'eew' ? intInRange(e.metadata?.serial, 0, 999) : null,
    warnAreas: e.kind === 'eew' ? warnAreasOf(e.metadata) : [],
    areaScales,
    // 🚨 停電表示用（戸数・前回戸数・事業者・市区町村）。
    households: isOutage
      ? (intInRange(e.metadata?.households, 0, 100_000_000) ??
        intInRange(e.metadata?.outageHouseholds, 0, 100_000_000) ??
        intInRange(e.metadata?.affectedHouseholds, 0, 100_000_000))
      : null,
    previousHouseholds: isOutage
      ? intInRange(e.metadata?.previousHouseholds, 0, 100_000_000)
      : null,
    companyName: isOutage ? textInRange(e.metadata?.companyName, 100) : null,
    municipality: isOutage ? textInRange(e.metadata?.municipality, 100) : null,
    // 🌋 長周期地震動階級と噴火警戒レベル（アイコン表示用）。
    longPeriodClass: longPeriodClassOf(e.metadata, areaScales),
    volcanoLevel:
      e.kind === 'volcano'
        ? (intInRange(e.metadata?.volcanoLevel, 1, 5) ??
          intInRange(e.metadata?.level, 1, 5))
        : null,
    // 🖥️ 他報種の主指標（34種別棚卸し分）。種別ごとにmetadataキーを
    // 限定し、無関係な種別へ紛れ込んだ値は出さない。値が無い種別・
    // 取得できていない指標はnull／空配列のまま常時存在する。
    alertLevel: [
      'evacuation',
      'hazard-risk',
      'flood',
      'sediment',
      'lightning',
      'heat',
    ].includes(e.kind)
      ? (intInRange(e.metadata?.level, 1, 5) ??
        intInRange(e.metadata?.maxLevel, 1, 5))
      : null,
    alertLevelName:
      e.kind === 'hazard-risk'
        ? textInRange(e.metadata?.maxLevelName, 50)
        : null,
    hazardElements:
      e.kind === 'hazard-risk'
        ? {
            land: intInRange(metaRecord(e.metadata?.elements).land, 1, 5),
            inund: intInRange(metaRecord(e.metadata?.elements).inund, 1, 5),
            floodMesh: intInRange(
              metaRecord(e.metadata?.elements).flood_mesh,
              1,
              5,
            ),
          }
        : null,
    phenomena: [
      'sediment',
      'lightning',
      'traffic-anomaly',
      'warning',
      'marine-warning',
      'marine-forecast',
      'forecast',
      'outlook',
      'weather-info',
      'quake-advisory',
      'typhoon',
      'volcano',
      'flood',
      'sediment',
      'tornado',
      'record-rain',
      'linear-rain',
      'heat',
      'tide-info',
    ].includes(e.kind)
      ? textList(e.metadata?.phenomena, 8, 100)
      : [],
    detailAreas: [
      'sediment',
      'lightning',
      'traffic-anomaly',
      'warning',
      'marine-warning',
      'marine-forecast',
      'forecast',
      'outlook',
      'weather-info',
      'quake-advisory',
      'typhoon',
      'volcano',
      'flood',
      'sediment',
      'tornado',
      'record-rain',
      'linear-rain',
      'heat',
      'tide-info',
    ].includes(e.kind)
      ? textList(e.metadata?.detailAreas, 100, 100)
      : [],
    // 💡 コンソールは警報系・天気系の右パネルで天気・気温を読むため、
    // その種別範囲で出す（値は検証済みのものだけ）。
    weather: [
      'warning',
      'marine-warning',
      'marine-forecast',
      'forecast',
      'outlook',
      'weather-info',
      'quake-advisory',
    ].includes(e.kind)
      ? textList(e.metadata?.weather, 4, 100)
      : [],
    tempMin: [
      'warning',
      'marine-warning',
      'marine-forecast',
      'forecast',
      'outlook',
      'weather-info',
      'quake-advisory',
    ].includes(e.kind)
      ? numInRange(e.metadata?.tempMin, -60, 60)
      : null,
    tempMax: [
      'warning',
      'marine-warning',
      'marine-forecast',
      'forecast',
      'outlook',
      'weather-info',
      'quake-advisory',
      'heat',
    ].includes(e.kind)
      ? numInRange(e.metadata?.tempMax, -60, 60)
      : null,
    // 🌊 津波: 高さは予報区の最大値、到達は解除区を除く最速値。
    tsunamiGrade:
      e.kind === 'tsunami' ? textInRange(e.metadata?.grade, 50) : null,
    tsunamiHeightM: (() => {
      if (e.kind !== 'tsunami') return null;
      const direct =
        numInRange(e.metadata?.tsunamiHeightM, 0, 100) ??
        numInRange(e.metadata?.expectedHeightM, 0, 100) ??
        numInRange(e.metadata?.heightM, 0, 100);
      if (direct !== null) return direct;
      const heights = tsunamiAreas
        .filter(a => a.grade !== 'Cancelled')
        .map(a => a.maxHeightValue)
        .filter((v): v is number => v !== null);
      return heights.length ? Math.max(...heights) : null;
    })(),
    tsunamiHeightLabel: (() => {
      if (e.kind !== 'tsunami') return null;
      const best = tsunamiAreas
        .filter(a => a.grade !== 'Cancelled' && a.maxHeightValue !== null)
        .sort((a, b) => b.maxHeightValue! - a.maxHeightValue!)[0];
      return best?.maxHeightLabel ?? null;
    })(),
    tsunamiArrivalAt: (() => {
      if (e.kind !== 'tsunami') return null;
      const times = tsunamiAreas
        .filter(a => a.grade !== 'Cancelled' && a.arrivalTime !== null)
        .map(a => a.arrivalTime!)
        .sort();
      return times[0] ?? isoText(e.metadata?.arrivalTime);
    })(),
    tsunamiArrivalLabel: (() => {
      if (e.kind !== 'tsunami') return null;
      const first = tsunamiAreas
        .filter(a => a.grade !== 'Cancelled' && a.arrivalTime !== null)
        .sort((a, b) => a.arrivalTime!.localeCompare(b.arrivalTime!))[0];
      return first?.arrivalLabel ?? textInRange(e.metadata?.arrivalLabel, 100);
    })(),
    tsunamiAreas: e.kind === 'tsunami' ? tsunamiAreas : [],
    // 🌀 台風諸元（中心気圧・最大風速・最大瞬間風速・名前・号数）。
    // 経路によっては取れず、その場合はnullのまま。
    typhoonName:
      e.kind === 'typhoon' ? textInRange(e.metadata?.typhoonName, 100) : null,
    typhoonNumber:
      e.kind === 'typhoon'
        ? intInRange(e.metadata?.typhoonNumber, 1, 99)
        : null,
    centralPressureHpa:
      e.kind === 'typhoon'
        ? (numInRange(e.metadata?.centralPressureHpa, 800, 1100) ??
          numInRange(e.metadata?.pressureHpa, 800, 1100) ??
          numInRange(e.metadata?.centralPressure, 800, 1100))
        : null,
    maxWindSpeedMs:
      e.kind === 'typhoon'
        ? (numInRange(e.metadata?.maxWindSpeedMs, 0, 120) ??
          numInRange(e.metadata?.maxWindMs, 0, 120) ??
          numInRange(e.metadata?.windSpeedMs, 0, 120))
        : null,
    maxGustSpeedMs:
      e.kind === 'typhoon'
        ? (numInRange(e.metadata?.maxGustSpeedMs, 0, 150) ??
          numInRange(e.metadata?.gustSpeedMs, 0, 150))
        : null,
    // 🌊 河川・洪水: コンソールは flood でも河川指標を読むため両種別で出す。
    // 氾濫危険水位は観測所マスタ補完分が入った場合のみ値が付く。
    riverLevelM:
      e.kind === 'river' || e.kind === 'flood'
        ? numInRange(e.metadata?.levelM, -100, 1000)
        : null,
    riverState:
      e.kind === 'river' || e.kind === 'flood'
        ? textInRange(e.metadata?.state, 40)
        : null,
    riverRain10mMm:
      e.kind === 'river' || e.kind === 'flood'
        ? numInRange(e.metadata?.rain10m, 0, 1000)
        : null,
    floodDangerLevelM:
      e.kind === 'river' || e.kind === 'flood'
        ? (numInRange(e.metadata?.floodDangerLevelM, -100, 1000) ??
          numInRange(e.metadata?.dangerLevelM, -100, 1000))
        : null,
    stationName: [
      'river',
      'flood',
      'dam',
      'tide',
      'tide-info',
      'wave',
      'air-quality',
    ].includes(e.kind)
      ? (textInRange(e.metadata?.stationName, 100) ??
        textInRange(e.metadata?.station, 100) ??
        textInRange(e.metadata?.name, 100))
      : null,
    riverName:
      e.kind === 'river' || e.kind === 'flood' || e.kind === 'dam'
        ? textInRange(e.metadata?.riverName, 100)
        : null,
    damStorageRatePercent:
      e.kind === 'dam' ? numInRange(e.metadata?.storageRate, 0, 200) : null,
    damStorageLevelM:
      e.kind === 'dam'
        ? numInRange(e.metadata?.storageLevel, -1000, 10000)
        : null,
    damInflowM3s:
      e.kind === 'dam' ? numInRange(e.metadata?.inflow, 0, 100000) : null,
    damOutflowM3s:
      e.kind === 'dam' ? numInRange(e.metadata?.outflow, 0, 100000) : null,
    damDischarging:
      e.kind === 'dam' && typeof e.metadata?.discharging === 'boolean'
        ? e.metadata.discharging
        : null,
    // 🌡️ 熱中症（WBGT）と避難情報。
    wbgtMax:
      e.kind === 'heat'
        ? (numInRange(e.metadata?.maxWbgt, -10, 60) ??
          numInRange(e.metadata?.wbgt, -10, 60))
        : null,
    evacuationLevel:
      e.kind === 'evacuation' ? intInRange(e.metadata?.level, 1, 5) : null,
    targetHouseholds:
      e.kind === 'evacuation'
        ? intInRange(e.metadata?.totalHouseholds, 0, 100_000_000)
        : null,
    targetPeople:
      e.kind === 'evacuation'
        ? intInRange(e.metadata?.totalPeople, 0, 200_000_000)
        : null,
    evacCity:
      e.kind === 'evacuation' ? textInRange(e.metadata?.city, 100) : null,
    evacDistricts: e.kind === 'evacuation' ? evacDistrictsOf(e.metadata) : [],
    // 🌊 潮位・波浪・大気質。
    tideLevelCm:
      e.kind === 'tide' || e.kind === 'tide-info'
        ? numInRange(e.metadata?.levelCm, -2000, 2000)
        : null,
    tideDepartureCm:
      e.kind === 'tide' || e.kind === 'tide-info'
        ? numInRange(e.metadata?.departureCm, -2000, 2000)
        : null,
    tideMaxLevelCm:
      e.kind === 'tide' || e.kind === 'tide-info'
        ? numInRange(e.metadata?.maxLevelCm, -2000, 2000)
        : null,
    waveHeightM:
      e.kind === 'wave' ? numInRange(e.metadata?.waveHeightM, 0, 50) : null,
    wavePeriodS:
      e.kind === 'wave' ? numInRange(e.metadata?.wavePeriodS, 0, 60) : null,
    waveDirectionJa:
      e.kind === 'wave' ? textInRange(e.metadata?.waveDirectionJa, 20) : null,
    pm25:
      e.kind === 'air-quality' ? numInRange(e.metadata?.pm25, 0, 2000) : null,
    // 📡 通信障害・道路規制。
    carrierName:
      e.kind === 'telecom-outage'
        ? textInRange(e.metadata?.carrierName, 100)
        : null,
    telecomStatus:
      e.kind === 'telecom-outage'
        ? enumText(e.metadata?.status, ['down', 'degraded'])
        : null,
    telecomStatusLabel:
      e.kind === 'telecom-outage'
        ? textInRange(e.metadata?.statusLabel, 100)
        : null,
    // 🚗 道路規制の構造化諸元。traffic-anomalyは生成経路が無いが、
    // 同形metadataが来た場合に備え同じ受け口を通す。速度・渋滞長は
    // 元データに実在しないため項目自体を作らない。
    roadName:
      e.kind === 'road-closure' || e.kind === 'traffic-anomaly'
        ? textInRange(e.metadata?.roadName, 100)
        : null,
    roadSection:
      e.kind === 'road-closure' || e.kind === 'traffic-anomaly'
        ? (textInRange(e.metadata?.roadSection, 100) ??
          textInRange(e.metadata?.section, 100))
        : null,
    roadSectionStart:
      e.kind === 'road-closure' || e.kind === 'traffic-anomaly'
        ? textInRange(e.metadata?.roadSectionStart, 100)
        : null,
    roadSectionEnd:
      e.kind === 'road-closure' || e.kind === 'traffic-anomaly'
        ? textInRange(e.metadata?.roadSectionEnd, 100)
        : null,
    roadCause:
      e.kind === 'road-closure' || e.kind === 'traffic-anomaly'
        ? (textInRange(e.metadata?.roadCause, 100) ??
          textInRange(e.metadata?.cause, 100))
        : null,
    roadDirection:
      e.kind === 'road-closure' || e.kind === 'traffic-anomaly'
        ? textInRange(e.metadata?.roadDirection, 20)
        : null,
    roadRestrictionType:
      e.kind === 'road-closure' || e.kind === 'traffic-anomaly'
        ? textInRange(e.metadata?.roadRestrictionType, 50)
        : null,
    roadCategory:
      e.kind === 'road-closure' || e.kind === 'traffic-anomaly'
        ? textInRange(e.metadata?.roadCategory, 20)
        : null,
    // 💡 規制延長のkm。渋滞長ではない。
    roadSectionLengthKm:
      e.kind === 'road-closure' || e.kind === 'traffic-anomaly'
        ? numInRange(e.metadata?.roadSectionLengthKm, 0, 2000)
        : null,
    restrictionStartedAt:
      e.kind === 'road-closure' || e.kind === 'traffic-anomaly'
        ? isoText(e.metadata?.restrictionStartedAt)
        : null,
    restrictionScheduledEndAt:
      e.kind === 'road-closure' || e.kind === 'traffic-anomaly'
        ? isoText(e.metadata?.restrictionScheduledEndAt)
        : null,
    roadPrefecture:
      e.kind === 'road-closure' || e.kind === 'traffic-anomaly'
        ? textInRange(e.metadata?.prefecture, 20)
        : null,
    // 🚨 消防庁報告・海外警報・火山補足・停電補足・地震補足。
    reportNumber:
      e.kind === 'fdma-report'
        ? (intInRange(e.metadata?.reportNumber, 0, 9999) ??
          intInRange(e.metadata?.edition, 0, 9999))
        : null,
    damageTotals:
      e.kind === 'fdma-report'
        ? {
            deaths: intInRange(
              metaRecord(metaRecord(e.metadata?.damage).total).deaths,
              0,
              10_000_000,
            ),
            missing: intInRange(
              metaRecord(metaRecord(e.metadata?.damage).total).missing,
              0,
              10_000_000,
            ),
            injuredTotal: intInRange(
              metaRecord(metaRecord(e.metadata?.damage).total).injuredTotal,
              0,
              10_000_000,
            ),
            housesTotal: intInRange(
              metaRecord(metaRecord(e.metadata?.damage).total).housesTotal,
              0,
              10_000_000,
            ),
          }
        : null,
    globalAlertLevel:
      e.kind === 'global-alert'
        ? enumText(e.metadata?.alertLevel, ['Green', 'Orange', 'Red'])
        : null,
    globalEventType:
      e.kind === 'global-alert' ? textInRange(e.metadata?.eventType, 20) : null,
    volcanoLevelLabel:
      e.kind === 'volcano'
        ? textInRange(e.metadata?.volcanoLevelLabel, 100)
        : null,
    outageLessThan: isOutage ? e.metadata?.lessThan === true : false,
    restorationEstimate: isOutage
      ? textInRange(e.metadata?.restorationEstimate, 100)
      : null,
    mmi:
      e.kind === 'quake' ||
      e.kind === 'eew' ||
      e.kind === 'userquake' ||
      e.kind === 'global-alert'
        ? numInRange(e.metadata?.mmi, 0, 12)
        : null,
    tsunamiComment:
      e.kind === 'quake' || e.kind === 'eew' || e.kind === 'userquake'
        ? textInRange(e.metadata?.tsunamiComment, 200)
        : null,
    source:
      meta && policy.isPublicSource(e.sourceId)
        ? {
            displayName: meta.displayName,
            attribution: meta.attribution,
            coverageNote: meta.coverageNote,
          }
        : null,
    // 💡 経路横断事象のメンバー、公開経路のみ、経路で重複排除。内部メンバーは
    // ここでは、報告がなかったのと全く同じく見えない。内部idは漏れない。
    // （漏洩なし）
    sources: [
      ...new Map(
        (e.sources ?? [])
          .filter(src => policy.isPublicSource(src.sourceId))
          .map(src => [src.sourceId, src]),
      ).values(),
    ].map(src => {
      const m = sourceMeta(src.sourceId);
      return {
        displayName: m?.displayName ?? '情報源不明',
        attribution: m?.attribution ?? null,
      };
    }),
  };
}
