import {describe, test} from 'node:test';
import {expect} from 'expect';
import {
  Store,
  createLogger,
  parseConfig,
} from '@atlas-earth-signal/earth-signal-core';
import {createApp} from './app.ts';

const silent = createLogger('test', () => {});

function setup(env: Record<string, string> = {}) {
  const store = new Store(':memory:');
  store.upsertEvent({
    sourceId: 'usgs',
    externalId: 'secret-ext-id',
    kind: 'quake',
    title: 'M6.0 X',
    magnitude: 6.0,
    region: 'X',
    metadata: {internal: true},
  });
  store.upsertEvent({
    sourceId: 'dummy',
    externalId: 'd1',
    kind: 'forecast',
    title: 'dummy event',
  });
  const app = createApp({store, config: parseConfig(env), logger: silent});
  return {store, app};
}

describe('server API', () => {
  test('healthz reveals nothing internal', async () => {
    const {app, store} = setup();
    const res = await app.handle(new Request('http://x/healthz'));
    expect(await res.json()).toEqual({status: 'ok'});
    store.close();
  });
  test('public DTO hides internal ids and internal-only sources', async () => {
    const {app, store} = setup();
    const res = await app.handle(new Request('http://x/api/v1/events'));
    const body = (await res.json()) as {items: Record<string, unknown>[]};
    expect(body.items.length).toBe(1);
    const item = body.items[0]!;
    expect(item.sourceId).toBeUndefined();
    expect(item.externalId).toBeUndefined();
    expect(item.fingerprint).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain('secret-ext-id');
    expect((item.source as {displayName: string}).displayName).toContain(
      'USGS',
    );
    store.close();
  });
  test('admin DTO requires token when configured', async () => {
    const {app, store} = setup({ATLAS_ADMIN_TOKEN: 't'.repeat(20)});
    const anon = await app.handle(new Request('http://x/api/v1/deliveries'));
    expect(anon.status).toBe(401);
    const admin = await app.handle(
      new Request('http://x/api/v1/events', {
        headers: {Authorization: `Bearer ${'t'.repeat(20)}`},
      }),
    );
    const body = (await admin.json()) as {items: Record<string, unknown>[]};
    expect(body.items.some(i => i.sourceId === 'usgs')).toBe(true);
    store.close();
  });
  test('delivery decisions endpoint is admin-only and exposes stats', async () => {
    const {app, store} = setup({ATLAS_ADMIN_TOKEN: 't'.repeat(20)});
    store.recordDecision({
      eventId: null,
      sourceId: 'mlit-road',
      kind: 'road-closure',
      transition: 'new',
      severity: 'medium',
      decision: 'aggregated',
    });
    const anon = await app.handle(
      new Request('http://x/api/v1/delivery-decisions'),
    );
    expect(anon.status).toBe(401);
    const admin = await app.handle(
      new Request('http://x/api/v1/delivery-decisions', {
        headers: {Authorization: `Bearer ${'t'.repeat(20)}`},
      }),
    );
    expect(admin.status).toBe(200);
    const body = (await admin.json()) as {
      items: {decision: string}[];
      stats: {decisions: Record<string, number>};
    };
    expect(body.items[0]?.decision).toBe('aggregated');
    expect(body.stats.decisions.aggregated).toBe(1);
    store.close();
  });
  test('delivery decisions support filters, paging, buckets, dry-run flag', async () => {
    const {app, store} = setup({ATLAS_ADMIN_TOKEN: 't'.repeat(20)});
    const headers = {Authorization: `Bearer ${'t'.repeat(20)}`};
    const job = store.enqueueDelivery({
      eventId: 'e1',
      channel: 'webhook',
      transition: 'new',
      payload: '{}',
      nextAttemptAt: new Date().toISOString(),
    });
    store.updateDelivery(job.id, {status: 'dry-run'});
    store.recordDecision({
      eventId: 'e1',
      sourceId: 'usgs',
      kind: 'quake',
      transition: 'new',
      severity: 'high',
      decision: 'immediate',
      jobId: job.id,
    });
    for (let i = 0; i < 3; i++) {
      store.recordDecision({
        eventId: null,
        sourceId: 'mlit-road',
        kind: 'road-closure',
        transition: 'new',
        severity: 'low',
        decision: 'aggregated',
      });
    }
    store.addDigestItem({
      bucketKey: 'mlit-road:road-closure',
      sourceId: 'mlit-road',
      kind: 'road-closure',
      eventId: 'e2',
      transition: 'new',
      severity: 'low',
      title: '通行止め',
      region: null,
      occurredAt: null,
      initialSync: true,
      windowEndsAt: new Date(Date.now() + 60_000).toISOString(),
    });

    const filtered = await app.handle(
      new Request(
        'http://x/api/v1/delivery-decisions?decision=aggregated&source=mlit-road&limit=2&offset=2',
        {headers},
      ),
    );
    expect(filtered.status).toBe(200);
    const fb = (await filtered.json()) as {
      items: unknown[];
      total: number;
      pendingBuckets: {
        sourceId: string;
        count: number;
        initialSyncCount: number;
      }[];
    };
    expect(fb.total).toBe(3);
    expect(fb.items).toHaveLength(1);
    expect(fb.pendingBuckets).toHaveLength(1);
    expect(fb.pendingBuckets[0]).toMatchObject({
      sourceId: 'mlit-road',
      count: 1,
      initialSyncCount: 1,
    });

    const imm = await app.handle(
      new Request('http://x/api/v1/delivery-decisions?decision=immediate', {
        headers,
      }),
    );
    const ib = (await imm.json()) as {
      items: {dryRun: boolean | null; jobStatus: string | null}[];
    };
    expect(ib.items[0]).toMatchObject({dryRun: true, jobStatus: 'dry-run'});

    const bad = await app.handle(
      new Request('http://x/api/v1/delivery-decisions?decision=nope', {
        headers,
      }),
    );
    expect(bad.status).toBe(400);
    store.close();
  });
  test('sources list shows implementation and health without errors publicly', async () => {
    const {app, store} = setup();
    const res = await app.handle(new Request('http://x/api/v1/sources'));
    const body = (await res.json()) as {items: Record<string, unknown>[]};
    // ------------------
    // dummy＋opt-in 8件は既定で公開非表示（内部ポリシー）
    // ------------------
    expect(body.items.length).toBe(19);
    expect(body.items.some(i => i.id === 'soramame')).toBe(false);
    expect(body.items.some(i => i.id === 'gdacs')).toBe(true);
    const usgs = body.items.find(i => i.id === 'usgs')!;
    expect(usgs.implementation).toBe('implemented');
    expect(usgs.lastError).toBeUndefined();
    const kawabou = body.items.find(i => i.id === 'kawabou')!;
    expect(kawabou.implementation).toBe('implemented');
    const gdacs = body.items.find(i => i.id === 'gdacs')!;
    expect(gdacs.implementation).toBe('implemented');
    expect(gdacs.health).toBe('unknown');
    expect(gdacs.visibility).toBe('public');
    store.close();
  });
  test('invalid severity is a validation error; unknown api route is 404', async () => {
    const {app, store} = setup();
    expect(
      (await app.handle(new Request('http://x/api/v1/events?severity=huge')))
        .status,
    ).toBe(400);
    expect((await app.handle(new Request('http://x/api/v1/nope'))).status).toBe(
      404,
    );
    store.close();
  });
  test('SSE stream connects and receives published events', async () => {
    const {app, store} = setup();
    const res = await app.handle(new Request('http://x/api/v1/stream'));
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const reader = res.body!.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toContain('connected');
    app.hub.publish('event', {transition: 'new'});
    const second = await reader.read();
    expect(new TextDecoder().decode(second.value)).toContain('transition');
    await reader.cancel();
    store.close();
  });
});

