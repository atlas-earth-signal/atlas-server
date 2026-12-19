import {describe, test} from 'node:test';
import {expect} from 'expect';
import {
  Store,
  createLogger,
  parseConfig,
} from '@atlas-earth-signal/earth-signal-core';
import {Delivery} from '@atlas-earth-signal/earth-signal-delivery';
import {createApp} from './app.ts';

const silent = createLogger('test', () => {});
const describeSource = () => ({
  displayName: '気象庁',
  attribution: '出典: 気象庁',
});

function setup(env: Record<string, string> = {}) {
  const store = new Store(':memory:');
  const {event} = store.upsertEvent({
    sourceId: 'jma-xml',
    externalId: 'q1',
    kind: 'quake',
    title: '宮城県沖で地震',
    region: '宮城県沖',
    severity: 'high',
    magnitude: 6.1,
    latitude: 38.3,
    longitude: 141.7,
    /* ------------------
       発生時刻は実行時相対にする。固定日付だと24時間経過後に
       deliveryの滞留ガードで集約され、時刻依存で落ちる。
       ------------------ */
    occurredAt: new Date(Date.now() - 5 * 60_000).toISOString(),
    metadata: {maxScale: 50},
  });
  const config = parseConfig(env);
  const app = createApp({store, config, logger: silent});
  return {store, event, config, app};
}

