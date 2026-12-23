import {existsSync, statSync} from 'node:fs';
import {dirname, resolve} from 'node:path';
import {
  severityRank,
  type AtlasConfig,
} from '@atlas-earth-signal/earth-signal-core';
import {
  FIXTURE_ADAPTERS,
  IMPLEMENTED_ADAPTERS,
  OPT_IN_SOURCE_IDS,
  SOURCES,
  WS_SOURCE_IDS,
} from '@atlas-earth-signal/earth-signal-ingest';
import {MASTER_DATASETS} from './compat-master-data.ts';
import {
  DISCORD_ALLOW_IN_DRY_RUN_ENV,
  resolveDiscordLiveGate,
} from './discord-live.ts';

/**
 * ⚠️ coreのparseConfigを超える起動事前確認: 変数間の組み合わせ、
 * ファイルシステムパス、parseConfig（純粋、I/Oなし、ソースカタログなし）では
 * 見えない運用者のタイプミス。メッセージは日本語で、原因と直し方を述べ、
 * エラー（起動拒否: 設定では運用者の要求を実現できない）と警告
 * （起動するが大きく伝える: 設定は動くが意図したものではなさそう）に
 * 分けられる。
 */

export interface StartupCheck {
  errors: string[];
  warnings: string[];
}

/**
 * 💡 ATLASが読む全ATLAS_*変数。それ以外はタイプミスの可能性が高い。
 */
export const KNOWN_ENV_VARS: readonly string[] = [
  'ATLAS_HOST',
  'ATLAS_PORT',
  'ATLAS_DB_PATH',
  'ATLAS_ADMIN_TOKEN',
  'ATLAS_OPERATOR_TOKEN',
  'ATLAS_VIEWER_TOKEN',
  'ATLAS_APPROVAL_KINDS',
  'ATLAS_APPROVAL_MIN_SEVERITY',
  'ATLAS_APPROVAL_TTL_SEC',
  'ATLAS_SOURCES',
  'ATLAS_DELIVERY_MODE',
  'ATLAS_WEBHOOK_URL',
  'ATLAS_DISCORD_WEBHOOK_URL',
  'ATLAS_DELIVERY_COOLDOWN_SEC',
  'ATLAS_DELIVERY_MAX_ATTEMPTS',
  'ATLAS_DELIVERY_MIN_SEVERITY',
  'ATLAS_DELIVERY_AGGREGATION',
  'ATLAS_DELIVERY_IMMEDIATE_SEVERITY',
  'ATLAS_DELIVERY_DIGEST_WINDOW_SEC',
  'ATLAS_DELIVERY_DIGEST_MAX_EXAMPLES',
  'ATLAS_DELIVERY_RATE_LIMIT_COUNT',
  'ATLAS_DELIVERY_RATE_LIMIT_WINDOW_SEC',
  'ATLAS_DELIVERY_DIGEST_MAX_PENDING',
  'ATLAS_DELIVERY_DIGEST_MAX_AGE_SEC',
  'ATLAS_DELIVERY_INITIAL_SYNC',
  'ATLAS_CONSOLE_URL',
  'ATLAS_CONSOLE_DIR',
  'ATLAS_FLASH_IMAGE_ATTACH',
  'ATLAS_FLASH_IMAGE_PNG',
  'ATLAS_FLASH_FONT_PATH',
  'ATLAS_DISCORD_BOT_TOKEN',
  'ATLAS_DISCORD_PUBLIC_KEY',
  'ATLAS_DISCORD_APPLICATION_ID',
  'ATLAS_DISCORD_LIVE_CHANNEL_ID',
  'ATLAS_DISCORD_LIVE_INTERVAL_SEC',
  'ATLAS_DISCORD_GUILD_ID',
  'ATLAS_DISCORD_VOICE_CHANNEL_ID',
  'ATLAS_DISCORD_ALLOW_IN_DRY_RUN',
  'ATLAS_RETENTION_EVENT_DAYS',
  'ATLAS_RETENTION_RAW_DAYS',
  'ATLAS_RETENTION_RAW_PER_SOURCE',
  'ATLAS_MAP_TILES',
  'ATLAS_MAP_TILE_LAYER',
  'ATLAS_MAP_TILE_URL',
  'ATLAS_MAP_TILE_ATTRIBUTION',
  'ATLAS_MAP_TILE_SOURCE',
  'ATLAS_MAP_TILE_SOURCE_ATTRIBUTION',
  'ATLAS_CWA_API_KEY',
  'ATLAS_DMDSS_API_KEY',
  'ATLAS_DMDSS_CLASSIFICATIONS',
  'ATLAS_CORS_ORIGINS',
  'ATLAS_PUBLIC_SOURCES',
  'ATLAS_INTERNAL_SOURCES',
  'ATLAS_PUBLIC_EEW',
  'ATLAS_PUBLIC_CACHE_MAX_AGE_SEC',
  'ATLAS_PUBLIC_RATE_LIMIT_COUNT',
  'ATLAS_PUBLIC_RATE_LIMIT_WINDOW_SEC',
  'ATLAS_SSE_REPLAY_BUFFER',
  'ATLAS_TRUST_PROXY',
  /*
   * 🔌 互換API（クライアント別は接尾辞パターン）
   */
  'ATLAS_COMPAT_API',
  'ATLAS_COMPAT_CLIENTS',
  'ATLAS_COMPAT_RATE_LIMIT_PER_MIN',
  'ATLAS_MASTER_DIR',
  'ATLAS_COMPAT_MASTER_INTERNAL',
  'ATLAS_COMPAT_ALLOW_ANONYMOUS',
  'ATLAS_COMPAT_ANONYMOUS_RATE_LIMIT_PER_MIN',
  'ATLAS_ACTIVE_SET_CLOSURE',
  'ATLAS_INCIDENT_DEDUP',
];