const ROLE_ENV = {
  ATLAS_ADMIN_TOKEN: 'a'.repeat(20),
  ATLAS_OPERATOR_TOKEN: 'o'.repeat(20),
  ATLAS_VIEWER_TOKEN: 'v'.repeat(20),
};
const asRole = (
  role: 'admin' | 'operator' | 'viewer' | 'anonymous' | 'bogus',
): Record<string, string> => {
  if (role === 'anonymous') return {};
  const token =
    role === 'bogus'
      ? 'z'.repeat(20)
      : ROLE_ENV[`ATLAS_${role.toUpperCase()}_TOKEN` as keyof typeof ROLE_ENV];
  return {Authorization: `Bearer ${token}`};
};

describe('RBAC permission table', () => {
  // ------------------------------------------------------------------
  // [method, path, body, ロール別期待値] — approve/reprocessは存在しないidを
  // 使うため、権限（401/403）を404と区別できる。
  // ------------------------------------------------------------------
  const table: [string, string, unknown, Record<string, number>][] = [
    [
      'GET',
      '/healthz',
      null,
      {anonymous: 200, viewer: 200, operator: 200, admin: 200},
    ],
    [
      'GET',
      '/api/v1/events',
      null,
      {anonymous: 200, viewer: 200, operator: 200, admin: 200},
    ],
    [
      'GET',
      '/api/v1/sources',
      null,
      {anonymous: 200, viewer: 200, operator: 200, admin: 200},
    ],
    [
      'GET',
      '/api/v1/archive',
      null,
      {anonymous: 200, viewer: 200, operator: 200, admin: 200},
    ],
    [
      'GET',
      '/api/v1/stream',
      null,
      {anonymous: 200, viewer: 200, operator: 200, admin: 200},
    ],
    [
      'GET',
      '/api/v1/deliveries',
      null,
      {anonymous: 401, viewer: 403, operator: 200, admin: 200},
    ],
    [
      'GET',
      '/api/v1/delivery-decisions',
      null,
      {anonymous: 401, viewer: 403, operator: 200, admin: 200},
    ],
    [
      'GET',
      '/api/v1/approvals',
      null,
      {anonymous: 401, viewer: 403, operator: 200, admin: 200},
    ],
    [
      'POST',
      '/api/v1/approvals/nope/approve',
      {},
      {anonymous: 401, viewer: 403, operator: 404, admin: 404},
    ],
    [
      'POST',
      '/api/v1/approvals/nope/reject',
      {},
      {anonymous: 401, viewer: 403, operator: 404, admin: 404},
    ],
    [
      'GET',
      '/api/v1/raw-payloads',
      null,
      {anonymous: 401, viewer: 403, operator: 200, admin: 200},
    ],
    [
      'POST',
      '/api/v1/raw-payloads/nope/reprocess',
      {},
      {anonymous: 401, viewer: 403, operator: 404, admin: 404},
    ],
    [
      'POST',
      '/api/v1/raw-payloads/nope/reprocess',
      {apply: true},
      {anonymous: 401, viewer: 403, operator: 403, admin: 404},
    ],
  ];
  test('role x endpoint matrix (401 vs 403 distinguished)', async () => {
    const {app, store} = setup(ROLE_ENV);
    for (const [method, path, body, expected] of table) {
      for (const role of [
        'anonymous',
        'viewer',
        'operator',
        'admin',
      ] as const) {
        const res = await app.handle(
          new Request(`http://x${path}`, {
            method,
            headers: {...asRole(role), 'Content-Type': 'application/json'},
            body: body === null ? undefined : JSON.stringify(body),
          }),
        );
        expect([method, path, role, res.status]).toEqual([
          method,
          path,
          role,
          expected[role]!,
        ]);
        await res.body?.cancel().catch(() => {});
      }
    }
    // ------------------
    // 不正トークン = 未認証であり、禁止ではない。
    // ------------------
    const bogus = await app.handle(
      new Request('http://x/api/v1/deliveries', {headers: asRole('bogus')}),
    );
    expect(bogus.status).toBe(401);
    store.close();
  });

  test('viewer gets admin DTOs (incl. internal sources); anonymous gets public DTOs', async () => {
    const {app, store} = setup(ROLE_ENV);
    const viewer = await app.handle(
      new Request('http://x/api/v1/events', {headers: asRole('viewer')}),
    );
    const vb = (await viewer.json()) as {items: Record<string, unknown>[]};
    // ------------------
    // viewer以上にはdummyも含まれる
    // ------------------
    expect(vb.items.length).toBe(2);
    expect(vb.items.some(i => i.sourceId === 'dummy')).toBe(true);
    const anon = await app.handle(new Request('http://x/api/v1/events'));
    const ab = (await anon.json()) as {items: Record<string, unknown>[]};
    expect(ab.items.length).toBe(1);
    expect(ab.items[0]?.sourceId).toBeUndefined();
    // ------------------
    // x-atlas-tokenも使える。
    // ------------------
    const viaHeader = await app.handle(
      new Request('http://x/api/v1/deliveries', {
        headers: {'x-atlas-token': ROLE_ENV.ATLAS_OPERATOR_TOKEN},
      }),
    );
    expect(viaHeader.status).toBe(200);
    store.close();
  });

  test('any single token configured disables loopback all-allow', async () => {
    const {app, store} = setup({ATLAS_VIEWER_TOKEN: 'v'.repeat(20)});
    expect(
      (await app.handle(new Request('http://x/api/v1/deliveries'))).status,
    ).toBe(401);
    expect(
      (
        await app.handle(
          new Request('http://x/api/v1/deliveries', {
            headers: asRole('viewer'),
          }),
        )
      ).status,
    ).toBe(403);
    store.close();
  });

  test('no tokens configured: loopback compat (admin, public DTO by default)', async () => {
    const {app, store} = setup();
    expect(
      (await app.handle(new Request('http://x/api/v1/deliveries'))).status,
    ).toBe(200);
    expect(
      (await app.handle(new Request('http://x/api/v1/approvals'))).status,
    ).toBe(200);
    const pub = await app.handle(new Request('http://x/api/v1/events'));
    const pb = (await pub.json()) as {items: Record<string, unknown>[]};
    expect(pb.items[0]?.sourceId).toBeUndefined();
    const adm = await app.handle(
      new Request('http://x/api/v1/events', {
        headers: {Authorization: 'Bearer anything'},
      }),
    );
    const ab = (await adm.json()) as {items: Record<string, unknown>[]};
    expect(ab.items.some(i => i.sourceId === 'usgs')).toBe(true);
    store.close();
  });
});

