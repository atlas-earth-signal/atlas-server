import {existsSync, statSync} from 'node:fs';
import type {
  AtlasConfig,
  KindLatencyStats,
  Store,
} from '@atlas-earth-signal/earth-signal-core';
import {
  IMPLEMENTED_ADAPTERS,
  OPT_IN_SOURCE_IDS,
  sourceMeta,
} from '@atlas-earth-signal/earth-signal-ingest';
import {enabledSourceIds} from './startup.ts';
import {redactSensitiveText} from './redact.ts';

/**
 * ------------------------------------------------------------------
 * 運用者ステータス要約: 「何か黙って壊れていないか」を1応答で。
 * 既存Store読み取りのみから構築（core API新規追加なし）: ソース別
 * ヘルス／古さ、保留中ダイジェストバケット、承認滞留、最近の配信結果、
 * DBファイルサイズ、時計／TZ。
 *
 * 既知の限界: delivery_queueにはcoreに集約読み取りがないため、キュー
 * 合計／最古保留は最近のジョブで近似し、サンプルと表示する。
 * docs/operations.md参照。
 * ------------------------------------------------------------------
 */

export interface OpsStatus {
  status: 'ok' | 'degraded';
  generatedAt: string;
  generatedAtJst: string;
  serverTimeZone: string;
  uptimeSec: number;
  deliveryMode: AtlasConfig['deliveryMode'];
  sources: {
    enabled: number;
    byHealth: Record<string, number>;
    problems: {
      sourceId: string;
      displayName: string;
      health: string;
      lastSuccessAt: string | null;
      lastSuccessAgeSec: number | null;
      consecutiveFailures: number;
      lastErrorClass: string | null;
      lastError: string | null;
      nextRunAt: string | null;
      circuitOpenUntil: string | null;
      reason: string;
    }[];
  };
  delivery: {
    pendingDigestItems: number;
    pendingDigestBuckets: number;
    oldestPendingDigestAt: string | null;
    oldestPendingDigestAgeSec: number | null;
    maxCarriedCount: number;
    decisions: Record<string, number>;
    recentJobsSampled: number;
    recentJobsByStatus: Record<string, number>;
  };
  /* ------------------
     配信時間の実測（直近7日、種別ごと）。情報源時刻から検知・
     配信判定・互換API送出までの中央値と95パーセンタイル（秒）。
     ------------------ */
  deliveryLatency: {since: string; kinds: KindLatencyStats[]};
  approvals: {pending: number; oldestPendingAt: string | null};
  rawPayloads: {total: number};
  database: {sizeBytes: number | null; walSizeBytes: number | null};
  warnings: string[];
}

/**
 * ------------------
 * ホストタイムゾーンに依存しないJST（+09:00）のISO 8601。
 * ------------------
 */
export function jstIso(date: Date): string {
  const jst = new Date(date.getTime() + 9 * 3600_000);
  return jst.toISOString().replace('Z', '+09:00');
}

const RECENT_JOBS_SAMPLE = 200;

/**
 * ------------------
 * 運用者向けの状態要約を作る。情報源の異常・配信滞留・承認待ち・DBサイズと警告を含む。
 * ------------------
 */
