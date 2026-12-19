import {describe, test} from 'node:test';
import {expect} from 'expect';
import {
  Store,
  createLogger,
  parseConfig,
} from '@atlas-earth-signal/earth-signal-core';
import {createApp} from './app.ts';
import {resolvePublicPolicy} from './public-policy.ts';

const silent = createLogger('test', () => {});

/* ------------------
   公開API応答のうち、このテストが検証する項目だけを型付けする。
   anyで受けるとフィールド名のタイプミスを検出できないため、
   検証対象は明示し、それ以外は未知キーとして許容する。
   ------------------ */
interface ApiItem {
  id: string;
  kind: string;
  title: string;
  body: string | null;
  severity: string;
  magnitude: number | null;
  magnitudeType: string | null;
  depthKm: number | null;
  latitude: number | null;
  longitude: number | null;
  reviewStatus: string | null;
  sourceUpdatedAt: string | null;
  source: {displayName: string};
  sources: {displayName: string}[];
  sourceId?: string;
  sourceStatus?: unknown;
  metadata?: unknown;
  incidentRepresentative?: boolean;
  incidentSources: {sourceId: string}[];
  [key: string]: unknown;
}

interface ApiListBody {
  items: ApiItem[];
  total: number;
  nextCursor: string | null;
}
const ADMIN = {Authorization: `Bearer ${'a'.repeat(20)}`};

function setup(
  env: Record<string, string> = {},
  deps: {sseStallGraceMs?: number} = {},
) {
  const store = new Store(':memory:');
  const seed = (
    sourceId: string,
    kind: string,
    title: string,
    extra: Record<string, unknown> = {},
  ) =>
    store.upsertEvent({
      sourceId,
      externalId: `${sourceId}-${kind}`,
      kind: kind as never,
      title,
      ...extra,
    } as never).event;
  const events = {
    quake: seed('usgs', 'quake', 'M6.0 X', {
      magnitude: 6,
      severity: 'high',
      metadata: {
        reviewStatus: 'reviewed',
        magType: 'mb',
        sourceStatus: 'reviewed',
        sourceUpdatedAt: '2026-12-12T09:42:45.000Z',
      },
    }),
    optIn: seed('power-outage', 'power-outage', '停電情報', {severity: 'low'}),
    eew: seed('wolfx-ws', 'eew', '緊急地震速報 千葉県沖 M5.5', {
      region: '千葉県沖',
      magnitude: 5.5,
      depthKm: 30,
      metadata: {reviewStatus: 'preliminary', magType: 'Mj'},
      latitude: 35,
      longitude: 140,
      body: '強い揺れに警戒',
      severity: 'high',
    }),
    dummy: seed('dummy', 'forecast', 'dummy event'),
  };
  const app = createApp({
    store,
    config: parseConfig({ATLAS_ADMIN_TOKEN: 'a'.repeat(20), ...env}),
    logger: silent,
    sseStallGraceMs: deps.sseStallGraceMs,
  });
  return {store, app, events};
}

async function getJson(
  app: ReturnType<typeof createApp>,
  path: string,
  headers: Record<string, string> = {},
) {
  const res = await app.handle(new Request(`http://x${path}`, {headers}));
  return {res, body: (await res.json()) as ApiListBody};
}

