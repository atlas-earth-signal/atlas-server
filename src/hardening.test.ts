/* 🧪 堅牢化の回帰テスト */
/* 🔐 認証ダウングレード、不正入力、資源上限、symlink脱出など、
   監査で見つけた問題の再発防止。
 */
import {describe, test} from 'node:test';
import {expect} from 'expect';
import {mkdirSync, mkdtempSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {
  Store,
  createLogger,
  parseConfig,
} from '@atlas-earth-signal/earth-signal-core';
import {createApp, EventHub, RateLimiter} from './app.ts';
import {acquireInstanceLock} from './instance-lock.ts';
import {publicEventDto, resolvePublicPolicy} from './public-policy.ts';
import {redactSensitiveText} from './redact.ts';
import {TileSource} from './tiles.ts';

const silent = createLogger('test', () => {});
const TOKEN = 'hardening-token-0123456789';

function compatApp(env: Record<string, string> = {}) {
  const store = new Store(':memory:');
  const config = parseConfig({
    ATLAS_COMPAT_API: 'on',
    ATLAS_COMPAT_CLIENTS: 'web-client',
    ATLAS_COMPAT_TOKEN_WEB_CLIENT: TOKEN,
    ATLAS_COMPAT_ALLOW_ANONYMOUS: 'on',
    ...env,
  });
  return {store, app: createApp({store, config, logger: silent})};
}

describe('compat hardening', () => {
  test('malformed Authorization does not downgrade to anonymous', async () => {
    const {store, app} = compatApp();
    for (const header of ['Basic abc', 'Bearer', 'Bearer ', 'Token x']) {
      const res = await app.handle(
        new Request('http://x/v1/events', {headers: {authorization: header}}),
      );
      expect(res.status).toBe(401);
    }
    const anon = await app.handle(new Request('http://x/v1/events'));
    expect(anon.status).toBe(200);
    store.close();
  });

  test('invalid percent-encoding and since range are 4xx, not 500', async () => {
    const {store, app} = compatApp();
    const bad = await app.handle(
      new Request('http://x/v1/master/%E0%A4%A', {
        headers: {authorization: `Bearer ${TOKEN}`},
      }),
    );
    expect(bad.status).toBe(404);
    const since = await app.handle(
      new Request('http://x/v1/events?since=99999999999999999999', {
        headers: {authorization: `Bearer ${TOKEN}`},
      }),
    );
    expect(since.status).toBe(400);
    const limit = await app.handle(
      new Request('http://x/v1/events?limit=1e3', {
        headers: {authorization: `Bearer ${TOKEN}`},
      }),
    );
    expect(limit.status).toBe(400);
    store.close();
  });
});

describe('http hardening', () => {
  test('compat disabled: /health and /v1/* are 404, not console SPA', async () => {
    const root = mkdtempSync(join(tmpdir(), 'atlas-console-'));
    writeFileSync(join(root, 'index.html'), '<html>ok</html>');
    const store = new Store(':memory:');
    const app = createApp({
      store,
      config: parseConfig({}),
      logger: silent,
      consoleDir: root,
    });
    for (const path of ['/health', '/v1/events', '/v1/status', '/v1/master']) {
      const res = await app.handle(new Request(`http://x${path}`));
      expect([path, res.status]).toEqual([path, 404]);
    }
    // 💡 本体の死活確認は /healthz のまま。
    const healthz = await app.handle(new Request('http://x/healthz'));
    expect(healthz.status).toBe(200);
    expect(await healthz.json()).toEqual({status: 'ok'});
    store.close();
  });

  test('EventHub replay with future id is a gap (restart)', () => {
    const hub = new EventHub(10);
    hub.publish('event', {n: 1});
    expect(hub.replay(999).gap).toBe(true);
    expect(hub.replay(1).gap).toBe(false);
  });

  test('RateLimiter buckets are bounded', () => {
    const limiter = new RateLimiter(100, 60);
    for (let i = 0; i < 12_000; i++) limiter.check(`10.0.${i}`, 0);
    expect(limiter.bucketCount).toBeLessThanOrEqual(10_000);
  });

  test('oversized JSON body is 413 even without content-length', async () => {
    const store = new Store(':memory:');
    const config = parseConfig({ATLAS_ADMIN_TOKEN: TOKEN});
    const app = createApp({store, config, logger: silent});
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode(JSON.stringify({note: 'x'.repeat(200_000)})),
        );
        controller.close();
      },
    });
    const res = await app.handle(
      new Request('http://x/api/v1/approvals/nope/approve', {
        method: 'POST',
        headers: {authorization: `Bearer ${TOKEN}`},
        body: stream,
        // 💡 Node.js（undici互換Fetch）のストリーム本文に必要
        duplex: 'half',
      } as RequestInit),
    );
    expect(res.status).toBe(413);
    store.close();
  });

  test('console static serving refuses symlink escape and dotfiles', async () => {
    const root = mkdtempSync(join(tmpdir(), 'atlas-console-'));
    const outside = mkdtempSync(join(tmpdir(), 'atlas-outside-'));
    writeFileSync(join(root, 'index.html'), '<html>ok</html>');
    writeFileSync(join(outside, 'secret.txt'), 'secret');
    symlinkSync(join(outside, 'secret.txt'), join(root, 'leak.txt'));
    writeFileSync(join(root, '.env'), 'SECRET=1');
    const store = new Store(':memory:');
    const app = createApp({
      store,
      config: parseConfig({}),
      logger: silent,
      consoleDir: root,
    });
    const leak = await app.handle(new Request('http://x/leak.txt'));
    expect(leak.status).toBe(404);
    const dot = await app.handle(new Request('http://x/.env'));
    expect(dot.status).not.toBe(200);
    /* 📡 静的配信はnode:fsストリームで返す。Range・条件付き
       リクエスト・HEADのヘッダーが揃うことを固定する。
     */
    writeFileSync(join(root, 'app.js'), '0123456789');
    const full = await app.handle(new Request('http://x/app.js'));
    expect(full.status).toBe(200);
    expect(full.headers.get('content-type')).toBe(
      'text/javascript; charset=utf-8',
    );
    expect(full.headers.get('content-length')).toBe('10');
    expect(await full.text()).toBe('0123456789');
    const ranged = await app.handle(
      new Request('http://x/app.js', {
        headers: {range: 'bytes=2-5'},
      }),
    );
    expect(ranged.status).toBe(206);
    expect(ranged.headers.get('content-range')).toBe('bytes 2-5/10');
    expect(await ranged.text()).toBe('2345');
    const unsatisfiable = await app.handle(
      new Request('http://x/app.js', {
        headers: {range: 'bytes=99-100'},
      }),
    );
    expect(unsatisfiable.status).toBe(416);
    expect(unsatisfiable.headers.get('content-range')).toBe('bytes */10');
    const etag = full.headers.get('etag');
    expect(etag).toBeTruthy();
    const cached = await app.handle(
      new Request('http://x/app.js', {
        headers: {'if-none-match': etag!},
      }),
    );
    expect(cached.status).toBe(304);
    const head = await app.handle(
      new Request('http://x/app.js', {method: 'HEAD'}),
    );
    expect(head.status).toBe(200);
    expect(head.headers.get('content-length')).toBe('10');
    expect(await head.text()).toBe('');
    store.close();
  });
});

