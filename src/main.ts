import {resolve} from 'node:path';
import {
  ConfigError,
  createLogger,
  parseConfig,
  Store,
} from '@atlas-earth-signal/earth-signal-core';
import {
  IMPLEMENTED_ADAPTERS,
  FIXTURE_ADAPTERS,
  OPT_IN_SOURCE_IDS,
  Scheduler,
  createDefaultWsClients,
  parseDmdssClassifications,
  sourceMeta,
  staleExpireRules,
} from '@atlas-earth-signal/earth-signal-ingest';
import {
  Delivery,
  DiscordLivePoster,
} from '@atlas-earth-signal/earth-signal-delivery';
import {createApp, publicEventDto} from './app.ts';
import {formatConfigProblems, validateStartup} from './startup.ts';
import {buildOpsStatus} from './ops-status.ts';
import {safeErrorMessage} from './redact.ts';
import {acquireInstanceLock, type InstanceLock} from './instance-lock.ts';
import {serveNode, type NodeHttpServer} from './node-http.ts';
import {DiscordVoice} from './discord-voice.ts';

const logger = createLogger('atlas');

function failStartup(title: string, lines: string[]): never {
  console.error(`ATLASを起動できません: ${title}`);
  for (const line of lines) console.error(`- ${line}`);
  console.error(
    '設定の詳細は .env.example と docs/operations.md を参照してください。',
  );
  process.exit(1);
}