describe('public policy table (source class x surface)', () => {
  // ---------------------------------------------------------------
  // 全セル: 既定公開、opt-in（内部既定）、明示公開されたopt-in、
  // 明示的に内部化された公開、ダミー。
  // ---------------------------------------------------------------
  const cases: {
    name: string;
    env: Record<string, string>;
    // ------------------
    // 匿名で見えるイベントタイトル
    // ------------------
    publicIds: string[];
  }[] = [
    {name: 'defaults', env: {}, publicIds: ['M6.0 X', '緊急地震速報 千葉県沖']},
    {
      name: 'opt-in published',
      env: {ATLAS_PUBLIC_SOURCES: 'power-outage'},
      publicIds: ['M6.0 X', '停電情報', '緊急地震速報 千葉県沖'],
    },
    {
      name: 'public made internal',
      env: {ATLAS_INTERNAL_SOURCES: 'usgs'},
      publicIds: ['緊急地震速報 千葉県沖'],
    },
    {
      name: 'eew off',
      env: {ATLAS_PUBLIC_EEW: 'off'},
      publicIds: ['M6.0 X'],
    },
    {
      name: 'eew full',
      env: {ATLAS_PUBLIC_EEW: 'full'},
      publicIds: ['M6.0 X', '緊急地震速報 千葉県沖 M5.5'],
    },
  ];
  for (const c of cases) {
    test(`events/archive/sources/image: ${c.name}`, async () => {
      const {store, app, events} = setup(c.env);
      for (const path of ['/api/v1/events', '/api/v1/archive']) {
        const {body} = await getJson(app, path);
        expect(body.items.map(i => i.title).sort()).toEqual(
          [...c.publicIds].sort(),
        );
        // ------------------
        // 管理者は常に全てをマスクなしで見る。
        // ------------------
        const admin = await getJson(app, path, ADMIN);
        expect(admin.body.items.length).toBe(4);
        expect(
          admin.body.items.some(i => i.title === '緊急地震速報 千葉県沖 M5.5'),
        ).toBe(true);
      }
      const {body: sources} = await getJson(app, '/api/v1/sources');
      const sourceIds = sources.items.map(i => i.id);
      expect(sourceIds.includes('power-outage')).toBe(
        c.env.ATLAS_PUBLIC_SOURCES === 'power-outage',
      );
      expect(sourceIds.includes('usgs')).toBe(
        c.env.ATLAS_INTERNAL_SOURCES !== 'usgs',
      );
      expect(sourceIds.includes('dummy')).toBe(false);
      // ------------------
      // 速報画像も同じポリシーに従う。
      // ------------------
      const img = async (id: string, headers = {}) =>
        app.handle(
          new Request(`http://x/api/v1/events/${id}/image.svg`, {headers}),
        );
      expect((await img(events.optIn.id)).status).toBe(
        c.env.ATLAS_PUBLIC_SOURCES === 'power-outage' ? 200 : 404,
      );
      expect((await img(events.quake.id)).status).toBe(
        c.env.ATLAS_INTERNAL_SOURCES === 'usgs' ? 404 : 200,
      );
      expect((await img(events.eew.id)).status).toBe(
        c.env.ATLAS_PUBLIC_EEW === 'off' ? 404 : 200,
      );
      expect((await img(events.dummy.id)).status).toBe(404);
      expect((await img(events.dummy.id, ADMIN)).status).toBe(200);
      store.close();
    });
  }

  test('EEW summary strips the data payload but keeps display fields', async () => {
    const {store, app} = setup();
    const {body} = await getJson(app, '/api/v1/events?kind=eew');
    const item = body.items[0]!;
    expect(item.title).toBe('緊急地震速報 千葉県沖');
    expect(item.body).toBeNull();
    expect(item.magnitude).toBeNull();
    expect(item.depthKm).toBeNull();
    expect(item.latitude).toBeNull();
    expect(item.longitude).toBeNull();
    expect(item.severity).toBe('high');
    expect(item.source.displayName).toContain('Wolfx');
    // ------------------
    // EEW summaryマスキングは値ステータスのメタデータも隠す。
    // ------------------
    expect(item.reviewStatus).toBeNull();
    expect(item.magnitudeType).toBeNull();
    store.close();
  });

  test('public DTO carries review status and magnitude scale', async () => {
    const {store, app} = setup();
    const {body} = await getJson(app, '/api/v1/events?kind=quake');
    const item = body.items[0]!;
    expect(item.reviewStatus).toBe('reviewed');
    expect(item.magnitudeType).toBe('mb');
    expect(item.sourceUpdatedAt).toBe('2026-12-12T09:42:45Z');
    // ------------------
    // 生ソースステータス／メタデータは管理者専用のまま。
    // ------------------
    expect(item.sourceStatus).toBeUndefined();
    expect(item.metadata).toBeUndefined();
    store.close();
  });

  test('policy resolution: overrides beat catalogue, unknown is internal', () => {
    const policy = resolvePublicPolicy(
      parseConfig({
        ATLAS_PUBLIC_SOURCES: 'bmkg',
        ATLAS_INTERNAL_SOURCES: 'usgs',
      }),
    );
    expect(policy.isPublicSource('bmkg')).toBe(true);
    expect(policy.isPublicSource('usgs')).toBe(false);
    expect(policy.isPublicSource('power-outage')).toBe(false);
    expect(policy.isPublicSource('jma-xml')).toBe(true);
    expect(policy.isPublicSource('nope')).toBe(false);
    expect(policy.internalSourceIds()).toContain('dummy');
  });
});

