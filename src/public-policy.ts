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
 * -----------------------------------------------------------------
 * 面ごとの公開ポリシー: 無認証の公開面（公開DTO、SSE、速報画像、
 * コンソールの匿名表示、botコマンド返信）が、どのソースとどのEEW詳細を
 * 表示してよいか。
 *
 * ソースごとの解決順序:
 *   1. ATLAS_INTERNAL_SOURCES  -> 内部
 *   2. ATLAS_PUBLIC_SOURCES    -> 公開
 *   3. カタログ既定       -> opt-inソース（再配布条件が制限付き）と
 *      dummyはinternal_only、それ以外は公開。したがってopt-inソースの
 *      有効化だけでは公開されず、公開は別途明示的な判断である
 *      （docs/data-sources.md参照）。
 * 未知のソースidは内部扱い（判定材料にも公開にも決してしない）。
 *
 * EEW（kind=eew）は、表示／通知利用が許可される中継でもEEWデータ再配布が
 * 制限される場合があるため、ATLAS_PUBLIC_EEWでも追加でゲートされる
 * （docs/data-sources.md）:
 *   off     = EEWを公開面から完全に隠す
 *   summary = 表示フィールドのみ（地域から合成したタイトル、
 *             severity/status/時刻/帰属表示。本文、マグニチュード、
 *             深さ、座標はなし）— 既定
 *   full    = 保存形式のまま。有効な全EEW中継について必要な再配布許可を
 *             持つ運用者のみ
 * 認証済み（viewer以上）呼び出し元は常に全てを見る。
 * -----------------------------------------------------------------
 */
export interface PublicPolicy {
  eewMode: AtlasConfig['publicEew'];
  isPublicSource(sourceId: string): boolean;
  /**
   * ------------------
   * 公開面から隠れる全カタログid。
   * ------------------
   */
  internalSourceIds(): string[];
  /**
   * -------------------------------------------------------------
   * 公開面が表示してよい形のイベント。表示してはならない場合（内部ソース、
   * またはmode=offのEEW）はnull。
   * -------------------------------------------------------------
   */
  maskEvent(event: AtlasEvent): AtlasEvent | null;
}

/* ------------------
   EEW summaryマスク。表示に必要なものを残し、データペイロード
   （本文・マグニチュード・深さ・座標・内部id）を落とす。
   公開面と互換クライアント面（eewMode=summary）で共用する。
   ------------------ */
/**
 * ------------------
 * EEWをsummary表示用にマスクする。
 * ------------------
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
     * ------------------
     * 取消・警報／予報・最終報の区分だけは安全な列挙値として
     * 残す。取消後も全画面表示が続く事故を防ぐため。
     * ------------------
     */
    metadata: {
      eewState:
        event.metadata?.isCancel === true
          ? 'cancelled'
          : event.metadata?.isFinal === true
            ? 'final'
            : event.metadata?.isWarn === true
              ? 'warning'
              : 'forecast',
    },
    /* ------------------
           経路横断の内部情報も落とす。maskEventの利用先はDTO以外
           （bot返信・画像描画）にもあり、内部ソースidや事象idを
           残すとそちらから漏れる。
           ------------------ */
    fingerprint: '',
    incidentId: null,
    incidentPrimary: false,
    incidentRepresentative: false,
    sources: [],
  };
}

/**
 * ------------------
 * 設定から公開面ポリシーを決める。どの情報源を無認証で見せるかの単一の判定元。
 * ------------------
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

/**
 * ------------------
 * カタログ既定＋EEW summaryのポリシー（env上書きなし）。
 * ------------------
 */
export const DEFAULT_PUBLIC_POLICY: PublicPolicy = resolvePublicPolicy({
  publicSources: [],
  internalSources: [],
  publicEew: 'summary',
});

/**
 * ----------------------------------------------------------------
 * 公開DTO: 内部id、エンドポイント、エラー、認証情報状態を含まない。
 * このDTO自体がpolicy.maskEventを強制するため、呼び出し元が
 * マスクを忘れても内部ソース／EEW-offはnullになり、
 * EEW summaryはマスク済みの形で出る。
 * ----------------------------------------------------------------
 */
export function publicEventDto(
  input: AtlasEvent,
  policy: PublicPolicy = DEFAULT_PUBLIC_POLICY,
) {
  const e = policy.maskEvent(input);
  if (!e) return null;
  const meta = sourceMeta(e.sourceId);
  return {
    id: e.id,
    kind: e.kind,
    title: e.title,
    body: e.body,
    region: e.region,
    severity: e.severity,
    status: e.status,
    magnitude: e.magnitude,
    // ------------------------------------------------------------
    // 値の確定度は表示メタデータで公開面でも安全。EEW summaryマスキングが
    // 先にメタデータを消すため、そこではnullになる。生ソースステータスは
    // 管理者専用のまま。
    // ------------------------------------------------------------
    magnitudeType: magnitudeTypeOf(e.metadata),
    reviewStatus: reviewStatusOf(e.metadata),
    sourceUpdatedAt:
      typeof e.metadata?.sourceUpdatedAt === 'string'
        ? e.metadata.sourceUpdatedAt
        : null,
    // ------------------------------------------------------------
    // 観測点別震度・津波区分・最大震度は表示用に公開する。
    // EEW summaryマスキングが先にメタデータを消すため、そこでは
    // 空/nullになる（EEWデータ再配布制限を維持）。
    // ------------------------------------------------------------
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
    source:
      meta && policy.isPublicSource(e.sourceId)
        ? {
            displayName: meta.displayName,
            attribution: meta.attribution,
            coverageNote: meta.coverageNote,
          }
        : null,
    // ------------------------------------------------------------
    // 経路横断事象のメンバー、公開経路のみ、経路で重複排除。内部メンバーは
    // ここでは、報告がなかったのと全く同じく見えない。内部idは漏れない。
    // （漏洩なし）
    // ------------------------------------------------------------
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