/* 💡 クライアント別互換変数はクライアント名を接尾辞に持つため
   （ATLAS_COMPAT_TOKEN_WEB_CLIENT等）、列挙でなくパターンで認識する。
 */
const COMPAT_CLIENT_ENV =
  /^ATLAS_COMPAT_(TOKEN|EEW|SOURCES|MASTERS|RATE_LIMIT)_[A-Z0-9_]+$/;

/**
 * 🕐 実際に実行できるソースid（ポーリングアダプタ＋WSクライアント）。
 */
export function runnableSourceIds(): string[] {
  return [
    ...IMPLEMENTED_ADAPTERS.map(a => a.id),
    ...FIXTURE_ADAPTERS.map(a => a.id),
    ...WS_SOURCE_IDS,
  ];
}

/**
 * ⚙️ 空ATLAS_SOURCES既定を適用後の有効ソースid。
 */
export function enabledSourceIds(config: AtlasConfig): string[] {
  if (config.enabledSources.length) return [...config.enabledSources];
  return [
    ...IMPLEMENTED_ADAPTERS.filter(a => !OPT_IN_SOURCE_IDS.includes(a.id)).map(
      a => a.id,
    ),
    ...WS_SOURCE_IDS,
  ];
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);

function isLoopbackUrl(raw: string): boolean {
  try {
    return LOOPBACK_HOSTS.has(new URL(raw).hostname);
  } catch {
    return false;
  }
}

function hasUserinfo(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.username !== '' || u.password !== '';
  } catch {
    return false;
  }
}

/**
 * ✅ 起動前検証の選択肢。コンソールのビルド成果物の場所などを受け取る。
 */
export interface StartupOptions {
  /**
   * ⚠️ ビルド済みコンソールディレクトリ。index.html欠落は警告。
   */
  consoleDir?: string | null;
}

/**
 * ⚠️ 設定の組み合わせとファイルシステムを起動前に検証し、エラーと警告を分けて返す。
 */