describe('public API: CORS / cache / rate limit', () => {
  test('CORS reflects allowlisted origins only, preflight included', async () => {
    const {store, app} = setup({
      ATLAS_CORS_ORIGINS: 'https://example.com,https://sub.example.org:8443',
    });
    const ok = await app.handle(
      new Request('http://x/api/v1/events', {
        headers: {Origin: 'https://example.com'},
      }),
    );
    expect(ok.headers.get('access-control-allow-origin')).toBe(
      'https://example.com',
    );
    const ng = await app.handle(
      new Request('http://x/api/v1/events', {
        headers: {Origin: 'https://evil.example'},
      }),
    );
    expect(ng.headers.get('access-control-allow-origin')).toBeNull();
    const pre = await app.handle(
      new Request('http://x/api/v1/events', {
        method: 'OPTIONS',
        headers: {
          Origin: 'https://example.com',
          'Access-Control-Request-Method': 'GET',
        },
      }),
    );
    expect(pre.status).toBe(204);
    expect(pre.headers.get('access-control-allow-methods')).toContain('GET');
    expect(pre.headers.get('access-control-allow-headers')).toContain(
      'Last-Event-ID',
    );
    const preNg = await app.handle(
      new Request('http://x/api/v1/events', {
        method: 'OPTIONS',
        headers: {
          Origin: 'https://evil.example',
          'Access-Control-Request-Method': 'GET',
        },
      }),
    );
    expect(preNg.headers.get('access-control-allow-origin')).toBeNull();
    store.close();
  });

  test('CORS disabled by default', async () => {
    const {store, app} = setup();
    const res = await app.handle(
      new Request('http://x/api/v1/events', {
        headers: {Origin: 'https://example.com'},
      }),
    );
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
    store.close();
  });

  test('ETag + Cache-Control on public GETs; If-None-Match yields 304', async () => {
    const {store, app} = setup();
    for (const path of [
      '/api/v1/events',
      '/api/v1/sources',
      '/api/v1/archive',
    ]) {
      const first = await app.handle(new Request(`http://x${path}`));
      const etag = first.headers.get('etag');
      expect(etag).toBeTruthy();
      expect(first.headers.get('cache-control')).toContain('public, max-age=');
      const second = await app.handle(
        new Request(`http://x${path}`, {
          headers: {'If-None-Match': etag!},
        }),
      );
      expect(second.status).toBe(304);
      expect(await second.text()).toBe('');
      const weak = await app.handle(
        new Request(`http://x${path}`, {
          headers: {'If-None-Match': `W/${etag}`},
        }),
      );
      expect(weak.status).toBe(304);
    }
    // ------------------
    // 管理応答はno-storeのままで共有キャッシュETagを持たない。
    // ------------------
    const admin = await app.handle(
      new Request('http://x/api/v1/events', {
        headers: ADMIN,
      }),
    );
    expect(admin.headers.get('cache-control')).toBe('no-store');
    // ------------------
    // 本文が変わればETagも変わる。
    // ------------------
    const before = (
      await app.handle(new Request('http://x/api/v1/events'))
    ).headers.get('etag');
    store.upsertEvent({
      sourceId: 'usgs',
      externalId: 'new1',
      kind: 'quake',
      title: 'M5 Y',
    });
    const after = (
      await app.handle(new Request('http://x/api/v1/events'))
    ).headers.get('etag');
    expect(after).not.toBe(before);
    store.close();
  });

  test('rate limit: 429 + Retry-After per IP; admin exempt', async () => {
    const {store, app} = setup({
      ATLAS_PUBLIC_RATE_LIMIT_COUNT: '3',
      ATLAS_PUBLIC_RATE_LIMIT_WINDOW_SEC: '60',
    });
    for (let i = 0; i < 3; i++) {
      const res = await app.handle(
        new Request('http://x/api/v1/events'),
        '203.0.113.1',
      );
      expect(res.status).toBe(200);
    }
    const limited = await app.handle(
      new Request('http://x/api/v1/events'),
      '203.0.113.1',
    );
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
    // ------------------
    // 別IPと認証済み呼び出し元は影響を受けない。
    // ------------------
    expect(
      (await app.handle(new Request('http://x/api/v1/events'), '203.0.113.2'))
        .status,
    ).toBe(200);
    expect(
      (
        await app.handle(
          new Request('http://x/api/v1/events', {
            headers: ADMIN,
          }),
          '203.0.113.1',
        )
      ).status,
    ).toBe(200);
    // ------------------
    // 管理面はレート制限されない。
    // ------------------
    expect(
      (
        await app.handle(
          new Request('http://x/api/v1/deliveries'),
          '203.0.113.1',
        )
      ).status,
    ).toBe(401);
    store.close();
  });
});