describe('approvals API', () => {
  function approvalSetup() {
    const store = new Store(':memory:');
    const {event} = store.upsertEvent({
      sourceId: 'usgs',
      externalId: 'e1',
      kind: 'quake',
      title: 'M6.0 X',
      magnitude: 6.0,
    });
    const approval = store.createApprovalRequest({
      event,
      transition: 'new',
      initialSync: false,
      ttlSec: 3600,
    });
    const released: string[] = [];
    const app = createApp({
      store,
      config: parseConfig(ROLE_ENV),
      logger: silent,
      onApprovalApproved: a => {
        released.push(a.id);
      },
    });
    return {store, app, approval, released};
  }

  test('list with event info, approve releases, double-approve is 409', async () => {
    const {store, app, approval, released} = approvalSetup();
    const list = await app.handle(
      new Request('http://x/api/v1/approvals?status=pending', {
        headers: asRole('operator'),
      }),
    );
    const lb = (await list.json()) as {
      items: {id: string; event: {title: string}}[];
      total: number;
    };
    expect(lb.total).toBe(1);
    expect(lb.items[0]?.event.title).toBe('M6.0 X');

    const ok = await app.handle(
      new Request(`http://x/api/v1/approvals/${approval.id}/approve`, {
        method: 'POST',
        headers: {...asRole('operator'), 'Content-Type': 'application/json'},
        body: JSON.stringify({note: '確認済み'}),
      }),
    );
    expect(ok.status).toBe(200);
    const ob = (await ok.json()) as {
      status: string;
      decidedByRole: string;
      note: string;
    };
    expect(ob).toMatchObject({
      status: 'approved',
      decidedByRole: 'operator',
      note: '確認済み',
    });
    expect(released).toEqual([approval.id]);

    const again = await app.handle(
      new Request(`http://x/api/v1/approvals/${approval.id}/approve`, {
        method: 'POST',
        headers: asRole('admin'),
        body: '{}',
      }),
    );
    expect(again.status).toBe(409);
    // ------------------
    // 2回解放されない
    // ------------------
    expect(released).toEqual([approval.id]);
    store.close();
  });

  test('reject discards without release; invalid params are 400', async () => {
    const {store, app, approval, released} = approvalSetup();
    const res = await app.handle(
      new Request(`http://x/api/v1/approvals/${approval.id}/reject`, {
        method: 'POST',
        headers: asRole('operator'),
        body: '{}',
      }),
    );
    expect(res.status).toBe(200);
    expect(released).toEqual([]);
    expect(store.getApproval(approval.id)?.status).toBe('rejected');
    expect(
      (
        await app.handle(
          new Request('http://x/api/v1/approvals?status=nope', {
            headers: asRole('operator'),
          }),
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await app.handle(
          new Request('http://x/api/v1/approvals?limit=0', {
            headers: asRole('operator'),
          }),
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await app.handle(
          new Request('http://x/api/v1/approvals?limit=abc', {
            headers: asRole('operator'),
          }),
        )
      ).status,
    ).toBe(400);
    store.close();
  });

  test('expired approval: list shows expired, approve is 409', async () => {
    const store = new Store(':memory:');
    const {event} = store.upsertEvent({
      sourceId: 'usgs',
      externalId: 'e1',
      kind: 'quake',
      title: 'M6.0 X',
      magnitude: 6.0,
    });
    const approval = store.createApprovalRequest(
      {event, transition: 'new', initialSync: false, ttlSec: 60},
      new Date('2026-12-12T00:00:00Z'),
    );
    const app = createApp({
      store,
      config: parseConfig(ROLE_ENV),
      logger: silent,
      now: () => new Date('2026-12-12T01:00:00Z'),
    });
    const res = await app.handle(
      new Request(`http://x/api/v1/approvals/${approval.id}/approve`, {
        method: 'POST',
        headers: asRole('operator'),
        body: '{}',
      }),
    );
    expect(res.status).toBe(409);
    expect(store.getApproval(approval.id)?.status).toBe('expired');
    store.close();
  });
});

describe('archive API', () => {
  test('anonymous public DTO + internal excluded; viewer admin DTO; filters', async () => {
    const {app, store} = setup(ROLE_ENV);
    const anon = await app.handle(new Request('http://x/api/v1/archive'));
    const ab = (await anon.json()) as {
      items: Record<string, unknown>[];
      total: number;
      limit: number;
      offset: number;
    };
    expect(ab.total).toBe(1);
    expect(ab.items[0]?.sourceId).toBeUndefined();
    expect(ab.limit).toBe(100);

    const viewer = await app.handle(
      new Request('http://x/api/v1/archive', {headers: asRole('viewer')}),
    );
    const vb = (await viewer.json()) as {
      items: Record<string, unknown>[];
      total: number;
    };
    expect(vb.total).toBe(2);
    expect(vb.items.some(i => i.sourceId === 'dummy')).toBe(true);

    const q = await app.handle(
      new Request('http://x/api/v1/archive?q=M6.0&kind=earthquake'),
    );
    expect(((await q.json()) as {total: number}).total).toBe(1);
    const none = await app.handle(
      new Request('http://x/api/v1/archive?from=2999-01-01T00:00:00Z'),
    );
    expect(((await none.json()) as {total: number}).total).toBe(0);
    store.close();
  });

  test('invalid archive params are 400', async () => {
    const {app, store} = setup(ROLE_ENV);
    for (const qs of [
      'kind=nope',
      'severity=huge',
      'status=nope',
      'from=not-a-date',
      'from=2026-12-13T00:00:00Z&to=2026-12-12T00:00:00Z',
      'limit=0',
      'limit=501',
      'limit=1.5',
      'offset=-1',
    ]) {
      const res = await app.handle(
        new Request(`http://x/api/v1/archive?${qs}`),
      );
      expect([qs, res.status]).toEqual([qs, 400]);
    }
    store.close();
  });
});

describe('raw payloads + reprocessing API', () => {
  const usgsBody = (title: string) =>
    JSON.stringify({
      features: [
        {
          id: 'usgs-1',
          properties: {title, place: 'X', mag: 6.0, time: 1765497600000},
          geometry: {coordinates: [140, 35, 10]},
        },
      ],
    });

  function rawSetup() {
    const store = new Store(':memory:');
    const transitions: string[] = [];
    const app = createApp({
      store,
      config: parseConfig(ROLE_ENV),
      logger: silent,
      onTransition: (event, transition) => {
        transitions.push(`${transition}:${event.title}`);
      },
    });
    return {store, app, transitions};
  }
  const post = (
    app: ReturnType<typeof createApp>,
    path: string,
    role: 'admin' | 'operator' | 'viewer',
    body: unknown,
  ) =>
    app.handle(
      new Request(`http://x${path}`, {
        method: 'POST',
        headers: {...asRole(role), 'Content-Type': 'application/json'},
        body: JSON.stringify(body),
      }),
    );

  test('list is metadata-only; dry-run predicts, apply upserts + fires transitions', async () => {
    const {store, app, transitions} = rawSetup();
    const id = store.saveRawPayload(
      'usgs',
      usgsBody('M6.0 X'),
      'application/json',
    );

    const list = await app.handle(
      new Request('http://x/api/v1/raw-payloads', {
        headers: asRole('operator'),
      }),
    );
    const lb = (await list.json()) as {
      items: Record<string, unknown>[];
      total: number;
    };
    expect(lb.total).toBe(1);
    expect(lb.items[0]).toMatchObject({id, sourceId: 'usgs'});
    // ------------------
    // 生本文なし
    // ------------------
    expect(JSON.stringify(lb)).not.toContain('features');

    const dry = await post(
      app,
      `/api/v1/raw-payloads/${id}/reprocess`,
      'operator',
      {},
    );
    expect(dry.status).toBe(200);
    const db = (await dry.json()) as {
      applied: boolean;
      total: number;
      counts: Record<string, number>;
      examples: {transition: string; title: string}[];
    };
    expect(db.applied).toBe(false);
    expect(db.counts.new).toBe(1);
    expect(db.examples[0]).toMatchObject({transition: 'new', title: 'M6.0 X'});
    // ------------------
    // dry-runは何も書かなかった
    // ------------------
    expect(store.listEvents().length).toBe(0);

    // ------------------
    // operatorはapplyできない。
    // ------------------
    expect(
      (
        await post(app, `/api/v1/raw-payloads/${id}/reprocess`, 'operator', {
          apply: true,
        })
      ).status,
    ).toBe(403);

    const applied = await post(
      app,
      `/api/v1/raw-payloads/${id}/reprocess`,
      'admin',
      {apply: true},
    );
    expect(applied.status).toBe(200);
    expect(
      ((await applied.json()) as {counts: Record<string, number>}).counts.new,
    ).toBe(1);
    expect(store.listEvents().length).toBe(1);
    expect(transitions).toEqual(['new:M6.0 X']);

    // ------------------
    // 同じペイロードの再処理は今やunchanged。タイトル変更で更新される。
    // ------------------
    const again = await post(
      app,
      `/api/v1/raw-payloads/${id}/reprocess`,
      'operator',
      {},
    );
    expect(
      ((await again.json()) as {counts: Record<string, number>}).counts
        .unchanged,
    ).toBe(1);
    const id2 = store.saveRawPayload(
      'usgs',
      usgsBody('M6.1 X'),
      'application/json',
    );
    const upd = await post(
      app,
      `/api/v1/raw-payloads/${id2}/reprocess`,
      'operator',
      {},
    );
    expect(
      ((await upd.json()) as {counts: Record<string, number>}).counts.updated,
    ).toBe(1);
    store.close();
  });

  test('parse failure and adapter-less (WS) sources are 422; bad body is 400', async () => {
    const {store, app} = rawSetup();
    const badId = store.saveRawPayload('usgs', 'not json{', 'application/json');
    const bad = await post(
      app,
      `/api/v1/raw-payloads/${badId}/reprocess`,
      'operator',
      {},
    );
    expect(bad.status).toBe(422);
    expect(JSON.stringify(await bad.json())).toContain('解析に失敗');

    const wsId = store.saveRawPayload('wolfx-ws', '{}', 'application/json');
    expect(
      (
        await post(
          app,
          `/api/v1/raw-payloads/${wsId}/reprocess`,
          'operator',
          {},
        )
      ).status,
    ).toBe(422);
    expect(
      (
        await post(app, `/api/v1/raw-payloads/${wsId}/reprocess`, 'operator', {
          apply: 'yes',
        })
      ).status,
    ).toBe(400);
    store.close();
  });
});

describe('delivery-decision SSE wiring', () => {
  test('store.onDecision publishes a public-safe payload to the hub', async () => {
    const {app, store} = setup(ROLE_ENV);
    // ------------------
    // main.tsの配線を写す。
    // ------------------
    const {sourceMeta} =
      await import('@atlas-earth-signal/earth-signal-ingest');
    store.onDecision = d => {
      const meta = sourceMeta(d.sourceId);
      app.hub.publish('delivery-decision', {
        decision: d.decision,
        source:
          meta && meta.publicVisibility === 'public'
            ? meta.displayName
            : '情報源不明',
        kind: d.kind,
        severity: d.severity,
        transition: d.transition,
        at: d.createdAt,
      });
    };
    const res = await app.handle(new Request('http://x/api/v1/stream'));
    const reader = res.body!.getReader();
    // ------------------
    // 接続済み
    // ------------------
    await reader.read();
    store.recordDecision({
      eventId: 'secret-event-id',
      sourceId: 'dummy',
      kind: 'forecast',
      transition: 'new',
      severity: 'info',
      decision: 'approval-pending',
      detail: 'approval secret-approval-id',
    });
    const frame = new TextDecoder().decode((await reader.read()).value);
    expect(frame).toContain('event: delivery-decision');
    expect(frame).toContain('approval-pending');
    // ------------------
    // 内部ソースはマスクされる
    // ------------------
    expect(frame).toContain('情報源不明');
    expect(frame).not.toContain('secret-event-id');
    expect(frame).not.toContain('secret-approval-id');
    expect(frame).not.toContain('dummy');
    await reader.cancel();
    store.close();
  });
  test('console-config exposes only public map settings', async () => {
    const {app, store} = setup({
      ATLAS_ADMIN_TOKEN: 't'.repeat(20),
      ATLAS_MAP_TILE_LAYER: 'osm',
    });
    const res = await app.handle(new Request('http://x/api/v1/console-config'));
    expect(res.status).toBe(200);
    const body = (await res.json()) as {map: Record<string, unknown>};
    expect(body.map).toEqual({
      tilesEnabled: true,
      defaultLayer: 'osm',
      customTileUrl: null,
      customAttribution: null,
      selfHosted: null,
    });
    expect(JSON.stringify(body)).not.toContain('t'.repeat(20));
    store.close();
  });
  test('console-geo exposes prefecture shapes for the display mode', async () => {
    const {app, store} = setup({});
    const res = await app.handle(new Request('http://x/api/v1/console-geo'));
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      prefectures: {name: string; label: number[]; rings: string}[];
      attribution: string;
    };
    expect(body.prefectures.length).toBe(47);
    expect(body.prefectures.map(p => p.name)).toContain('熊本県');
    expect(body.attribution).toContain('Natural Earth');
    store.close();
  });
});