async function main(): Promise<void> {
  // ------------------------------------------------------------
  // 1. 設定: 解析（core）＋変数間／ファイルシステムの事前確認（server）。
  //    まだ何も開始していないため、不正な設定でingestや配信が
  //    中途半端に走ることは決してない。
  // ------------------------------------------------------------
  let config;
  try {
    config = parseConfig(process.env);
  } catch (err) {
    if (err instanceof ConfigError) {
      failStartup('設定に問題があります', formatConfigProblems(err.problems));
    }
    failStartup('設定の読み取りに失敗しました', [safeErrorMessage(err)]);
  }
  /* ------------------
     コンソール静的ファイルの場所。通常はリポジトリ内の
     console-dist。単体実行ファイル配布では実行ファイル内に
     同梱したコンソールをデータフォルダへ展開し、その場所を
     ATLAS_CONSOLE_DIR で渡す（import.meta.url からは辿れないため）。
     ------------------ */
  const consoleDir =
    process.env.ATLAS_CONSOLE_DIR?.trim() || resolve('console-dist');
  const check = validateStartup(process.env, config, {consoleDir});
  for (const warning of check.warnings) logger.warn(warning, {});
  if (check.errors.length) {
    failStartup('設定の組み合わせに問題があります', check.errors);
  }

  // -----------------------------------------------------------------
  // 2. データベース（マイグレーションはここで実行）。破損／ロック中／
  //    書き込み不可のDBは、スタックトレースでなく案内付き起動失敗にする。
  // -----------------------------------------------------------------
  let instanceLock: InstanceLock | null = null;
  try {
    instanceLock = acquireInstanceLock(config.dbPath);
  } catch (err) {
    failStartup('多重起動を検出しました', [safeErrorMessage(err)]);
  }
  let store: Store;
  try {
    store = new Store(config.dbPath, {incidentDedup: config.incidentDedup});
  } catch (err) {
    failStartup('データベースを開けませんでした', [
      `ATLAS_DB_PATH=${config.dbPath}`,
      safeErrorMessage(err),
      '親ディレクトリの存在と書き込み権限、ファイルが壊れていないかを確認してください。' +
        '壊れている場合は docs/operations.md の復元手順でバックアップから戻してください。' +
        '別のATLASプロセスが同じDBを使っていないかも確認してください。',
    ]);
  }

  const delivery = new Delivery({
    store,
    config,
    logger: createLogger('delivery'),
    describeSource: id => {
      const meta = sourceMeta(id);
      return {
        displayName: meta?.displayName ?? '情報源不明',
        attribution: meta?.attribution ?? null,
      };
    },
  });
  // -----------------------------------------------------------------
  // hubが存在したら下で代入する。createAppコールバックはリクエスト時にのみ
  // 発火し、それは起動配線完了後に届く。
  // -----------------------------------------------------------------
  let onTransition: (
    event: Parameters<typeof delivery.enqueue>[0],
    transition: Parameters<typeof delivery.enqueue>[1],
    ctx?: {
      initialSync: boolean;
      aggregateOnly?: boolean;
      duplicateOf?: string | null;
    },
  ) => void = () => {};
  let app: ReturnType<typeof createApp>;
  try {
    app = createApp({
      store,
      config,
      logger,
      consoleDir,
      onApprovalApproved: (approval, at) => {
        delivery.releaseApproval(approval, at);
      },
      onTransition: (event, transition, ctx) =>
        onTransition(event, transition, ctx),
    });
  } catch (err) {
    store.close();
    failStartup('サーバー初期化に失敗しました', [safeErrorMessage(err)]);
  }
  const {handle, hub, policy, compat} = app;

  // ------------------------------------------------------------------
  // 公開ストリーム上の配信判定SSE: 判定クラスと公開ソース表示名のみで、
  // id、タイトル、監査詳細は含まない。内部専用／未知ソースは
  // 情報源不明としてマスクされる。
  // ------------------------------------------------------------------
  store.onDecision = d => {
    if (d.kind === 'eew' && policy.eewMode === 'off') return;
    const meta = sourceMeta(d.sourceId);
    hub.publish('delivery-decision', {
      decision: d.decision,
      source:
        meta && policy.isPublicSource(d.sourceId)
          ? meta.displayName
          : '情報源不明',
      kind: d.kind,
      severity: d.severity,
      transition: d.transition,
      at: d.createdAt,
    });
  };

  // ------------------------------------------------------------------
  // ATLAS_SOURCESが空 = opt-inを除く実装済みソース。ソースを明示指定すると
  // opt-inソースとfixtureソースも有効化される。
  // （未知のidはvalidateStartupで既に拒否済み。）
  // ------------------------------------------------------------------
  const adapters = config.enabledSources.length
    ? [...IMPLEMENTED_ADAPTERS, ...FIXTURE_ADAPTERS].filter(a =>
        config.enabledSources.includes(a.id),
      )
    : IMPLEMENTED_ADAPTERS.filter(a => !OPT_IN_SOURCE_IDS.includes(a.id));
  /* ------------------
     配信時間の実測サンプルを記録する。情報源時刻は発生／発表時刻
     （occurredAt、無ければメタデータの発表・報告時刻）、検知時刻は
     内容変更時刻、判定時刻は配信エンキュー完了時点とする。
     互換API送出時刻は実際のSSE送出時にcompat側が後付けするため、
     ここではnullで記録し、publishTransitionより前に置く。
     計測失敗で配信を止めない。
     ------------------ */
  const recordLatency = (
    event: Parameters<typeof delivery.enqueue>[0],
    transition: Parameters<typeof delivery.enqueue>[1],
  ): void => {
    try {
      const meta = event.metadata ?? {};
      const metaTime = (key: string): string | null =>
        typeof meta[key] === 'string' && meta[key] !== ''
          ? (meta[key] as string)
          : null;
      const now = new Date();
      store.recordLatencySample(
        {
          eventId: event.id,
          sourceId: event.sourceId,
          kind: event.kind,
          transition,
          sourceAt:
            event.occurredAt ??
            metaTime('reportedAt') ??
            metaTime('announcedAt') ??
            metaTime('reportDatetime'),
          detectedAt: event.updatedAt ?? now.toISOString(),
          decidedAt: now.toISOString(),
          compatSentAt: null,
        },
        now,
      );
    } catch (err) {
      logger.warn('配信時間の実測記録に失敗しました', {
        eventId: event.id,
        transition,
        error: safeErrorMessage(err),
      });
    }
  };
  onTransition = (event, transition, ctx) => {
    // --------------------------------------------------------------
    // 配信エンキュー失敗でソースを失敗扱いにしてはならない（取得は成功し
    // イベントは保存済み。次回ポーリングでは"unchanged"と見え、遷移が
    // 再提示されることは決してないため）。代わりに大きく記録する。
    // 判定監査が何が欠けているかを示す。
    // --------------------------------------------------------------
    try {
      delivery.enqueue(event, transition, new Date(), {
        initialSync: ctx?.initialSync ?? false,
        aggregateOnly: ctx?.aggregateOnly ?? false,
        duplicateOf: ctx?.duplicateOf ?? null,
      });
    } catch (err) {
      logger.error(
        '配信キューへの登録に失敗しました。イベントは保存済みですが、この遷移の通知は失われた可能性があります。' +
          'GET /api/v1/delivery-decisions とDB状態を確認してください。',
        {eventId: event.id, transition, error: safeErrorMessage(err)},
      );
    }
    /* ------------------
       初期同期（起動直後の遡及取得）は配信の遅れではないため
       実測に含めない。再起動のたびに古い情報源時刻のサンプルで
       集計が汚れるのを防ぐ。
       ------------------ */
    if (!ctx?.initialSync) recordLatency(event, transition);
    /* ------------------
       互換API・公開SSEへの配信は個別に隔離する。片方の例外で
       もう片方や後段処理を止めない。
       ------------------ */
    /*
     * ------------------
     * 初期同期（起動直後の初回取得）の遷移は互換API・公開SSEへ
     * 流さない。版更新時のハッシュ変化で過去情報がボットから
     * 再送信される事故の再発防止。
     * ------------------
     */
    if (ctx?.initialSync) return;
    try {
      compat.publishTransition(event, transition, {
        duplicateOf: ctx?.duplicateOf ?? null,
      });
    } catch (err) {
      logger.error('互換APIへの遷移配信に失敗しました', {
        eventId: event.id,
        transition,
        error: safeErrorMessage(err),
      });
    }
    // ---------------------------------------------------------
    // 経路横断の重複は上記の配信監査に記録されるが、公開ストリームへ
    // 再公開されることは決してない。
    // ---------------------------------------------------------
    if (ctx?.duplicateOf) return;
    try {
      const masked = policy.maskEvent(event);
      if (masked) {
        hub.publish('event', {
          transition,
          event: publicEventDto(masked, policy),
        });
      }
    } catch (err) {
      logger.error('公開SSEへの遷移配信に失敗しました', {
        eventId: event.id,
        transition,
        error: safeErrorMessage(err),
      });
    }
  };
  const scheduler = new Scheduler({
    store,
    adapters,
    activeSetClosure: config.activeSetClosure,
    credentials: {ATLAS_CWA_API_KEY: config.cwaApiKey},
    logger: createLogger('ingest'),
    onTransition,
    onSourceSync: (sourceId, initialSync, now) => {
      if (!initialSync) return;
      try {
        delivery.endInitialSync(sourceId, now);
      } catch (err) {
        logger.error('初期同期ダイジェストの締切に失敗しました', {
          source: sourceId,
          error: safeErrorMessage(err),
        });
      }
    },
  });
  const wsClients = createDefaultWsClients({
    store,
    credentials: {ATLAS_DMDSS_API_KEY: config.dmdssApiKey},
    classifications: parseDmdssClassifications(config.dmdssClassifications),
    logger: createLogger('ingest-ws'),
    onTransition,
  }).filter(
    c =>
      !config.enabledSources.length ||
      config.enabledSources.includes(c.sourceId),
  );

  // -----------------------------------------------------------------
  // 3. ingest／配信開始の前にlistenする: ポート競合や不正なbindアドレスは、
  //    ソース取得や、後で死ぬプロセスからのキュー済み配信送信をせずに
  //    即座に失敗しなければならない。
  // -----------------------------------------------------------------
  let server: NodeHttpServer;
  try {
    /* ------------------
       node:httpへの変換はnode-http.tsが担う。SSEは25秒間隔の
       ハートビートで維持されるため、無通信タイムアウトで
       切断されない設定になっている（詳細は変換層のコメント）。
       ------------------ */
    server = await serveNode({
      hostname: config.host,
      port: config.port,
      fetch: (req, remoteIp) => handle(req, remoteIp),
    });
  } catch (err) {
    store.close();
    const message = safeErrorMessage(err);
    const hint = /EADDRINUSE|address already in use|is port \d+ in use/i.test(
      message,
    )
      ? `ポート ${config.port} は既に使われています。別のATLASプロセスが起動していないか確認するか、` +
        'ATLAS_PORT を空きポートに変更してください。'
      : /EACCES|permission/i.test(message)
        ? `ポート ${config.port} を開く権限がありません。1024以上のポートを使うか、実行ユーザーの権限を確認してください。`
        : `ATLAS_HOST=${config.host} / ATLAS_PORT=${config.port} で待ち受けできませんでした。` +
          'ホスト名/IPアドレスの綴りと、そのアドレスがこのマシンに存在するかを確認してください。';
    failStartup('HTTPサーバーを開始できませんでした', [hint, message]);
  }

  // -----------------------------------------------------------------
  // 4. ワーカー。全ての定期ジョブは再入ガード付き: 遅いtick（多数ソースの
  //    逐次取得、ジョブごとの10秒webhookタイムアウト）が次のtickと
  //    重なってはならない。重なると同じソースを並行して2回取得し、
  //    同じ配信ジョブを2回送り得るためである。
  // -----------------------------------------------------------------
  let ingestRunning: Promise<unknown> | null = null;
  const ingestTick = () => {
    if (ingestRunning) return;
    ingestRunning = scheduler
      .runDue()
      .catch(err =>
        logger.error('scheduler tick failed', {error: safeErrorMessage(err)}),
      )
      .finally(() => {
        ingestRunning = null;
      });
  };
  let deliveryRunning: Promise<unknown> | null = null;
  const deliveryTick = () => {
    if (deliveryRunning) return;
    deliveryRunning = delivery
      .processDue()
      .catch(err =>
        logger.error('delivery tick failed', {error: safeErrorMessage(err)}),
      )
      .finally(() => {
        deliveryRunning = null;
      });
  };
  let maintenanceCount = 0;
  const maintenanceTick = () => {
    try {
      // --------------------------------------------------------
      // expiresAtによる期限切れと、電文ストリーム種別（明示的な解除が届かずに
      // 置き換えられたjma-xml警報等）向けのカタログ古さ期限切れの網。
      // --------------------------------------------------------
      const expiring = [
        ...store.expireEvents(),
        ...store.expireStaleEvents(staleExpireRules()),
      ];
      for (const event of expiring) {
        try {
          delivery.enqueue(event, 'expired');
        } catch (err) {
          logger.error('失効通知の登録に失敗しました', {
            eventId: event.id,
            error: safeErrorMessage(err),
          });
        }
        // -----------------------------------------------------
        // 内部ソース／EEW-offは、期限切れ通知を含め、公開ストリームに
        // 決して現れない。
        // -----------------------------------------------------
        recordLatency(event, 'expired');
        /* ------------------
           1件の失敗で残りの期限切れ通知を失わないよう、
           イベント単位・配信先単位で隔離する（DB上は既に
           期限切れ化済みのため再提示されない）。
           ------------------ */
        try {
          compat.publishTransition(event, 'expired');
        } catch (err) {
          logger.error('互換APIへの失効配信に失敗しました', {
            eventId: event.id,
            error: safeErrorMessage(err),
          });
        }
        try {
          const masked = policy.maskEvent(event);
          if (masked) {
            hub.publish('event', {
              transition: 'expired',
              event: publicEventDto(masked, policy),
            });
          }
        } catch (err) {
          logger.error('公開SSEへの失効配信に失敗しました', {
            eventId: event.id,
            error: safeErrorMessage(err),
          });
        }
      }
      const pruned = store.prune(
        config.retentionEventDays,
        config.retentionRawDays,
        new Date(),
        config.retentionRawPerSource,
      );
      if (pruned.events || pruned.raw || pruned.deliveries) {
        logger.info('retention prune', pruned);
      }
      // ------------------------------------------------------------
      // 劣化状態の要約を約10分ごと（毎分でなく）出す: ソース失敗とキュー滞留は、
      // 誰かがコンソールを開いたときだけでなく、ログでも見えなければならない。
      // ------------------------------------------------------------
      maintenanceCount++;
      if (maintenanceCount % 10 === 0) {
        const ops = buildOpsStatus(store, config);
        if (ops.status === 'degraded') {
          logger.warn(
            '運用状態が劣化しています（詳細: GET /api/v1/ops/status）',
            {
              warnings: ops.warnings,
            },
          );
        }
      }
    } catch (err) {
      logger.error('maintenance tick failed', {error: safeErrorMessage(err)});
    }
  };

  for (const client of wsClients) client.start();
  ingestTick();
  // ------------------
  // 再起動復旧: 期限到来ジョブ／ダイジェストを速やかに送る
  // ------------------
  deliveryTick();
  maintenanceTick();
  /* ------------------
     Discordライブ投稿＋ボイス読み上げ。botトークンと投稿先が
     設定された場合のみ有効。読み上げは国内の直近30分以内の
     高重要度イベントだけを対象にし、初回分は記録のみ。
     ------------------ */
  let liveTimer: ReturnType<typeof setInterval> | null = null;
  let discordVoice: DiscordVoice | null = null;
  if (config.discordBotToken && config.discordLiveChannelId) {
    const poster = new DiscordLivePoster(
      config.discordBotToken,
      config.discordLiveChannelId,
    );
    if (config.discordGuildId && config.discordVoiceChannelId) {
      discordVoice = new DiscordVoice(
        config.discordBotToken,
        config.discordGuildId,
        config.discordVoiceChannelId,
        logger,
      );
      void discordVoice.start().catch(err => {
        logger.error('Discordボイス接続に失敗しました', {
          error: safeErrorMessage(err),
        });
      });
    }
    const seenLiveIds = new Set<string>();
    let liveFirst = true;
    const liveTick = () => {
      const events = store.listEvents({limit: 200});
      const sources = adapters.map(a => ({
        sourceId: a.id,
        health: store.getSourceState(a.id).health,
      }));
      void poster.update({events, sources, now: new Date()}).catch(err => {
        logger.error('Discordライブ投稿に失敗しました', {
          error: safeErrorMessage(err),
        });
      });
      if (discordVoice) {
        for (const event of events) {
          if (seenLiveIds.has(event.id)) continue;
          seenLiveIds.add(event.id);
          if (liveFirst) continue;
          const occurred = Date.parse(event.occurredAt ?? event.firstSeenAt);
          // ------------------
          // 配信画面の国内関連判定（console display.ts）と揃える。
          // 津波・EEW・地震関連情報は震源が遠方でも日本向け警報
          // として読み上げ対象にする。
          // ------------------
          const domestic =
            event.kind !== 'global-alert' &&
            (event.kind === 'tsunami' ||
              event.kind === 'eew' ||
              event.kind === 'quake-advisory' ||
              (typeof event.magnitude === 'number' && event.magnitude >= 7) ||
              event.latitude === null ||
              (event.latitude >= 18 &&
                event.latitude <= 56 &&
                (event.longitude ?? 0) >= 120 &&
                (event.longitude ?? 0) <= 162));
          if (
            event.status === 'active' &&
            (event.severity === 'high' || event.severity === 'critical') &&
            domestic &&
            Date.now() - occurred < 30 * 60_000
          ) {
            discordVoice.announce(
              `ATLASからお知らせです。${event.title}。${event.body ?? ''}`,
            );
          }
        }
      }
      liveFirst = false;
    };
    liveTick();
    liveTimer = setInterval(liveTick, config.discordLiveIntervalSec * 1000);
  }

  const ingestTimer = setInterval(ingestTick, 5000);
  const deliveryTimer = setInterval(deliveryTick, 5000);
  const maintenanceTimer = setInterval(maintenanceTick, 60_000);

  logger.info('atlas started', {
    host: config.host,
    port: server.port,
    dbPath: config.dbPath,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone ?? 'unknown',
    sources: [...adapters.map(a => a.id), ...wsClients.map(c => c.sourceId)],
    deliveryMode: config.deliveryMode,
    roles: {
      admin: config.adminToken !== null,
      operator: config.operatorToken !== null,
      viewer: config.viewerToken !== null,
    },
    approval: {
      kinds: config.approvalKinds,
      minSeverity: config.approvalMinSeverity,
      ttlSec: config.approvalTtlSec,
    },
    startupWarnings: check.warnings.length,
    /* ------------------
       クライアント名とモードのみ。トークン値は決して記録しない。
       ------------------ */
    compatApi: config.compatApi
      ? {
          clients: config.compatClients.map(c => ({
            name: c.name,
            eewMode: c.eewMode,
            grantedSources: c.sources,
          })),
          anonymous: config.compatAllowAnonymous,
          masterDir: config.compatMasterDir !== null,
        }
      : null,
  });

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) {
      logger.warn('終了処理中に再度シグナルを受けました。強制終了します。', {
        signal,
      });
      process.exit(130);
    }
    shuttingDown = true;
    logger.info('atlas shutting down', {signal});
    clearInterval(ingestTimer);
    if (liveTimer) clearInterval(liveTimer);
    discordVoice?.stop();
    clearInterval(deliveryTimer);
    clearInterval(maintenanceTimer);
    for (const client of wsClients) client.stop();
    void (async () => {
      // -------------------------------------------------------------
      // 受付を止め、進行中のingest／配信を完了させ、ジョブを半送信状態に
      // 残さない（再起動で重複するか、結果記録を失うため）。上限付き:
      // ハングした上流がシャットダウンを永遠に止めてはならない。保留ジョブは
      // いずれにせよSQLiteに永続化され、次回起動で再開する。
      // -------------------------------------------------------------
      const stopped = server.stop().catch(() => undefined);
      const inFlight = Promise.allSettled(
        [ingestRunning, deliveryRunning].filter(Boolean) as Promise<unknown>[],
      );
      const timeout = new Promise(r => setTimeout(r, 10_000));
      await Promise.race([Promise.all([stopped, inFlight]), timeout]);
      try {
        store.close();
      } catch {
        /*
         * ------------------
         * 既に閉じている
         * ------------------
         */
      }
      instanceLock?.release();
      process.exit(0);
    })();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  const fatalCleanup = () => {
    try {
      store.close();
    } catch {
      /*
       * ------------------
       * 既に閉じている
       * ------------------
       */
    }
    instanceLock?.release();
  };
  process.on('unhandledRejection', err => {
    logger.error(
      '未処理のPromise拒否が発生しました。状態が不定のためプロセスを終了します' +
        '（スーパーバイザーによる再起動を想定）。',
      {error: safeErrorMessage(err)},
    );
    fatalCleanup();
    process.exit(1);
  });
  process.on('uncaughtException', err => {
    logger.error(
      '未処理の例外が発生しました。状態が不定のためプロセスを終了します' +
        '（スーパーバイザーによる再起動を想定）。',
      {error: safeErrorMessage(err)},
    );
    fatalCleanup();
    process.exit(1);
  });
}

/* ------------------
   起動処理の想定外例外は、未処理拒否として落とさず理由を示して
   終了する（設定不備など想定内の失敗はfailStartupが処理する）。
   ------------------ */
main().catch((err: unknown) => {
  console.error(`ATLASを起動できません: ${safeErrorMessage(err)}`);
  process.exit(1);
});