describe('public API: filters and cursor paging', () => {
  test('multiple kinds, minSeverity, period, since', async () => {
    const {store, app} = setup({ATLAS_PUBLIC_SOURCES: 'power-outage'});
    const kinds = await getJson(app, '/api/v1/events?kinds=quake,power-outage');
    expect(kinds.body.items.length).toBe(2);
    const min = await getJson(app, '/api/v1/events?minSeverity=high');
    expect(min.body.items.map(i => i.kind).sort()).toEqual(['eew', 'quake']);
    const bad = await getJson(app, '/api/v1/events?kinds=quake,nope');
    expect(bad.res.status).toBe(400);
    const badMin = await getJson(app, '/api/v1/events?minSeverity=huge');
    expect(badMin.res.status).toBe(400);
    const future = await getJson(
      app,
      '/api/v1/events?from=2999-01-01&to=2999-01-02',
    );
    expect(future.body.items.length).toBe(0);
    const sincePast = await getJson(
      app,
      '/api/v1/events?since=2000-01-01T00:00:00Z',
    );
    expect(sincePast.body.total).toBe(3);
    const sinceFuture = await getJson(
      app,
      '/api/v1/events?since=2999-01-01T00:00:00Z',
    );
    expect(sinceFuture.body.total).toBe(0);
    store.close();
  });

  test('cursor paging is stable and offset stays compatible', async () => {
    const store = new Store(':memory:');
    for (let i = 0; i < 5; i++) {
      store.upsertEvent({
        sourceId: 'usgs',
        externalId: `c${i}`,
        kind: 'quake',
        title: `M5 ${i}`,
        occurredAt: `2026-12-1${i}T00:00:00Z`,
      });
    }
    const app = createApp({
      store,
      config: parseConfig({}),
      logger: silent,
    });
    const page1 = await getJson(app, '/api/v1/events?limit=2');
    expect(page1.body.items.map(i => i.title)).toEqual(['M5 4', 'M5 3']);
    expect(page1.body.nextCursor).toBeTruthy();
    const page2 = await getJson(
      app,
      `/api/v1/events?limit=2&cursor=${page1.body.nextCursor}`,
    );
    expect(page2.body.items.map(i => i.title)).toEqual(['M5 2', 'M5 1']);
    const page3 = await getJson(
      app,
      `/api/v1/events?limit=2&cursor=${page2.body.nextCursor}`,
    );
    expect(page3.body.items.map(i => i.title)).toEqual(['M5 0']);
    expect(page3.body.nextCursor).toBeNull();
    const offset = await getJson(app, '/api/v1/events?limit=2&offset=2');
    expect(offset.body.items.map(i => i.title)).toEqual(['M5 2', 'M5 1']);
    const badCursor = await getJson(app, '/api/v1/events?cursor=garbage!!');
    expect(badCursor.res.status).toBe(400);
    store.close();
  });
});