describe('policy and redaction', () => {
  test('publicEventDto itself masks internal sources', () => {
    const store = new Store(':memory:');
    const {event} = store.upsertEvent({
      sourceId: 'nowphas',
      externalId: 'n1',
      kind: 'quake',
      title: '内部イベント',
      severity: 'high',
    });
    const policy = resolvePublicPolicy({
      publicSources: [],
      internalSources: [],
      publicEew: 'summary',
    });
    expect(publicEventDto(event, policy)).toBeNull();
    store.close();
  });

  test('redact covers env-style, Basic, cookie and JWT', () => {
    const text = [
      'ATLAS_ADMIN_TOKEN' + '=supersecretvalue123',
      'Authorization: Basic dXNlcjpwYXNz',
      'Cookie: session=abc123',
      'eyJhbGciOiJIUzI1NiJ9' +
        '.eyJzdWIiOiIxMjM0NTY3ODkwIn0' +
        '.signaturepart',
      'x-api-key: keyvalue123',
    ].join('\n');
    const out = redactSensitiveText(text);
    expect(out).not.toContain('supersecretvalue123');
    expect(out).not.toContain('dXNlcjpwYXNz');
    expect(out).not.toContain('session=abc123');
    expect(out).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(out).not.toContain('keyvalue123');
  });
});

describe('instance lock and tiles', () => {
  test('same-pid reacquire is refused; fresh empty lock is not stolen', () => {
    const dir = mkdtempSync(join(tmpdir(), 'atlas-lock2-'));
    const db = join(dir, 'atlas.db');
    const lock = acquireInstanceLock(db);
    expect(() => acquireInstanceLock(db)).toThrow();
    lock!.release();
    writeFileSync(`${db}.lock`, '');
    expect(() => acquireInstanceLock(db)).toThrow();
  });

  test('tile symlink escape is refused', () => {
    const root = mkdtempSync(join(tmpdir(), 'atlas-tiles2-'));
    const outside = mkdtempSync(join(tmpdir(), 'atlas-tiles-out-'));
    mkdirSync(join(root, '5', '27'), {recursive: true});
    writeFileSync(join(outside, 'secret.png'), Buffer.from([1, 2, 3]));
    symlinkSync(join(outside, 'secret.png'), join(root, '5', '27', '12.png'));
    const source = new TileSource(root);
    expect(source.get(5, 27, 12)).toBeNull();
  });
});