export function validateStartup(
  env: Record<string, string | undefined>,
  config: AtlasConfig,
  opts: StartupOptions = {},
): StartupCheck {
  const errors: string[] = [];
  const warnings: string[] = [];
  const set = (key: string) => (env[key]?.trim() ?? '') !== '';

  // ⚙️ 未知のATLAS_*変数: ほぼ常にタイプミスで、意図した設定が黙って
  // 既定のままになる。
  for (const key of Object.keys(env)) {
    if (
      key.startsWith('ATLAS_') &&
      !KNOWN_ENV_VARS.includes(key) &&
      !COMPAT_CLIENT_ENV.test(key)
    ) {
      warnings.push(
        `${key} は ATLAS が読み取る設定名ではありません（タイプミスの可能性）。` +
          '正しい名前は .env.example / docs/operations.md を確認してください。この値は無視されます。',
      );
    }
  }

  // 🔌 bindアドレスの形（ポート競合はlisten時に検出）。
  const bareHost = config.host.replace(/^\[|\]$/g, '');
  const looksIpv6 = (bareHost.match(/:/g) ?? []).length >= 2;
  if (/[\s/]/.test(bareHost) || (bareHost.includes(':') && !looksIpv6)) {
    errors.push(
      `ATLAS_HOST=${JSON.stringify(config.host)} はホスト名/IPアドレスとして不正です。` +
        'スキームやパスを含めず、例: 127.0.0.1 / 0.0.0.0 / ::1 の形式で指定してください。',
    );
  }
  if (config.port === 0) {
    errors.push(
      'ATLAS_PORT=0 は使えません（OS任せのランダムポートになり、接続先が分からなくなります）。' +
        '8787 などの固定ポートを指定してください。',
    );
  }
  if (!config.adminToken && !config.operatorToken && !config.viewerToken) {
    warnings.push(
      '認証トークンが未設定です。ループバック接続の全員が管理者として扱われます。' +
        'リバースプロキシ経由で公開する場合は ATLAS_ADMIN_TOKEN を必ず設定してください' +
        '（プロキシ経由だと全利用者がループバック接続に見えます）。',
    );
  } else if (!config.adminToken) {
    warnings.push(
      'ATLAS_ADMIN_TOKEN が未設定です。管理者専用操作（再処理の apply 等）は実行できません。' +
        '必要なら16文字以上のトークンを設定してください。',
    );
  }

  // 🔌 ソース: 未知idは以前黙って落とされていたため、タイプミスで全ソースが
  // 無効化されてもサーバーは健全に見え得た。
  const runnable = runnableSourceIds();
  const seen = new Set<string>();
  for (const id of config.enabledSources) {
    if (seen.has(id)) {
      warnings.push(
        `ATLAS_SOURCES に ${id} が重複しています。1回だけ指定してください。`,
      );
    }
    seen.add(id);
    if (!runnable.includes(id)) {
      const catalogueOnly = SOURCES.some(s => s.id === id);
      errors.push(
        `ATLAS_SOURCES の ${JSON.stringify(id)} は` +
          (catalogueOnly
            ? '実行可能な情報源ではありません（カタログのみの内部用IDです）。'
            : '未知の情報源IDです。') +
          `指定できるID: ${runnable.join(', ')}`,
      );
    }
  }
  const explicit = config.enabledSources.length > 0;
  if (explicit && config.enabledSources.includes('cwa') && !config.cwaApiKey) {
    errors.push(
      'ATLAS_SOURCES に cwa を指定していますが ATLAS_CWA_API_KEY が未設定のため取得できません。' +
        'APIキーを設定するか、ATLAS_SOURCES から cwa を外してください。',
    );
  }
  if (
    explicit &&
    config.enabledSources.includes('dmdss') &&
    !config.dmdssApiKey
  ) {
    errors.push(
      'ATLAS_SOURCES に dmdss を指定していますが ATLAS_DMDSS_API_KEY が未設定のため接続できません。' +
        'APIキーを設定するか、ATLAS_SOURCES から dmdss を外してください。',
    );
  }
  if (config.dmdssClassifications && !config.dmdssApiKey) {
    warnings.push(
      'ATLAS_DMDSS_CLASSIFICATIONS が設定されていますが ATLAS_DMDSS_API_KEY が未設定のため、' +
        'dmdss は接続されません。APIキーを設定するか、この変数を外してください。',
    );
  }
  // 🚨 公開面ポリシー: 未知idは、黙って何もしない（あるいは悪いことにソースを
  // 公開のままにする）タイプミスであるため、エラーにする。
  for (const [key, ids] of [
    ['ATLAS_PUBLIC_SOURCES', config.publicSources],
    ['ATLAS_INTERNAL_SOURCES', config.internalSources],
  ] as const) {
    for (const id of ids) {
      if (!SOURCES.some(src => src.id === id)) {
        errors.push(
          `${key} の ${JSON.stringify(id)} は未知の情報源IDです。` +
            `指定できるID: ${SOURCES.map(src => src.id).join(', ')}`,
        );
      }
    }
  }
  if (config.publicSources.includes('dummy')) {
    errors.push(
      'ATLAS_PUBLIC_SOURCES に dummy は指定できません' +
        '（テスト用仮情報源は公開面に出さない設計です）。',
    );
  }
  const optInPublic = config.publicSources.filter(
    id =>
      OPT_IN_SOURCE_IDS.includes(id) &&
      SOURCES.find(src => src.id === id)?.publicVisibility === 'internal_only',
  );
  if (optInPublic.length) {
    warnings.push(
      `再配布条件のため既定では非公開の情報源（${optInPublic.join(', ')}）が ` +
        'ATLAS_PUBLIC_SOURCES で公開面（無認証のコンソール・公開API・SSE・速報画像）に公開されます。' +
        '各提供元の利用条件で、想定する公開・再配布の範囲が許されているか確認してください' +
        '。',
    );
  }
  if (explicit) {
    const optInEnabled = config.enabledSources.filter(
      id =>
        OPT_IN_SOURCE_IDS.includes(id) && !config.publicSources.includes(id),
    );
    // 💡 xroad は観測のみでイベントを生成しないため、内部専用経路の
    // 警告とは別にその旨も知らせる。
    const optInInternal = optInEnabled.filter(
      id =>
        SOURCES.find(src => src.id === id)?.publicVisibility ===
        'internal_only',
    );
    if (optInInternal.length) {
      warnings.push(
        `再配布条件のため既定無効の情報源（${optInInternal.join(', ')}）が有効です。` +
          '公開面には出ず、管理面（トークン必須）と配信先のみに使われます。' +
          '公開する場合は ATLAS_PUBLIC_SOURCES への明示指定と提供元条件の確認が必要です。',
      );
    }
    if (optInEnabled.includes('xroad')) {
      warnings.push(
        'xroad が有効です。観測の取得・検証のみでイベントは生成しません。',
      );
    }
  }
  if (config.publicEew === 'full') {
    warnings.push(
      'ATLAS_PUBLIC_EEW=full のため緊急地震速報が公開API・SSE・速報画像に' +
        'そのまま再配信されます。有効なEEW経路すべてについて再配布の許可が' +
        'ある場合のみ使ってください。' +
        '表示のみなら summary（既定）で足ります。',
    );
  }
  if (config.corsOrigins.length) {
    warnings.push(
      `CORS が有効です（許可オリジン: ${config.corsOrigins.join(', ')}）。` +
        'これらのサイトのブラウザから公開APIを直接読めます。' +
        '自サイト以外が含まれていないか確認してください。',
    );
  }

  if (
    config.deliveryMode === 'live' &&
    !config.approvalKinds.length &&
    !config.approvalMinSeverity
  ) {
    warnings.push(
      '実配信（live）で承認ゲートが無効です。通知は人の確認なしに自動送信されます。' +
        '誤報を止めたい場合は ATLAS_APPROVAL_KINDS / ATLAS_APPROVAL_MIN_SEVERITY を設定してください。',
    );
  }

  // 📡 配信の組み合わせ。
  if (
    config.discordWebhookUrl &&
    config.discordWebhookUrl.startsWith('http://') &&
    !isLoopbackUrl(config.discordWebhookUrl)
  ) {
    errors.push(
      'ATLAS_DISCORD_WEBHOOK_URL が http:// です。Webhook URL自体が秘密情報のため、' +
        '平文送信では盗聴で悪用されます。https:// のURLを指定してください。',
    );
  }
  if (
    config.webhookUrl &&
    config.webhookUrl.startsWith('http://') &&
    !isLoopbackUrl(config.webhookUrl)
  ) {
    warnings.push(
      'ATLAS_WEBHOOK_URL が http://（非ループバック）です。通知内容が平文で流れます。' +
        '可能なら https:// を使ってください。',
    );
  }
  for (const [key, value] of [
    ['ATLAS_WEBHOOK_URL', config.webhookUrl],
    ['ATLAS_DISCORD_WEBHOOK_URL', config.discordWebhookUrl],
    ['ATLAS_CONSOLE_URL', config.consoleUrl],
  ] as const) {
    if (value && hasUserinfo(value)) {
      warnings.push(
        `${key} にユーザー名/パスワードが含まれています。` +
          'URLはログや通知文に現れることがあるため、認証情報はURLに埋め込まないでください。',
      );
    }
  }
  if (
    config.deliveryMode === 'live' &&
    config.discordBotToken &&
    !config.webhookUrl &&
    !config.discordWebhookUrl
  ) {
    warnings.push(
      '実配信（live）の宛先が Discord Bot のみです。購読チャンネルが無い種類のイベントは' +
        'どこにも配信されません。/api/v1/ops/status と購読設定を確認してください。',
    );
  }
  if (
    config.flashImageAttach &&
    !config.webhookUrl &&
    !config.discordWebhookUrl &&
    !config.discordBotToken
  ) {
    warnings.push(
      'ATLAS_FLASH_IMAGE_ATTACH=on ですが配信先（Webhook/Bot）が未設定のため、' +
        '画像はどこにも添付されません。配信先を設定するか off にしてください。',
    );
  }
  if (
    severityRank(config.deliveryImmediateSeverity) <
    severityRank(config.deliveryMinSeverity)
  ) {
    warnings.push(
      `ATLAS_DELIVERY_IMMEDIATE_SEVERITY（${config.deliveryImmediateSeverity}）が ` +
        `ATLAS_DELIVERY_MIN_SEVERITY（${config.deliveryMinSeverity}）より低いため、` +
        '即時配信の閾値は実質 MIN_SEVERITY 側で決まります。意図どおりか確認してください。',
    );
  }
  if (config.deliveryAggregation && config.deliveryDigestWindowSec === 0) {
    warnings.push(
      'ATLAS_DELIVERY_DIGEST_WINDOW_SEC=0 のため集約の待ち時間が即時締切になります' +
        '（集約の効果がほぼ無くなります）。通常は60秒程度を指定してください。',
    );
  }
  if (
    (config.approvalKinds.length || config.approvalMinSeverity) &&
    config.approvalTtlSec === 0
  ) {
    warnings.push(
      '承認ゲートが有効で ATLAS_APPROVAL_TTL_SEC=0（無期限）のため、未承認の通知が' +
        '無期限に滞留します。期限（既定86,400秒＝24時間）の設定を検討してください。',
    );
  }

  // 💬 Discord botの組み合わせ。
  if (config.discordPublicKey && !config.discordApplicationId) {
    warnings.push(
      'ATLAS_DISCORD_PUBLIC_KEY が設定されスラッシュコマンド受付は有効ですが、' +
        'ATLAS_DISCORD_APPLICATION_ID が未設定です。コマンド登録時に必要になるため設定を推奨します。',
    );
  }
  if (config.discordLiveChannelId && !config.discordBotToken) {
    warnings.push(
      'ATLAS_DISCORD_LIVE_CHANNEL_ID が設定されていますが ATLAS_DISCORD_BOT_TOKEN が未設定のため、' +
        'Discordライブ投稿は行われません。botトークンを設定するか、この変数を外してください。',
    );
  }
  if (
    (config.discordGuildId || config.discordVoiceChannelId) &&
    !(config.discordGuildId && config.discordVoiceChannelId)
  ) {
    warnings.push(
      'Discordボイス読み上げには ATLAS_DISCORD_GUILD_ID と ATLAS_DISCORD_VOICE_CHANNEL_ID の両方が必要です。' +
        '片方だけでは読み上げは行われません。',
    );
  }
  if (
    config.discordGuildId &&
    config.discordVoiceChannelId &&
    !config.discordBotToken
  ) {
    warnings.push(
      'Discordボイス読み上げの宛先が設定されていますが ATLAS_DISCORD_BOT_TOKEN が未設定のため、' +
        '読み上げは行われません。botトークンを設定するか、宛先設定を外してください。',
    );
  }
  if (config.discordApplicationId && !config.discordPublicKey) {
    warnings.push(
      'ATLAS_DISCORD_APPLICATION_ID のみ設定されています。' +
        'スラッシュコマンドを受けるには ATLAS_DISCORD_PUBLIC_KEY も必要です。',
    );
  }
  /* 🔐 ライブ投稿・ボイス読み上げは配信キューとは別経路で直接送るため、
     dry-run では既定で止める。実送信するには ATLAS_DELIVERY_MODE=live
     か、明示 opt-in（ATLAS_DISCORD_ALLOW_IN_DRY_RUN=on）が必要。
     従来は dry-run でも実送信されていたため、止まる場合は必ず知らせる。
   */
  const discordLiveGate = resolveDiscordLiveGate(env, config.deliveryMode);
  if (discordLiveGate.invalidAllowValue) {
    errors.push(
      `${DISCORD_ALLOW_IN_DRY_RUN_ENV} は on か off で指定してください` +
        '（on の場合のみ dry-run でも Discord ライブ投稿・ボイス読み上げを実送信します）。',
    );
  }
  const discordLiveConfigured = Boolean(
    config.discordLiveChannelId ||
    (config.discordGuildId && config.discordVoiceChannelId),
  );
  if (
    discordLiveConfigured &&
    config.deliveryMode === 'dry-run' &&
    !discordLiveGate.allowInDryRun
  ) {
    warnings.push(
      'ATLAS_DELIVERY_MODE=dry-run のため、Discordライブ投稿とボイス読み上げは' +
        '実送信されません（従来は dry-run でも実送信されていました）。' +
        'dry-run のまま実送信する場合は ' +
        `${DISCORD_ALLOW_IN_DRY_RUN_ENV}=on を明示してください。`,
    );
  }
  if (
    discordLiveConfigured &&
    config.deliveryMode === 'dry-run' &&
    discordLiveGate.allowInDryRun
  ) {
    warnings.push(
      `${DISCORD_ALLOW_IN_DRY_RUN_ENV}=on のため、ATLAS_DELIVERY_MODE=dry-run ` +
        'でも Discordライブ投稿とボイス読み上げは実送信されます' +
        '（配信キューの通知は dry-run のまま送信されません）。',
    );
  }
  if (discordLiveGate.allowInDryRun && !discordLiveConfigured) {
    warnings.push(
      `${DISCORD_ALLOW_IN_DRY_RUN_ENV}=on ですが、Discordライブ投稿・` +
        'ボイス読み上げの宛先が未設定のため実送信先はありません。' +
        '宛先を設定するか、この変数を外してください。',
    );
  }

  // ⚠️ 地図タイル／帰属表示。帰属表示のないcustomレイヤーは大半のタイル
  // ライセンスに違反するためエラー。自前ホストソースはMBTilesメタデータに
  // 帰属表示を持ち得るが、それは開いた後でしか分からない
  // （app.tsがその時点で警告する）。
  if (config.mapTileLayer === 'custom' && !config.mapTileAttribution) {
    errors.push(
      'ATLAS_MAP_TILE_LAYER=custom ですが ATLAS_MAP_TILE_ATTRIBUTION（帰属表示）が未設定です。' +
        'タイル提供元のライセンス上、帰属表示は必須のことがほとんどです。' +
        '例: ATLAS_MAP_TILE_ATTRIBUTION="© OpenStreetMap contributors"',
    );
  }
  if (
    config.mapTileUrl &&
    !config.mapTileAttribution &&
    config.mapTileLayer !== 'custom'
  ) {
    // 🗺️ layer=customと同じ規則: 帰属表示のない設定済み外部タイルURLは、
    // 選択されるとクレジットなしで表示されてしまう。
    errors.push(
      'ATLAS_MAP_TILE_URL が設定されていますが ATLAS_MAP_TILE_ATTRIBUTION（帰属表示）が未設定です。' +
        'タイル提供元のライセンス上、帰属表示は必須のことがほとんどです。' +
        '帰属を設定するか、ATLAS_MAP_TILE_URL を外してください。',
    );
  }
  if (
    !config.mapTilesEnabled &&
    (config.mapTileSource || set('ATLAS_MAP_TILE_LAYER'))
  ) {
    warnings.push(
      'ATLAS_MAP_TILES=off のため地図タイルは表示されません' +
        '（自前ホスト/レイヤー設定は無視されます）。タイルを使うなら on にしてください。',
    );
  }

  // 📁 ファイルシステムパス。
  if (config.flashFontPath && !existsSync(config.flashFontPath)) {
    errors.push(
      `ATLAS_FLASH_FONT_PATH=${JSON.stringify(config.flashFontPath)} が存在しません。` +
        'CJKフォントのファイルまたはディレクトリを指定するか、未設定にしてシステムフォント探索に任せてください。',
    );
  }
  if (config.dbPath !== ':memory:') {
    const dbAbs = resolve(config.dbPath);
    if (existsSync(dbAbs) && statSync(dbAbs).isDirectory()) {
      errors.push(
        `ATLAS_DB_PATH=${JSON.stringify(config.dbPath)} はディレクトリです。` +
          'SQLiteファイルのパスを指定してください（例: ./atlas.db）。',
      );
    } else {
      const parent = dirname(dbAbs);
      if (existsSync(parent) && !statSync(parent).isDirectory()) {
        errors.push(
          `ATLAS_DB_PATH の親パス ${parent} はディレクトリではありません。` +
            '存在するディレクトリ配下のパスを指定してください。',
        );
      } else if (!existsSync(parent)) {
        errors.push(
          `ATLAS_DB_PATH の親ディレクトリ ${parent} が存在しません。` +
            'ディレクトリを作成するか、存在する場所のパスを指定してください。',
        );
      }
    }
    for (const suffix of ['', '-wal', '-shm']) {
      const p = dbAbs + suffix;
      if (existsSync(p)) {
        try {
          const mode = statSync(p).mode;
          if ((mode & 0o200) === 0) {
            warnings.push(
              `${p} に所有者の書き込み権限がありません。起動ユーザーの権限を確認してください。`,
            );
          }
        } catch {
          /*
           * 💡 statが競合した。Storeオープンで報告される
           */
        }
      }
    }
  }
  if (opts.consoleDir && !existsSync(resolve(opts.consoleDir, 'index.html'))) {
    warnings.push(
      'Webコンソールの静的ファイルが見つかりません（index.html がありません）。' +
        'APIのみで起動します。コンソールを使う場合はビルド済み静的ファイルの場所を ' +
        'ATLAS_CONSOLE_DIR で指定して再起動してください。',
    );
  }

  // 🗄️ 保持期間の妥当性: 0で剪定が無効になりDBが永遠に育つ。
  if (config.retentionEventDays === 0) {
    warnings.push(
      'ATLAS_RETENTION_EVENT_DAYS=0 のため解決済みイベント・配信判定・承認履歴が削除されず、' +
        'DBが際限なく肥大します。意図した場合のみそのままにしてください。',
    );
  }
  if (config.retentionRawDays === 0) {
    warnings.push(
      'ATLAS_RETENTION_RAW_DAYS=0 のため生ペイロード（1件最大1 MB）が削除されず、' +
        'DBが急速に肥大します。意図した場合のみそのままにしてください。',
    );
  }

  /*
   * 🔌 互換APIの組み合わせ検証
   */
  if (
    config.compatApi ||
    config.compatClients.length ||
    config.compatAllowAnonymous ||
    config.compatMasterInternal.length
  ) {
    for (const client of config.compatClients) {
      for (const id of client.sources) {
        if (id === 'dummy') {
          errors.push(
            `互換クライアント ${client.name} に dummy は許可できません` +
              '（テスト用仮情報源は互換APIにも出しません）。',
          );
        } else if (!SOURCES.some(src => src.id === id)) {
          errors.push(
            `互換クライアント ${client.name} の許可経路 ${JSON.stringify(id)} は` +
              `未知の情報源IDです。指定できるID: ${SOURCES.map(src => src.id).join(', ')}`,
          );
        }
      }
      const grantedInternal = client.sources.filter(id =>
        OPT_IN_SOURCE_IDS.includes(id),
      );
      if (grantedInternal.length) {
        warnings.push(
          `互換クライアント ${client.name} に再配布条件のため既定では非公開の情報源` +
            `（${grantedInternal.join(', ')}）が明示許可されています。` +
            'このクライアントへの再配布が各提供元の利用条件で許されているか確認してください' +
            '。',
        );
      }
      if (client.eewMode === 'full') {
        warnings.push(
          `互換クライアント ${client.name} へ緊急地震速報が詳細付き（full）で再配信されます。` +
            '有効なEEW経路すべてについてデータ再配布の許可がある場合のみ使ってください' +
            '。表示のみなら summary（既定）で足ります。',
        );
      }
      if (client.masters !== null) {
        for (const name of client.masters) {
          if (!MASTER_DATASETS.some(d => d.name === name)) {
            errors.push(
              `互換クライアント ${client.name} のマスター名 ${JSON.stringify(name)} は` +
                `未知のデータセットです。指定できる名前: ${MASTER_DATASETS.map(d => d.name).join(', ')}`,
            );
          }
        }
      }
    }
    if (config.compatAllowAnonymous) {
      warnings.push(
        'ATLAS_COMPAT_ALLOW_ANONYMOUS=on のため互換APIが無認証でも読めます' +
          '（公開経路のみ・EEWはsummary）。公開リスナーと認証リスナーを分離する構成でのみ' +
          '使ってください（docs/compat-api.md 参照）。',
      );
    }
    for (const name of config.compatMasterInternal) {
      if (!MASTER_DATASETS.some(d => d.name === name)) {
        errors.push(
          `ATLAS_COMPAT_MASTER_INTERNAL の ${JSON.stringify(name)} は未知のデータセットです。` +
            `指定できる名前: ${MASTER_DATASETS.map(d => d.name).join(', ')}`,
        );
      }
    }
    if (
      config.compatMasterDir &&
      existsSync(config.compatMasterDir) &&
      !statSync(config.compatMasterDir).isDirectory()
    ) {
      errors.push(
        `ATLAS_MASTER_DIR=${JSON.stringify(config.compatMasterDir)} はディレクトリではありません。` +
          '<name>.json を置くディレクトリを指定してください。',
      );
    }
    if (config.compatMasterDir && !existsSync(config.compatMasterDir)) {
      warnings.push(
        `ATLAS_MASTER_DIR=${JSON.stringify(config.compatMasterDir)} が存在しません。` +
          '静的マスターは master_unavailable（503）になります。' +
          'ディレクトリを作成して <name>.json を配置するか、設定を外してください。',
      );
    }
    if (!config.compatApi && config.compatAllowAnonymous) {
      warnings.push(
        'ATLAS_COMPAT_ALLOW_ANONYMOUS=on ですが ATLAS_COMPAT_API が off のため' +
          '互換API自体が無効です。有効化する場合は ATLAS_COMPAT_API=on にしてください。',
      );
    }
    if (!config.compatApi && config.compatClients.length) {
      warnings.push(
        '互換クライアントが設定されていますが ATLAS_COMPAT_API が off のため' +
          '互換APIは無効です。有効化する場合は ATLAS_COMPAT_API=on にしてください。',
      );
    }
  }

  return {errors, warnings};
}