describe('SSE replay', () => {
  async function readUntil(
    reader: ReadableStreamDefaultReader<Uint8Array>,
    needle: string,
  ): Promise<string> {
    let text = '';
    const dec = new TextDecoder();
    for (let i = 0; i < 20 && !text.includes(needle); i++) {
      const {value, done} = await reader.read();
      if (done) break;
      text += dec.decode(value);
    }
    return text;
  }

  test('Last-Event-ID replays missed messages with ids', async () => {
    const {store, app} = setup();
    app.hub.publish('event', {n: 1});
    app.hub.publish('event', {n: 2});
    app.hub.publish('event', {n: 3});
    const res = await app.handle(
      new Request('http://x/api/v1/stream', {
        headers: {'Last-Event-ID': '1'},
      }),
    );
    const reader = res.body!.getReader();
    const text = await readUntil(reader, '"n":3');
    expect(text).toContain('id: 2');
    expect(text).toContain('id: 3');
    expect(text).not.toContain('"n":1');
    await reader.cancel();
    store.close();
  });

  test('large replay is delivered as the reader pulls', async () => {
    const {store, app} = setup({ATLAS_SSE_REPLAY_BUFFER: '1500'});
    for (let i = 0; i < 1000; i++) app.hub.publish('event', {n: i});
    const res = await app.handle(
      new Request('http://x/api/v1/stream', {
        headers: {'Last-Event-ID': '0'},
      }),
    );
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    try {
      while (!text.includes('"n":999')) {
        const {value, done} = await reader.read();
        if (done) break;
        text += decoder.decode(value, {stream: true});
      }
      expect(text.match(/^id:/gm)).toHaveLength(1000);
      expect(text).toContain('id: 1000');
    } finally {
      await reader.cancel();
      store.close();
    }
  });

  test('replay gap emits resync; invalid id is 400', async () => {
    const {store, app} = setup({ATLAS_SSE_REPLAY_BUFFER: '2'});
    for (let i = 0; i < 5; i++) app.hub.publish('event', {n: i});
    const res = await app.handle(
      new Request('http://x/api/v1/stream', {
        headers: {'Last-Event-ID': '1'},
      }),
    );
    const reader = res.body!.getReader();
    const text = await readUntil(reader, 'resync');
    expect(text).toContain('event: resync');
    await reader.cancel();
    const bad = await app.handle(
      new Request('http://x/api/v1/stream', {
        headers: {'Last-Event-ID': 'abc'},
      }),
    );
    expect(bad.status).toBe(400);
    store.close();
  });

  test('live burst over 1000 frames in one tick is delivered in order', async () => {
    /* ------------------
       取り込みの同期バーストで未読が100件を超えても切断されず、
       全件が順序どおり届くこと（互換API側と同じ滞留管理）。
       ------------------ */
    const {store, app} = setup();
    const res = await app.handle(new Request('http://x/api/v1/stream'));
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    let done = false;
    const pump = (async () => {
      for (;;) {
        const result = await reader.read();
        if (result.done) {
          done = true;
          break;
        }
        text += decoder.decode(result.value, {stream: true});
      }
    })();
    try {
      for (let i = 0; i < 500 && !text.includes('connected'); i++) {
        await new Promise(r => setTimeout(r, 10));
      }
      expect(text).toContain('connected');
      /*
       * ------------------
       * awaitを挟まない同期バーストで1,500件を発行する
       * ------------------
       */
      for (let i = 0; i < 1500; i++) app.hub.publish('event', {n: i});
      for (let i = 0; i < 500 && !text.includes('"n":1499'); i++) {
        await new Promise(r => setTimeout(r, 10));
      }
      expect(text).toContain('"n":1499');
      expect(done).toBe(false);
      expect(text.match(/^id:/gm)).toHaveLength(1500);
      expect(text.indexOf('"n":0')).toBeLessThan(text.indexOf('"n":777'));
      expect(text.indexOf('"n":777')).toBeLessThan(text.indexOf('"n":1499'));
      expect(app.hub.size).toBe(1);
    } finally {
      await reader.cancel();
      await pump;
      store.close();
    }
  });

  test('reader that stops reading is disconnected after the grace', async () => {
    const {store, app} = setup({}, {sseStallGraceMs: 30});
    const res = await app.handle(new Request('http://x/api/v1/stream'));
    const reader = res.body!.getReader();
    try {
      const first = await reader.read();
      expect(new TextDecoder().decode(first.value)).toContain('connected');
      expect(app.hub.size).toBe(1);
      /*
       * ------------------
       * ここから読まずに滞留だけを積む
       * ------------------
       */
      for (let i = 0; i < 150; i++) app.hub.publish('event', {n: i});
      /*
       * ------------------
       * 猶予を過ぎても排出が進まない接続は終了している
       * ------------------
       */
      for (let i = 0; i < 500 && app.hub.size !== 0; i++) {
        await new Promise(r => setTimeout(r, 10));
      }
      expect(app.hub.size).toBe(0);
      const readToEnd = (async () => {
        for (;;) {
          const {done} = await reader.read();
          if (done) return true;
        }
      })();
      const finished = await Promise.race([
        readToEnd,
        new Promise<boolean>(r => setTimeout(() => r(false), 5000)),
      ]);
      expect(finished).toBe(true);
    } finally {
      await reader.cancel().catch(() => undefined);
      store.close();
    }
  });
});

