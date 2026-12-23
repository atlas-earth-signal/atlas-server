import {describe, test} from 'node:test';
import {expect} from 'expect';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {
  ConfigError,
  Store,
  createLogger,
  parseConfig,
} from '@atlas-earth-signal/earth-signal-core';
import {createApp} from './app.ts';
import {
  KNOWN_ENV_VARS,
  formatConfigProblems,
  validateStartup,
} from './startup.ts';
import {redactSensitiveText} from './redact.ts';
import {buildOpsStatus, jstIso} from './ops-status.ts';
import {backupDb, inspectDb, restoreDb, restoreDrill} from './ops-db.ts';

const silent = createLogger('test', () => {});
const TOKENS = {
  ATLAS_ADMIN_TOKEN: 'a'.repeat(20),
  ATLAS_OPERATOR_TOKEN: 'o'.repeat(20),
};
const asOperator = {Authorization: `Bearer ${'o'.repeat(20)}`};

function tmpDir(): string {
  return mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'atlas-ops-test-'));
}

describe('startup validation (Japanese, cause + fix)', () => {
  test('unknown ATLAS_SOURCES id is an error, not silently dropped', () => {
    const env = {ATLAS_SOURCES: 'usgs,typo-source'};
    const {errors} = validateStartup(env, parseConfig(env));
    expect(errors.join('\n')).toContain('typo-source');
    expect(errors.join('\n')).toContain('未知の情報源ID');
  });

  test('explicit credential source without credential is an error', () => {
    const env = {ATLAS_SOURCES: 'cwa,dmdss'};
    const {errors} = validateStartup(env, parseConfig(env));
    expect(errors.join('\n')).toContain('ATLAS_CWA_API_KEY');
    expect(errors.join('\n')).toContain('ATLAS_DMDSS_API_KEY');
  });

  test('unknown ATLAS_* variable warns about a likely typo', () => {
    const env = {ATLAS_PROT: '8787'};
    const {warnings} = validateStartup(env, parseConfig(env));
    expect(warnings.join('\n')).toContain('ATLAS_PROT');
    expect(warnings.join('\n')).toContain('タイプミス');
  });

  test('.env.example variables are all known (no false typo warnings)', () => {
    // ⚙️ .env.example に載せた変数が「未知の変数」警告にならないこと。
    const text = readFileSync(
      new URL('../.env.example', import.meta.url),
      'utf8',
    );
    const names = [...text.matchAll(/^#?\s*(ATLAS_[A-Z0-9_]+)=/gm)].map(
      m => m[1]!,
    );
    expect(names.length).toBeGreaterThan(50);
    for (const name of names) {
      const known =
        KNOWN_ENV_VARS.includes(name) ||
        /^ATLAS_COMPAT_(TOKEN|EEW|SOURCES|MASTERS|RATE_LIMIT)_[A-Z0-9_]+$/.test(
          name,
        );
      expect([name, known]).toEqual([name, true]);
    }
  });

  test('discord live/voice without bot token or pair warns', () => {
    const live = {ATLAS_DISCORD_LIVE_CHANNEL_ID: '123'};
    expect(
      validateStartup(live, parseConfig(live)).warnings.join('\n'),
    ).toContain('Discordライブ投稿は行われません');
    const voiceHalf = {ATLAS_DISCORD_GUILD_ID: '123'};
    expect(
      validateStartup(voiceHalf, parseConfig(voiceHalf)).warnings.join('\n'),
    ).toContain('両方が必要');
    const voice = {
      ATLAS_DISCORD_GUILD_ID: '123',
      ATLAS_DISCORD_VOICE_CHANNEL_ID: '456',
    };
    const warnings = validateStartup(voice, parseConfig(voice)).warnings.join(
      '\n',
    );
    expect(warnings).toContain('読み上げは行われません');
    // 💡 既知変数なのでタイプミス警告にはならない。
    expect(warnings).not.toContain('ATLAS_DISCORD_GUILD_ID は ATLAS');
  });

  test('dry-run suppresses discord live/voice unless explicitly allowed', () => {
    const base = {
      ATLAS_DISCORD_BOT_TOKEN: 'test-token',
      ATLAS_DISCORD_LIVE_CHANNEL_ID: '123',
      ATLAS_DISCORD_GUILD_ID: '456',
      ATLAS_DISCORD_VOICE_CHANNEL_ID: '789',
    };
    // 🔐 dry-run 既定: 実送信されない旨と opt-in 方法を警告する。
    const dryRun = validateStartup(base, parseConfig(base)).warnings.join('\n');
    expect(dryRun).toContain('実送信されません');
    expect(dryRun).toContain('ATLAS_DISCORD_ALLOW_IN_DRY_RUN=on');
    // 💡 明示 opt-in: dry-run でも実送信される旨を警告する。
    const allowed = {
      ...base,
      ATLAS_DISCORD_ALLOW_IN_DRY_RUN: 'on',
    };
    const allowedWarnings = validateStartup(
      allowed,
      parseConfig(allowed),
    ).warnings.join('\n');
    expect(allowedWarnings).toContain(
      'でも Discordライブ投稿とボイス読み上げは実送信されます',
    );
    expect(allowedWarnings).not.toContain('実送信されません');
    // 💡 live では dry-run 用の警告は出ない。
    const live = {
      ...base,
      ATLAS_DELIVERY_MODE: 'live',
    };
    const liveWarnings = validateStartup(live, parseConfig(live)).warnings.join(
      '\n',
    );
    expect(liveWarnings).not.toContain('ATLAS_DISCORD_ALLOW_IN_DRY_RUN');
    // ⚠️ 不正な opt-in 値は起動エラー（安全側に倒す）。
    const invalid = {...base, ATLAS_DISCORD_ALLOW_IN_DRY_RUN: 'yes'};
    expect(
      validateStartup(invalid, parseConfig(invalid)).errors.join('\n'),
    ).toContain('ATLAS_DISCORD_ALLOW_IN_DRY_RUN は on か off');
    // 💡 宛先なしの opt-in は無効な設定として警告する。
    const orphan = {ATLAS_DISCORD_ALLOW_IN_DRY_RUN: 'on'};
    expect(
      validateStartup(orphan, parseConfig(orphan)).warnings.join('\n'),
    ).toContain('実送信先はありません');
  });

  test('opt-in source enabled warns it stays internal by default', () => {
    const env = {ATLAS_SOURCES: 'power-outage,usgs'};
    const {warnings} = validateStartup(env, parseConfig(env));
    expect(warnings.join('\n')).toContain('power-outage');
    expect(warnings.join('\n')).toContain('公開面には出ず');
  });

  test('opt-in source explicitly published warns about public surface', () => {
    const env = {
      ATLAS_SOURCES: 'power-outage',
      ATLAS_PUBLIC_SOURCES: 'power-outage',
    };
    const {warnings} = validateStartup(env, parseConfig(env));
    expect(warnings.join('\n')).toContain('ATLAS_PUBLIC_SOURCES で公開面');
  });

  test('unknown public/internal source id is a startup error', () => {
    const env = {ATLAS_PUBLIC_SOURCES: 'typo-source'};
    const {errors} = validateStartup(env, parseConfig(env));
    expect(errors.join('\n')).toContain('未知の情報源ID');
    const dummy = {ATLAS_PUBLIC_SOURCES: 'dummy'};
    expect(
      validateStartup(dummy, parseConfig(dummy)).errors.join('\n'),
    ).toContain('dummy は指定できません');
  });

  test('live delivery without approval gate warns; dry-run does not', () => {
    const live = {
      ATLAS_DELIVERY_MODE: 'live',
      ATLAS_WEBHOOK_URL: 'https://example.com/hook',
    };
    expect(
      validateStartup(live, parseConfig(live)).warnings.join('\n'),
    ).toContain('承認ゲートが無効');
    const gated = {
      ATLAS_DELIVERY_MODE: 'live',
      ATLAS_APPROVAL_MIN_SEVERITY: 'high',
      ATLAS_WEBHOOK_URL: 'https://example.com/hook',
    };
    expect(
      validateStartup(gated, parseConfig(gated)).warnings.join('\n'),
    ).not.toContain('承認ゲートが無効');
    expect(
      validateStartup({}, parseConfig({})).warnings.join('\n'),
    ).not.toContain('承認ゲートが無効');
  });

  test('custom tiles without attribution and http discord webhook are errors', () => {
    const env = {
      ATLAS_MAP_TILE_LAYER: 'custom',
      ATLAS_MAP_TILE_URL: 'https://example.com/{z}/{x}/{y}.png',
      ATLAS_DISCORD_WEBHOOK_URL: 'http://discord.example/webhook',
    };
    const {errors} = validateStartup(env, parseConfig(env));
    expect(errors.join('\n')).toContain('帰属表示');
    expect(errors.join('\n')).toContain('https://');
  });

  test('custom tile URL without attribution is an error even if layer is not custom', () => {
    const env = {ATLAS_MAP_TILE_URL: 'https://example.com/{z}/{x}/{y}.png'};
    const {errors} = validateStartup(env, parseConfig(env));
    expect(errors.join('\n')).toContain('ATLAS_MAP_TILE_ATTRIBUTION');
  });

  test('missing DB parent / font path are errors; no-token mode warns', () => {
    const dir = tmpDir();
    const env = {
      ATLAS_DB_PATH: join(dir, 'no-such-dir', 'atlas.db'),
      ATLAS_FLASH_FONT_PATH: join(dir, 'no-font.ttf'),
    };
    const {errors, warnings} = validateStartup(env, parseConfig(env));
    expect(errors.join('\n')).toContain('親ディレクトリ');
    expect(errors.join('\n')).toContain('ATLAS_FLASH_FONT_PATH');
    expect(warnings.join('\n')).toContain('リバースプロキシ');
    rmSync(dir, {recursive: true, force: true});
  });

  test('core ConfigError problems are translated to Japanese guidance', () => {
    let problems: string[] = [];
    try {
      parseConfig({ATLAS_PORT: 'abc', ATLAS_HOST: '0.0.0.0'});
    } catch (err) {
      problems = (err as ConfigError).problems;
    }
    const formatted = formatConfigProblems(problems).join('\n');
    expect(formatted).toContain('ATLAS_PORT は0以上の整数');
    expect(formatted).toContain('ATLAS_ADMIN_TOKEN');
    expect(formatted).not.toContain('must be');
  });
});

describe('secret redaction in free-text errors', () => {
  test('webhook URLs, bearer tokens, and credential params are masked', () => {
    const text = redactSensitiveText(
      'POST https://discord.com/api/' +
        'webhooks/123456/SECRETTOKEN failed; ' +
        'Authorization: Bearer abcdefgh12345678; ' +
        'https://example.com/x?api_key=KEYVALUE&ok=1; ' +
        'https://user:pass@example.com/',
    );
    expect(text).not.toContain('SECRETTOKEN');
    expect(text).not.toContain('abcdefgh12345678');
    expect(text).not.toContain('KEYVALUE');
    expect(text).not.toContain('user:pass');
    expect(text).toContain('[redacted]');
  });
});

describe('API validation + Japanese errors', () => {
  function setup() {
    const store = new Store(':memory:');
    // 💡 内部イベントが最新で、LIMIT後フィルタではページが短くなる。
    store.upsertEvent(
      {sourceId: 'usgs', externalId: 'u1', kind: 'quake', title: 'public'},
      new Date('2026-12-12T00:00:00Z'),
    );
    store.upsertEvent(
      {
        sourceId: 'dummy',
        externalId: 'd1',
        kind: 'forecast',
        title: 'internal',
      },
      new Date('2026-12-12T01:00:00Z'),
    );
    const app = createApp({store, config: parseConfig(TOKENS), logger: silent});
    return {store, app};
  }

  test('events paging excludes internal sources in SQL and validates params', async () => {
    const {store, app} = setup();
    const res = await app.handle(new Request('http://x/api/v1/events?limit=1'));
    const body = (await res.json()) as {
      items: {title: string}[];
      total: number;
    };
    expect(body.total).toBe(1);
    expect(body.items[0]?.title).toBe('public');
    for (const qs of [
      'limit=abc',
      'limit=0',
      'limit=501',
      'offset=-1',
      'offset=1000001',
      'kind=nope',
      'status=nope',
      'severity=huge',
    ]) {
      const bad = await app.handle(new Request(`http://x/api/v1/events?${qs}`));
      expect([qs, bad.status]).toEqual([qs, 400]);
      const err = (await bad.json()) as {error: {message: string}};
      expect(err.error.message).toMatch(/[ぁ-んァ-ヶ一-龠]/);
    }
    // 🚨 kind別名はarchiveと同様に働く。内部ソースフィルタは匿名には
    // 空ページ、管理者にはタイプミスエラー。
    const alias = await app.handle(
      new Request('http://x/api/v1/events?kind=earthquake'),
    );
    expect(((await alias.json()) as {total: number}).total).toBe(1);
    const internal = await app.handle(
      new Request('http://x/api/v1/events?source=dummy'),
    );
    expect(((await internal.json()) as {total: number}).total).toBe(0);
    const adminBad = await app.handle(
      new Request('http://x/api/v1/events?source=nope', {
        headers: {Authorization: `Bearer ${'a'.repeat(20)}`},
      }),
    );
    expect(adminBad.status).toBe(400);
    store.close();
  });

  test('archive rejects naive datetimes; date means JST midnight', async () => {
    const {store, app} = setup();
    const naive = await app.handle(
      new Request('http://x/api/v1/archive?from=2026-12-12T00:00:00'),
    );
    expect(naive.status).toBe(400);
    expect(JSON.stringify(await naive.json())).toContain('タイムゾーン');
    const dated = await app.handle(
      new Request('http://x/api/v1/archive?from=2026-12-12&to=2026-12-13'),
    );
    expect(dated.status).toBe(200);
    store.close();
  });

  test('deliveries omit payload by default and redact lastError', async () => {
    const {store, app} = setup();
    const job = store.enqueueDelivery({
      eventId: 'e1',
      channel: 'discord',
      transition: 'new',
      payload: JSON.stringify({content: 'x'.repeat(100)}),
      nextAttemptAt: new Date().toISOString(),
    });
    store.updateDelivery(job.id, {
      status: 'failed',
      lastError: 'POST https://discord.com/api/' + 'webhooks/123/SECRET failed',
    });
    const res = await app.handle(
      new Request('http://x/api/v1/deliveries', {headers: asOperator}),
    );
    const body = (await res.json()) as {items: Record<string, unknown>[]};
    expect(body.items[0]?.payload).toBeUndefined();
    expect(body.items[0]?.payloadBytes).toBeGreaterThan(100);
    expect(JSON.stringify(body)).not.toContain('SECRET');
    const withPayload = await app.handle(
      new Request('http://x/api/v1/deliveries?includePayload=1', {
        headers: asOperator,
      }),
    );
    const wb = (await withPayload.json()) as {items: {payload?: string}[]};
    expect(wb.items[0]?.payload).toContain('content');
    store.close();
  });

  test('oversized JSON body is 413; wrong method is 405; unknown API is Japanese 404', async () => {
    const {store, app} = setup();
    const big = await app.handle(
      new Request('http://x/api/v1/approvals/x/approve', {
        method: 'POST',
        headers: asOperator,
        body: JSON.stringify({note: 'x'.repeat(100_000)}),
      }),
    );
    expect(big.status).toBe(413);
    const wrong = await app.handle(
      new Request('http://x/api/v1/events', {method: 'POST', body: '{}'}),
    );
    expect(wrong.status).toBe(405);
    const missing = await app.handle(new Request('http://x/api/v1/nope'));
    expect(missing.status).toBe(404);
    expect(JSON.stringify(await missing.json())).toContain('存在しません');
    store.close();
  });

  test('ops/status requires operator and reports degraded sources', async () => {
    const {store, app} = setup();
    expect(
      (await app.handle(new Request('http://x/api/v1/ops/status'))).status,
    ).toBe(401);
    store.saveSourceState({
      sourceId: 'usgs',
      health: 'error',
      lastAttemptAt: '2026-12-12T00:00:00.000Z',
      lastSuccessAt: '2026-12-11T00:00:00.000Z',
      consecutiveFailures: 7,
      lastErrorClass: 'network',
      lastError: 'fetch https://example.com/?token=SECRETVALUE failed',
      nextRunAt: null,
      circuitOpenUntil: '2026-12-12T01:00:00.000Z',
      lastItemCount: null,
    });
    const res = await app.handle(
      new Request('http://x/api/v1/ops/status', {headers: asOperator}),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      status: string;
      warnings: string[];
      sources: {problems: {sourceId: string; lastError: string}[]};
      generatedAtJst: string;
    };
    expect(body.status).toBe('degraded');
    expect(body.sources.problems.some(p => p.sourceId === 'usgs')).toBe(true);
    expect(JSON.stringify(body)).not.toContain('SECRETVALUE');
    expect(body.generatedAtJst.endsWith('+09:00')).toBe(true);
    store.close();
  });

  test('discord interaction replay (stale timestamp) is rejected', async () => {
    const store = new Store(':memory:');
    const pair = (await crypto.subtle.generateKey({name: 'Ed25519'}, true, [
      'sign',
      'verify',
    ])) as CryptoKeyPair;
    const spki = new Uint8Array(
      await crypto.subtle.exportKey('spki', pair.publicKey),
    );
    const publicKeyHex = [...spki.slice(-32)]
      .map(b => b.toString(16).padStart(2, '0'))
      .join('');
    const app = createApp({
      store,
      logger: silent,
      config: parseConfig({ATLAS_DISCORD_PUBLIC_KEY: publicKeyHex}),
    });
    const body = JSON.stringify({type: 1});
    const stale = String(Math.floor(Date.now() / 1000) - 3600);
    const sig = new Uint8Array(
      await crypto.subtle.sign(
        {name: 'Ed25519'},
        pair.privateKey,
        new TextEncoder().encode(stale + body),
      ),
    );
    const sigHex = [...sig].map(b => b.toString(16).padStart(2, '0')).join('');
    const res = await app.handle(
      new Request('http://x/api/v1/discord/interactions', {
        method: 'POST',
        body,
        headers: {
          'x-signature-ed25519': sigHex,
          'x-signature-timestamp': stale,
        },
      }),
    );
    expect(res.status).toBe(401);
    expect(JSON.stringify(await res.json())).toContain('リプレイ');
    store.close();
  });
});

describe('ops status clock', () => {
  test('jstIso is host-TZ independent', () => {
    expect(jstIso(new Date('2026-12-12T00:00:00Z'))).toBe(
      '2026-12-12T09:00:00.000+09:00',
    );
  });
  test('empty store reports ok or only approval/source warnings as data', () => {
    const store = new Store(':memory:');
    const ops = buildOpsStatus(
      store,
      parseConfig({ATLAS_SOURCES: 'usgs'}),
      new Date('2026-12-12T00:00:00Z'),
    );
    expect(ops.sources.enabled).toBe(1);
    expect(ops.delivery.pendingDigestItems).toBe(0);
    store.close();
  });
});

describe('ops status exposure warnings', () => {
  test('opt-in published and live-without-approval appear as warnings', () => {
    const store = new Store(':memory:');
    const ops = buildOpsStatus(
      store,
      parseConfig({
        ATLAS_SOURCES: 'power-outage',
        ATLAS_PUBLIC_SOURCES: 'power-outage',
        ATLAS_DELIVERY_MODE: 'live',
        ATLAS_WEBHOOK_URL: 'https://example.com/hook',
      }),
      new Date('2026-12-12T00:00:00Z'),
    );
    expect(ops.warnings.join('\n')).toContain('power-outage');
    expect(ops.warnings.join('\n')).toContain('承認ゲートが無効');
    store.close();
  });
});

describe('backup / restore / drill', () => {
  test('online backup, verified restore, safety copy, drill', () => {
    const dir = tmpDir();
    const dbPath = join(dir, 'atlas.db');
    const store = new Store(dbPath);
    const {event} = store.upsertEvent({
      sourceId: 'usgs',
      externalId: 'u1',
      kind: 'quake',
      title: 'M6',
    });
    store.enqueueDelivery({
      eventId: event.id,
      channel: 'webhook',
      transition: 'new',
      payload: '{}',
      nextAttemptAt: new Date().toISOString(),
    });
    // ✅ ストアが開いたままのバックアップ（WAL未チェックポイント）。
    const backupPath = join(dir, 'backups', 'atlas-backup.db');
    const {manifestPath, report} = backupDb(dbPath, backupPath);
    expect(existsSync(manifestPath)).toBe(true);
    expect(report.integrity).toBe('ok');
    expect(report.tables.events).toBe(1);
    expect(report.tables.delivery_queue).toBe(1);
    expect(() => backupDb(dbPath, backupPath)).toThrow('既に存在');
    store.close();

    // 🗄️ 既存DBへの復元はforce必須で安全コピーを保持する。
    expect(() => restoreDb(backupPath, dbPath)).toThrow('--force');
    const restored = restoreDb(backupPath, dbPath, {force: true});
    expect(restored.safetyCopyPath).not.toBeNull();
    expect(existsSync(restored.safetyCopyPath!)).toBe(true);
    expect(inspectDb(dbPath).tables.events).toBe(1);

    // 💡 破損バックアップ（マニフェスト不一致）は拒否される。
    const corruptPath = join(dir, 'corrupt.db');
    backupDb(dbPath, corruptPath);
    writeFileSync(corruptPath, 'not a database');
    expect(() => restoreDb(corruptPath, join(dir, 'other.db'))).toThrow();

    const drill = restoreDrill(dbPath, join(dir, 'drill'));
    expect(drill.eventsVisible).toBe(1);
    expect(drill.queueSurvivesRestart).toBe(true);
    rmSync(dir, {recursive: true, force: true});
  });
});