/**
 * 🚨 core ConfigErrorの問題文字列を日本語の運用者案内へ翻訳する。
 * 未知の形は汎用ヒント付きで通し、新しいcore検証が説明のない
 * 英語のみの失敗に決してならないようにする。
 */
export function formatConfigProblems(problems: string[]): string[] {
  return problems.map(p => {
    const translated = translateProblem(p);
    return (
      translated ??
      `${p}（設定値を確認してください。.env.example が正しい形式の例です）`
    );
  });
}

function translateProblem(p: string): string | null {
  let m: RegExpMatchArray | null;
  if ((m = p.match(/^(\w+) must be a non-negative integer, got (.+)$/))) {
    return `${m[1]} は0以上の整数で指定してください（現在値: ${m[2]}）。小数・負数・単位付き表記は使えません。`;
  }
  if (p === 'ATLAS_PORT must be <= 65535') {
    return 'ATLAS_PORT は65535以下で指定してください（例: 8787）。';
  }
  if (p === 'ATLAS_ADMIN_TOKEN is required when ATLAS_HOST is not loopback') {
    return (
      'ATLAS_HOST がループバック以外のため ATLAS_ADMIN_TOKEN（16文字以上）が必須です。' +
      '外部公開する場合はトークンを設定し、公開しない場合は ATLAS_HOST=127.0.0.1 に戻してください。'
    );
  }
  if ((m = p.match(/^(\w+) must be at least 16 characters$/))) {
    return `${m[1]} は16文字以上にしてください（推測されにくいランダム文字列を推奨）。`;
  }
  if (p.includes('must be distinct')) {
    return (
      'ATLAS_ADMIN_TOKEN / ATLAS_OPERATOR_TOKEN / ATLAS_VIEWER_TOKEN は互いに異なる値にしてください' +
      '（同じ値だと権限の区別ができません）。'
    );
  }
  if ((m = p.match(/^ATLAS_APPROVAL_KINDS contains unknown kind (.+)$/))) {
    return `ATLAS_APPROVAL_KINDS に未知の種類 ${m[1]} が含まれています。種類名の綴りを確認してください。`;
  }
  if ((m = p.match(/^(\w+) must be one of (.+)$/))) {
    return `${m[1]} は ${m[2]} のいずれかで指定してください。`;
  }
  if (p === 'ATLAS_DELIVERY_MODE must be "dry-run" or "live"') {
    return 'ATLAS_DELIVERY_MODE は dry-run（送信しない）か live（実配信）のどちらかで指定してください。';
  }
  if ((m = p.match(/^(\w+) must be an http\(s\) URL$/))) {
    return `${m[1]} は http:// または https:// で始まるURLで指定してください。`;
  }
  if (p.startsWith('ATLAS_DELIVERY_MODE=live requires')) {
    return (
      'ATLAS_DELIVERY_MODE=live には配信先が必須です。' +
      'ATLAS_WEBHOOK_URL / ATLAS_DISCORD_WEBHOOK_URL / ATLAS_DISCORD_BOT_TOKEN のいずれかを設定するか、' +
      'dry-run に戻してください。'
    );
  }
  if ((m = p.match(/^(\w+) must be "on" or "off"$/))) {
    return `${m[1]} は on か off で指定してください。`;
  }
  if (p === 'ATLAS_FLASH_IMAGE_PNG must be "auto" or "off"') {
    return 'ATLAS_FLASH_IMAGE_PNG は auto（PNGを試み、無理ならSVG）か off（SVGのみ）で指定してください。';
  }
  if (p === 'ATLAS_DISCORD_PUBLIC_KEY must be 64 hex characters') {
    return (
      'ATLAS_DISCORD_PUBLIC_KEY は64文字の16進数で指定してください' +
      '（Discord Developer Portal の Public Key をそのまま貼り付けてください）。'
    );
  }
  if (p === 'ATLAS_DISCORD_APPLICATION_ID must be numeric') {
    return 'ATLAS_DISCORD_APPLICATION_ID は数字のみで指定してください。';
  }
  if ((m = p.match(/^(\w+) must be at most 200 characters$/))) {
    return `${m[1]} は200文字以内にしてください。`;
  }
  if (p.startsWith('ATLAS_MAP_TILE_LAYER must be')) {
    return 'ATLAS_MAP_TILE_LAYER は gsi-pale / gsi-std / osm / custom / self-hosted のいずれかで指定してください。';
  }
  if (p === 'ATLAS_MAP_TILE_LAYER=self-hosted requires ATLAS_MAP_TILE_SOURCE') {
    return (
      'ATLAS_MAP_TILE_LAYER=self-hosted には ATLAS_MAP_TILE_SOURCE' +
      '（タイルディレクトリまたは .mbtiles ファイル）が必須です。'
    );
  }
  if (p.startsWith('ATLAS_MAP_TILE_URL must be')) {
    return (
      'ATLAS_MAP_TILE_URL は {z}・{x}・{y} をすべて含む http(s) URLテンプレートで指定してください' +
      '（例: https://example.com/tiles/{z}/{x}/{y}.png）。'
    );
  }
  if (p === 'ATLAS_MAP_TILE_LAYER=custom requires ATLAS_MAP_TILE_URL') {
    return 'ATLAS_MAP_TILE_LAYER=custom には ATLAS_MAP_TILE_URL が必須です。';
  }
  if (p === 'ATLAS_PUBLIC_EEW must be "off", "summary", or "full"') {
    return 'ATLAS_PUBLIC_EEW は off（公開面に出さない）/ summary（表示用要約のみ・既定）/ full（そのまま公開）のいずれかで指定してください。';
  }
  if (p.startsWith('ATLAS_CORS_ORIGINS must list explicit origins')) {
    return 'ATLAS_CORS_ORIGINS に * は使えません。許可するオリジンを個別に列挙してください（例: https://example.com）。';
  }
  if ((m = p.match(/^ATLAS_CORS_ORIGINS contains invalid origin (.+?) \(/))) {
    return `ATLAS_CORS_ORIGINS の ${m[1]} はオリジンとして不正です。スキーム＋ホスト（＋ポート）のみで指定してください（例: https://example.com）。パスは含められません。`;
  }
  if (p.includes('is listed in both ATLAS_PUBLIC_SOURCES')) {
    return '同じ情報源が ATLAS_PUBLIC_SOURCES と ATLAS_INTERNAL_SOURCES の両方にあります。どちらか一方にしてください。';
  }
  if (
    p === 'ATLAS_DELIVERY_INITIAL_SYNC must be "digest", "silent", or "normal"'
  ) {
    return (
      'ATLAS_DELIVERY_INITIAL_SYNC は digest（初回分を1件に集約）/ silent（初回分は通知しない）/' +
      'normal（通常どおり通知）のいずれかで指定してください。'
    );
  }
  if (p.startsWith('ATLAS_COMPAT_API=on requires')) {
    return (
      'ATLAS_COMPAT_API=on には ATLAS_COMPAT_CLIENTS にクライアントを1つ以上指定し、' +
      '対応する ATLAS_COMPAT_TOKEN_<名前> を設定してください（docs/compat-api.md 参照）。'
    );
  }
  if (
    (m = p.match(
      /^(ATLAS_COMPAT_TOKEN_\w+) is required for compat client (.+)$/,
    ))
  ) {
    return `${m[1]} が未設定です。互換クライアント ${m[2]} 用のトークン（16文字以上）を設定してください。`;
  }
  if (
    p.startsWith('compat client tokens must be distinct') ||
    p.includes('token must differ from')
  ) {
    return (
      '互換クライアントのトークンはクライアントごと、および管理者等のトークンと' +
      '互いに異なる値にしてください（失効をクライアント単位で行うためです）。'
    );
  }
  if ((m = p.match(/^(ATLAS_COMPAT_EEW_\w+) must be/))) {
    return `${m[1]} は off / summary（既定）/ full のいずれかで指定してください。`;
  }
  if (p.startsWith('ATLAS_COMPAT_CLIENTS contains invalid client name')) {
    return 'ATLAS_COMPAT_CLIENTS のクライアント名は小文字英字・数字・ハイフンで指定してください（例: web-client）。';
  }
  return null;
}