describe('cross-route incident dedup on the public surface', () => {
  test('one representative with public sources only; admin sees members', async () => {
    const {store, app} = setup();
    const base = {
      kind: 'quake' as never,
      magnitude: 6.0,
      latitude: 35.0,
      longitude: 140.0,
      occurredAt: '2026-12-12T00:00:00.000Z',
      severity: 'high' as never,
    };
    store.upsertEvent({
      ...base,
      sourceId: 'p2p',
      externalId: 'p1',
      title: '地震情報 千葉県 M6.0',
    } as never);
    store.upsertEvent({
      ...base,
      sourceId: 'usgs',
      externalId: 'us1',
      title: 'M 6.1 千葉県沖',
      magnitude: 6.1,
      occurredAt: '2026-12-12T00:00:06.000Z',
    } as never);
    // -----------------------------------------------------------
    // bmkgは既定で内部専用: 事象には加わるが、公開ソース一覧に
    // 現れてはならない。
    // -----------------------------------------------------------
    store.upsertEvent({
      ...base,
      sourceId: 'bmkg',
      externalId: 'bm1',
      title: 'M6.0 千葉県',
      occurredAt: '2026-12-12T00:00:09.000Z',
    } as never);

    const anon = await getJson(app, '/api/v1/events?kind=quake');
    const quakes = anon.body.items.filter(i => i.title.includes('千葉県'));
    expect(quakes.length).toBe(1);
    expect(quakes[0]!.source.displayName).toBe('P2P地震情報');
    const sourceNames = quakes[0]!.sources.map(s => s.displayName);
    expect(sourceNames).toContain('P2P地震情報');
    expect(sourceNames).toContain('米国地質調査所（USGS）');
    expect(sourceNames.join()).not.toContain('BMKG');
    expect(JSON.stringify(quakes[0]!)).not.toContain('bmkg');

    const admin = await getJson(app, '/api/v1/events?kind=quake', ADMIN);
    const members = admin.body.items.filter(i => i.title.includes('千葉県'));
    expect(members.length).toBe(3);
    const rep = members.find(i => i.incidentRepresentative)!;
    expect(rep.sourceId).toBe('p2p');
    expect(rep.incidentSources.map(s => s.sourceId).sort()).toEqual([
      'bmkg',
      'p2p',
      'usgs',
    ]);
    store.close();
  });
});