describe('flash image preview', () => {
  test('serves an SVG card; unknown event is 404', async () => {
    const {store, event, app} = setup();
    const res = await app.handle(
      new Request(`http://x/api/v1/events/${event.id}/image.svg`),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('image/svg+xml');
    const svg = await res.text();
    expect(svg).toContain('<svg');
    expect(svg).toContain('宮城県沖');
    expect(svg).toContain('最大震度');
    const missing = await app.handle(
      new Request('http://x/api/v1/events/nope/image.svg'),
    );
    expect(missing.status).toBe(404);
    store.close();
  });

  test('internal-only source image is hidden without a token', async () => {
    const {store, app} = setup({ATLAS_ADMIN_TOKEN: 't'.repeat(20)});
    const {event} = store.upsertEvent({
      sourceId: 'dummy',
      externalId: 'd1',
      kind: 'forecast',
      title: 'dummy',
    });
    const anon = await app.handle(
      new Request(`http://x/api/v1/events/${event.id}/image.svg`),
    );
    expect(anon.status).toBe(404);
    const admin = await app.handle(
      new Request(`http://x/api/v1/events/${event.id}/image.svg`, {
        headers: {Authorization: `Bearer ${'t'.repeat(20)}`},
      }),
    );
    expect(admin.status).toBe(200);
    store.close();
  });

  test('image.png shares svg auth; 501 when rasterizer is off', async () => {
    const off = setup({ATLAS_FLASH_IMAGE_PNG: 'off'});
    const resOff = await off.app.handle(
      new Request(`http://x/api/v1/events/${off.event.id}/image.png`),
    );
    expect(resOff.status).toBe(501);
    off.store.close();

    const {store, event, app} = setup({
      ATLAS_ADMIN_TOKEN: 't'.repeat(20),
    });
    const {event: internal} = store.upsertEvent({
      sourceId: 'dummy',
      externalId: 'd2',
      kind: 'forecast',
      title: 'dummy',
    });
    const anon = await app.handle(
      new Request(`http://x/api/v1/events/${internal.id}/image.png`),
    );
    expect(anon.status).toBe(404);
    const res = await app.handle(
      new Request(`http://x/api/v1/events/${event.id}/image.png`),
    );
    // ------------------
    // resvg＋CJKフォントがあればPNGマジック付き200、なければ綺麗な501。
    // ------------------
    expect([200, 501]).toContain(res.status);
    if (res.status === 200) {
      expect(res.headers.get('content-type')).toContain('image/png');
      const bytes = new Uint8Array(await res.arrayBuffer());
      expect([...bytes.subarray(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
    }
    store.close();
  });
});

describe('discord bot integration', () => {
  test('subscriptions persist and fan out as dry-run jobs', async () => {
    const {store, event, config} = setup({
      ATLAS_DELIVERY_AGGREGATION: 'off',
      ATLAS_DISCORD_BOT_TOKEN: 'bot-token-for-test',
    });
    expect(
      store.subscribeDiscord('g1', '111111111111111111', 'quake', 'u1').created,
    ).toBe(true);
    expect(
      store.subscribeDiscord('g1', '111111111111111111', 'quake', 'u1').created,
    ).toBe(false);
    expect(store.listDiscordSubscriptions('g1', '111111111111111111')).toEqual([
      'quake',
    ]);
    const delivery = new Delivery({
      store,
      config,
      logger: silent,
      describeSource,
    });
    const jobs = delivery.enqueue(event, 'new');
    // ------------------
    // webhook未設定: botファンアウトジョブのみ。
    // ------------------
    expect(jobs.length).toBe(1);
    expect(jobs[0]?.channel).toBe('discord-bot');
    expect(jobs[0]?.metadata.channelId).toBe('111111111111111111');
    const counts = await delivery.processDue();
    expect(counts.dryRun).toBe(1);
    expect(store.unsubscribeDiscord('g1', '111111111111111111', 'quake')).toBe(
      true,
    );
    expect(store.discordChannelsFor('quake')).toEqual([]);
    store.close();
  });

  test('live bot post uses Bot auth and attaches image when enabled', async () => {
    const {store, event} = setup();
    store.subscribeDiscord(null, '999999999999999999', 'quake', 'u1');
    const config = parseConfig({
      ATLAS_DELIVERY_AGGREGATION: 'off',
      ATLAS_DELIVERY_MODE: 'live',
      ATLAS_DISCORD_BOT_TOKEN: 'bot-token-for-test',
      ATLAS_FLASH_IMAGE_ATTACH: 'on',
      // ----------------------------------------------------------
      // 決定的SVG添付。PNG優先はpng.test.tsとimage.pngエンドポイント
      // テストでカバーする。
      // ----------------------------------------------------------
      ATLAS_FLASH_IMAGE_PNG: 'off',
    });
    const seen: {url: string; auth: string | null; form: FormData | null}[] =
      [];
    const delivery = new Delivery({
      store,
      config,
      logger: silent,
      describeSource,
      fetchFn: (async (url: string, init: RequestInit) => {
        seen.push({
          url: String(url),
          auth: (init.headers as Record<string, string>).Authorization ?? null,
          form: init.body instanceof FormData ? init.body : null,
        });
        return new Response('{}', {status: 200});
      }) as unknown as typeof fetch,
    });
    delivery.enqueue(event, 'new');
    const counts = await delivery.processDue();
    expect(counts.sent).toBe(1);
    expect(seen[0]?.url).toBe(
      'https://discord.com/api/v10/channels/999999999999999999/messages',
    );
    expect(seen[0]?.auth).toBe('Bot bot-token-for-test');
    const file = seen[0]?.form?.get('files[0]') as File | null;
    expect(file?.name).toBe('atlas-quake.svg');
    expect(await file!.text()).toContain('<svg');
    store.close();
  });

  test('interactions endpoint: disabled without key, signature enforced', async () => {
    const {store, app} = setup();
    const disabled = await app.handle(
      new Request('http://x/api/v1/discord/interactions', {
        method: 'POST',
        body: JSON.stringify({type: 1}),
      }),
    );
    expect(disabled.status).toBe(404);
    store.close();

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
    const {store: store2, app: app2} = setup({
      ATLAS_DISCORD_PUBLIC_KEY: publicKeyHex,
    });
    const body = JSON.stringify({type: 1});
    const timestamp = String(Math.floor(Date.now() / 1000));
    const sig = new Uint8Array(
      await crypto.subtle.sign(
        {name: 'Ed25519'},
        pair.privateKey,
        new TextEncoder().encode(timestamp + body),
      ),
    );
    const sigHex = [...sig].map(b => b.toString(16).padStart(2, '0')).join('');
    const ok = await app2.handle(
      new Request('http://x/api/v1/discord/interactions', {
        method: 'POST',
        body,
        headers: {
          'x-signature-ed25519': sigHex,
          'x-signature-timestamp': timestamp,
        },
      }),
    );
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({type: 1});
    const bad = await app2.handle(
      new Request('http://x/api/v1/discord/interactions', {
        method: 'POST',
        body,
        headers: {
          'x-signature-ed25519': '00'.repeat(64),
          'x-signature-timestamp': timestamp,
        },
      }),
    );
    expect(bad.status).toBe(401);
    store2.close();
  });

  test('config validates bot/flash settings', () => {
    expect(() => parseConfig({ATLAS_DISCORD_PUBLIC_KEY: 'xyz'})).toThrow();
    expect(() => parseConfig({ATLAS_FLASH_IMAGE_ATTACH: 'maybe'})).toThrow();
    expect(() => parseConfig({ATLAS_FLASH_IMAGE_PNG: 'maybe'})).toThrow();
    expect(parseConfig({}).flashImagePng).toBe('auto');
    expect(parseConfig({ATLAS_FLASH_IMAGE_PNG: 'off'}).flashImagePng).toBe(
      'off',
    );
    const cfg = parseConfig({ATLAS_FLASH_IMAGE_ATTACH: 'on'});
    expect(cfg.flashImageAttach).toBe(true);
    expect(parseConfig({}).flashImageAttach).toBe(false);
  });
});