export function buildOpsStatus(
  store: Store,
  config: AtlasConfig,
  now: Date = new Date(),
): OpsStatus {
  const warnings: string[] = [];
  const enabled = enabledSourceIds(config);
  const optInPublic = config.publicSources.filter(id =>
    OPT_IN_SOURCE_IDS.includes(id),
  );
  if (optInPublic.length) {
    warnings.push(
      `再配布条件のため既定では非公開の情報源（${optInPublic.join(', ')}）が ` +
        'ATLAS_PUBLIC_SOURCES で無認証の公開面に公開されています。' +
        '提供元の利用条件の範囲内か確認してください（docs/data-sources.md）。',
    );
  }
  if (config.publicEew === 'full') {
    warnings.push(
      'ATLAS_PUBLIC_EEW=full のため緊急地震速報が公開面にそのまま再配信されています。' +
        '再配布許可の範囲内か確認してください（docs/data-sources.md）。',
    );
  }
  if (
    config.deliveryMode === 'live' &&
    !config.approvalKinds.length &&
    !config.approvalMinSeverity
  ) {
    warnings.push(
      '実配信（live）で承認ゲートが無効です。通知は自動送信されます' +
        '（ATLAS_APPROVAL_KINDS / ATLAS_APPROVAL_MIN_SEVERITY で有効化）。',
    );
  }
  const pollInterval = new Map(
    IMPLEMENTED_ADAPTERS.map(a => [a.id, a.pollIntervalSec]),
  );
  const byHealth: Record<string, number> = {};
  const problems: OpsStatus['sources']['problems'] = [];
  for (const id of enabled) {
    const state = store.getSourceState(id);
    byHealth[state.health] = (byHealth[state.health] ?? 0) + 1;
    const lastSuccessMs = state.lastSuccessAt
      ? Date.parse(state.lastSuccessAt)
      : NaN;
    const lastSuccessAgeSec = Number.isFinite(lastSuccessMs)
      ? Math.max(0, Math.floor((now.getTime() - lastSuccessMs) / 1000))
      : null;
    // ----------------------------------------------------------------
    // 古い = 3ポーリング間隔超（最小30分）成功なし。WSソースには
    // ポーリング間隔がなく、ヘルスフィールドが生存性を担うため、そこでは
    // 非常に古い成功だけを印付ける。
    // ----------------------------------------------------------------
    const interval = pollInterval.get(id);
    const staleAfterSec = interval ? Math.max(interval * 3, 1800) : 6 * 3600;
    const credentialMissing =
      (id === 'cwa' && !config.cwaApiKey) ||
      (id === 'dmdss' && !config.dmdssApiKey);
    let reason: string | null = null;
    if (state.health === 'error') {
      reason = `取得失敗が続いています（連続${state.consecutiveFailures}回）`;
    } else if (state.lastErrorClass === 'PARTIAL_ERROR' && state.lastError) {
      /*
       * ------------------
       * 一部だけ読めていない（事業者単位の失敗分離など）。
       * ------------------
       */
      reason = '一部が取得できていません（不明として記録）';
    } else if (
      !credentialMissing &&
      state.lastSuccessAt === null &&
      state.lastAttemptAt !== null
    ) {
      reason = 'まだ一度も取得に成功していません';
    } else if (
      !credentialMissing &&
      lastSuccessAgeSec !== null &&
      lastSuccessAgeSec > staleAfterSec
    ) {
      reason =
        `最終成功から${Math.floor(lastSuccessAgeSec / 60)}分経過しています` +
        `（目安: ${Math.floor(staleAfterSec / 60)}分以内）`;
    }
    if (reason) {
      problems.push({
        sourceId: id,
        displayName: sourceMeta(id)?.displayName ?? '情報源不明',
        health: state.health,
        lastSuccessAt: state.lastSuccessAt,
        lastSuccessAgeSec,
        consecutiveFailures: state.consecutiveFailures,
        lastErrorClass: state.lastErrorClass,
        lastError: state.lastError
          ? redactSensitiveText(state.lastError)
          : null,
        nextRunAt: state.nextRunAt,
        circuitOpenUntil: state.circuitOpenUntil,
        reason,
      });
    }
  }
  if (problems.length) {
    warnings.push(
      `情報源 ${problems.length}件に問題があります: ` +
        problems.map(p => `${p.displayName}（${p.reason}）`).join('、'),
    );
  }

  const stats = store.deliveryStats();
  const buckets = store.pendingDigestBuckets();
  const oldestPending = buckets.length
    ? buckets.map(b => b.oldestCreatedAt).sort()[0]!
    : null;
  const oldestPendingMs = oldestPending ? Date.parse(oldestPending) : NaN;
  const oldestPendingAgeSec = Number.isFinite(oldestPendingMs)
    ? Math.max(0, Math.floor((now.getTime() - oldestPendingMs) / 1000))
    : null;
  const maxCarried = buckets.reduce(
    (m, b) => Math.max(m, b.maxCarriedCount),
    0,
  );
  if (
    oldestPendingAgeSec !== null &&
    config.deliveryDigestMaxAgeSec > 0 &&
    oldestPendingAgeSec > config.deliveryDigestMaxAgeSec
  ) {
    warnings.push(
      `集約待ちの最古アイテムが${Math.floor(oldestPendingAgeSec / 60)}分滞留しています` +
        `（強制送信の目安 ${Math.floor(config.deliveryDigestMaxAgeSec / 60)}分を超過）。` +
        '配信先の障害かレート制限の繰り越しが続いていないか確認してください。',
    );
  }
  const recent = store.listDeliveries(RECENT_JOBS_SAMPLE);
  const recentByStatus: Record<string, number> = {};
  for (const job of recent) {
    recentByStatus[job.status] = (recentByStatus[job.status] ?? 0) + 1;
  }
  if ((recentByStatus.failed ?? 0) > 0) {
    warnings.push(
      `直近${recent.length}件の配信ジョブ中 ${recentByStatus.failed}件が失敗（再試行上限到達）しています。` +
        'GET /api/v1/deliveries で lastError を確認してください。',
    );
  }
  const pendingJobs = recentByStatus.pending ?? 0;
  if (pendingJobs > 0) {
    const oldestRecentPending = recent
      .filter(j => j.status === 'pending')
      .map(j => j.createdAt)
      .sort()[0]!;
    const ageSec = Math.floor(
      (now.getTime() - Date.parse(oldestRecentPending)) / 1000,
    );
    if (ageSec > 1800) {
      warnings.push(
        `配信待ちジョブが30分以上滞留しています（直近サンプル内 ${pendingJobs}件、最古 ${Math.floor(ageSec / 60)}分）。` +
          '再起動直後でなければ、配信先へ到達できるか確認してください。',
      );
    }
  }

  const approvals = store.listApprovals({status: 'pending', limit: 1});
  let oldestApprovalAt: string | null = null;
  if (approvals.total > 0) {
    const oldest = store.listApprovals({
      status: 'pending',
      limit: 1,
      offset: approvals.total - 1,
    }).items[0];
    oldestApprovalAt = oldest?.createdAt ?? null;
    warnings.push(
      `承認待ちが ${approvals.total}件あります` +
        (oldestApprovalAt ? `（最古: ${oldestApprovalAt}）` : '') +
        '。承認または却下するか、期限切れ（TTL）で失効するのを待ってください。',
    );
  }

  const fileSize = (path: string): number | null => {
    try {
      return existsSync(path) ? statSync(path).size : null;
    } catch {
      return null;
    }
  };
  const database =
    config.dbPath === ':memory:'
      ? {sizeBytes: null, walSizeBytes: null}
      : {
          sizeBytes: fileSize(config.dbPath),
          walSizeBytes: fileSize(`${config.dbPath}-wal`),
        };
  if (
    database.walSizeBytes !== null &&
    database.sizeBytes !== null &&
    database.walSizeBytes > Math.max(database.sizeBytes, 64 * 1024 * 1024)
  ) {
    warnings.push(
      'WALファイルが本体より大きく育っています。長時間の読み取りトランザクションや' +
        'チェックポイント未実施の可能性があります。docs/operations.md のDB肥大の項を参照してください。',
    );
  }

  return {
    status: warnings.length ? 'degraded' : 'ok',
    generatedAt: now.toISOString(),
    generatedAtJst: jstIso(now),
    serverTimeZone:
      Intl.DateTimeFormat().resolvedOptions().timeZone ?? 'unknown',
    uptimeSec: Math.floor(process.uptime()),
    deliveryMode: config.deliveryMode,
    sources: {enabled: enabled.length, byHealth, problems},
    delivery: {
      pendingDigestItems: stats.pendingDigestItems,
      pendingDigestBuckets: stats.pendingDigestBuckets,
      oldestPendingDigestAt: oldestPending,
      oldestPendingDigestAgeSec: oldestPendingAgeSec,
      maxCarriedCount: maxCarried,
      decisions: stats.decisions,
      recentJobsSampled: recent.length,
      recentJobsByStatus: recentByStatus,
    },
    deliveryLatency: store.latencyStats(
      new Date(now.getTime() - 7 * 86400_000).toISOString(),
    ),
    approvals: {pending: approvals.total, oldestPendingAt: oldestApprovalAt},
    rawPayloads: {total: store.listRawPayloads({limit: 1}).total},
    database,
    warnings,
  };
}
