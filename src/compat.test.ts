/* 🧪 a2s互換APIコントラクトテスト */
/* 🚨 Webクライアントの検証（isA2sEvent、種別ごとの必須フィールド）を
   再現し、クライアントでイベントを黙って落とすDTO退行が
   ここで失敗するようにする。
 */
import {describe, test} from 'node:test';
import {expect} from 'expect';
import {mkdtempSync, writeFileSync} from 'node:fs';
import {gunzipSync} from 'node:zlib';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {
  Store,
  createLogger,
  parseConfig,
  type AtlasEvent,
  type EventInput,
} from '@atlas-earth-signal/earth-signal-core';
import {createApp} from './app.ts';
import {aggregateGroupOf, compatEventDto} from './compat-dto.ts';
import {DEFAULT_PUBLIC_POLICY} from './public-policy.ts';
import {FORECAST_CAPITALS} from './compat.ts';

const silent = createLogger('test', () => {});
const WEB_TOKEN = 'b'.repeat(24);
const AEGIS_TOKEN = 'a'.repeat(24);
const LIMITED_TOKEN = 'l'.repeat(24);
const NOW = new Date('2026-12-12T03:00:00.000Z');

/*
 * ✅ Webクライアント検証の再現
 */
function isA2sEvent(v: unknown): boolean {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const ev = v as Record<string, unknown>;
  if (typeof ev.key !== 'string' || ev.key === '') return false;
  const s = (k: string) => typeof ev[k] === 'string';
  const n = (k: string) => typeof ev[k] === 'number';
  const a = (k: string) => Array.isArray(ev[k]);
  const b = (k: string) => typeof ev[k] === 'boolean';
  switch (ev.kind) {
    case 'quake':
      return (
        s('time') &&
        s('hypocenter') &&
        n('maxScale') &&
        a('points') &&
        a('prefScales')
      );
    case 'eew':
      return s('originTime') && n('estScale') && b('isWarn') && b('cancel');
    case 'tsunami':
      return s('grade') && a('areas');
    case 'warning':
      return a('warnings') && n('maxSeverity');
    case 'typhoon':
      return s('time');
    case 'flood':
      return n('severity') && s('reportDatetime') && s('river');
    case 'sediment':
      return s('prefName') && s('cityName') && s('reportDatetime');
    case 'tornado':
      return a('areas') && s('reportDatetime');
    case 'record-rain':
      return s('office') && s('reportDatetime');
    case 'linear-rain':
      return s('title') && s('reportDatetime');
    case 'volcano':
      return s('volcanoName') && s('category') && s('reportDatetime');
    case 'river':
      return s('stationCode') && s('levelState') && s('observedAt');
    case 'dam':
      return s('damCode') && s('observedAt') && b('discharging');
    case 'heat':
      return s('areaName') && n('level') && s('reportDatetime');
    case 'evacuation':
      return s('prefName') && s('cityName') && a('districts') && b('official');
    case 'quake-advisory':
      return s('category') && s('title') && s('reportDatetime');
    case 'weather-info':
      return s('title') && s('category') && a('areas') && s('reportDatetime');
    case 'power-outage':
      return (
        s('utilityName') &&
        s('prefName') &&
        a('municipalities') &&
        (ev.status === 'ongoing' || ev.status === 'recovered')
      );
    case 'telecom-outage':
      return (
        ['docomo', 'rakuten', 'softbank'].includes(ev.carrier as string) &&
        s('carrierName') &&
        a('areas') &&
        ['degraded', 'down', 'recovered'].includes(ev.status as string)
      );
    case 'tide':
      return (
        s('stationCode') && s('stationName') && s('observedAt') && n('levelCm')
      );
    case 'lightning':
      return (
        s('prefCode') &&
        s('prefName') &&
        n('maxLevel') &&
        a('municipalities') &&
        b('released')
      );
    case 'fdma-report': {
      const damage = ev.damage as Record<string, unknown> | null;
      return (
        s('stem') &&
        s('title') &&
        n('reportNo') &&
        s('publishedAt') &&
        damage !== null &&
        Array.isArray(damage.prefectures) &&
        typeof damage.total === 'object' &&
        damage.total !== null &&
        a('hq')
      );
    }
    case 'marine-warning':
      return (
        s('category') && s('title') && a('warnings') && s('reportDatetime')
      );
    case 'marine-forecast':
      return s('title') && a('warnings') && s('reportDatetime');
    case 'forecast':
    case 'outlook':
      return s('category') && s('title') && s('reportDatetime');
    case 'road-closure':
      return (
        s('roadName') &&
        s('section') &&
        s('title') &&
        s('time') &&
        (ev.status === 'active' || ev.status === 'lifted')
      );
    default:
      return false;
  }
}
const WEB_KINDS = [
  'quake',
  'eew',
  'tsunami',
  'warning',
  'typhoon',
  'flood',
  'sediment',
  'tornado',
  'record-rain',
  'linear-rain',
  'volcano',
  'river',
  'dam',
  'heat',
  'evacuation',
  'quake-advisory',
  'weather-info',
  'power-outage',
  'telecom-outage',
  'tide',
  'lightning',
  'fdma-report',
  'marine-warning',
  'marine-forecast',
  'forecast',
  'outlook',
  'road-closure',
];

/*
 * 💡 種別ごとの種イベント
 */
function seedAll(store: Store): void {
  const at = (min: number) => new Date(NOW.getTime() - min * 60_000);
  const seeds: EventInput[] = [
    {
      sourceId: 'p2p',
      externalId: 'q1',
      kind: 'quake',
      title: '地震情報 千葉県北西部',
      region: '千葉県北西部',
      magnitude: 5.1,
      depthKm: 40,
      latitude: 35.6,
      longitude: 140.1,
      occurredAt: at(30).toISOString(),
      metadata: {maxScale: 40, issueType: 'DetailScale'},
    },
    {
      sourceId: 'wolfx-http',
      externalId: 'eew1',
      kind: 'eew',
      title: '緊急地震速報（警報）',
      region: '千葉県北西部',
      magnitude: 5.4,
      depthKm: 30,
      latitude: 35.6,
      longitude: 140.1,
      occurredAt: at(5).toISOString(),
      metadata: {
        maxIntensity: '5弱',
        isWarn: true,
        isFinal: false,
        isCancel: false,
        serial: 3,
        warnAreas: ['千葉県'],
        announcedAt: at(4).toISOString(),
      },
    },
    {
      sourceId: 'jma-xml',
      externalId: 'ts1',
      kind: 'tsunami',
      title: '津波注意報',
      region: '千葉県内房',
      occurredAt: at(20).toISOString(),
      metadata: {},
    },
    {
      sourceId: 'jma-xml',
      externalId: 'w1',
      kind: 'warning',
      title: '千葉県気象警報・注意報',
      region: '千葉県',
      body: '大雨警報',
      occurredAt: at(60).toISOString(),
      metadata: {phenomena: ['大雨警報', '雷注意報'], author: '銚子地方気象台'},
    },
    {
      sourceId: 'jma-xml',
      externalId: 'ty1',
      kind: 'typhoon',
      title: '台風第9号に関する情報',
      region: '日本の南',
      body: '台風第9号は北上しています',
      occurredAt: at(90).toISOString(),
      metadata: {},
    },
    {
      sourceId: 'jma-xml',
      externalId: 'fl1',
      kind: 'flood',
      title: '利根川洪水警報',
      region: '利根川',
      occurredAt: at(50).toISOString(),
      metadata: {author: '気象庁'},
    },
    {
      sourceId: 'jma-xml',
      externalId: 'se1',
      kind: 'sediment',
      title: '土砂災害警戒情報',
      region: '千葉市',
      occurredAt: at(45).toISOString(),
      metadata: {prefName: '千葉県', cityName: '千葉市'},
    },
    {
      sourceId: 'jma-xml',
      externalId: 'to1',
      kind: 'tornado',
      title: '竜巻注意情報',
      region: '千葉県',
      occurredAt: at(15).toISOString(),
      metadata: {detailAreas: ['千葉県北西部']},
    },
    {
      sourceId: 'jma-xml',
      externalId: 'rr1',
      kind: 'record-rain',
      title: '記録的短時間大雨情報',
      region: '千葉県',
      body: '千葉市付近で約100ミリ',
      occurredAt: at(25).toISOString(),
      metadata: {author: '銚子地方気象台'},
    },
    {
      sourceId: 'jma-xml',
      externalId: 'lr1',
      kind: 'linear-rain',
      title: '線状降水帯発生',
      region: '千葉県',
      occurredAt: at(35).toISOString(),
      metadata: {},
    },
    {
      sourceId: 'jma-xml',
      externalId: 'vo1',
      kind: 'volcano',
      title: '噴火警報 桜島',
      region: '桜島',
      latitude: 31.58,
      longitude: 130.66,
      occurredAt: at(70).toISOString(),
      metadata: {level: 3, volcanoLevelLabel: '入山規制'},
    },
    {
      sourceId: 'kawabou',
      externalId: 'kawabou-123',
      kind: 'river',
      title: '河川水位 千葉県 氾濫注意水位超過',
      region: '千葉県',
      occurredAt: at(10).toISOString(),
      metadata: {
        ovlvl: 20,
        state: '氾濫注意水位超過',
        stationCd: '123',
        levelM: 3.2,
      },
    },
    {
      sourceId: 'kawabou',
      externalId: 'kawabou-dam-456',
      kind: 'dam',
      title: 'ダム情報 千葉県 放流中',
      region: '千葉県',
      occurredAt: at(10).toISOString(),
      metadata: {
        damCode: '456',
        discharging: true,
        observedAt: at(10).toISOString(),
        storageRate: 80,
        inflow: 10,
        outflow: 12,
      },
    },
    {
      sourceId: 'wbgt',
      externalId: 'wbgt-120000',
      kind: 'heat',
      title: '熱中症警戒アラート 千葉県',
      region: '千葉県',
      occurredAt: at(120).toISOString(),
      metadata: {level: 1, maxWbgt: 33, areaCode: '120000'},
    },
    {
      sourceId: 'evac-portal',
      externalId: 'evac-12-千葉市',
      kind: 'evacuation',
      title: '避難情報 千葉市 レベル4',
      region: '千葉市',
      occurredAt: at(40).toISOString(),
      metadata: {
        prefecture: '千葉県',
        prefectureCode: '12',
        city: '千葉市',
        level: 4,
        official: true,
        districts: [{name: '中央区', category: '避難指示', level: 4}],
        totalHouseholds: 100,
        totalPeople: 250,
      },
    },
    {
      sourceId: 'jma-xml',
      externalId: 'qa1',
      kind: 'quake-advisory',
      title: '南海トラフ地震臨時情報（調査中）',
      occurredAt: at(80).toISOString(),
      metadata: {},
    },
    {
      sourceId: 'jma-xml',
      externalId: 'wi1',
      kind: 'weather-info',
      title: '千葉県気象情報',
      region: '千葉県',
      occurredAt: at(55).toISOString(),
      metadata: {},
    },
    {
      sourceId: 'power-outage',
      externalId: 'power-tepco-12-千葉市',
      kind: 'power-outage',
      title: '停電情報 東京電力 千葉市 約100戸',
      region: '千葉市',
      occurredAt: at(12).toISOString(),
      metadata: {
        company: 'tepco',
        companyName: '東京電力パワーグリッド',
        prefecture: '千葉県',
        prefectureCode: '12',
        municipality: '千葉市',
        households: 100,
        lessThan: false,
        districts: [],
        reportedAt: at(12).toISOString(),
      },
    },
    {
      sourceId: 'telecom-outage',
      externalId: 'telecom-docomo-関東',
      kind: 'telecom-outage',
      title: '通信障害 NTTドコモ 関東',
      region: '関東',
      occurredAt: at(18).toISOString(),
      metadata: {
        carrier: 'docomo',
        carrierName: 'NTTドコモ',
        areas: [{name: '関東', status: 'degraded'}],
        status: 'degraded',
      },
    },
    {
      sourceId: 'tide',
      externalId: 'tide-12-20261212',
      kind: 'tide',
      title: '潮位観測 千葉 150cm',
      region: '千葉',
      latitude: 35.6,
      longitude: 140.1,
      occurredAt: at(8).toISOString(),
      metadata: {
        stationCode: 12,
        levelCm: 150,
        departureCm: 20,
        maxLevelCm: 160,
        standardLevel4: 200,
        standardLevel5: 250,
      },
    },
    {
      sourceId: 'jma-nowcast',
      externalId: 'nowc-thns-x-1-2',
      kind: 'lightning',
      title: '雷活動度 雷あり',
      latitude: 35.68,
      longitude: 139.69,
      occurredAt: at(6).toISOString(),
      metadata: {level: 2, element: 'thns'},
    },
    {
      sourceId: 'fdma',
      externalId: 'fdma-report1',
      kind: 'fdma-report',
      title: '千葉県の地震 第2報',
      occurredAt: at(100).toISOString(),
      metadata: {
        reportNo: 2,
        stem: 'report1',
        publishedAt: at(100).toISOString(),
        damage: {
          prefectures: [{name: '千葉県', deaths: 0}],
          total: {name: '合計', deaths: 0},
        },
        hq: [],
      },
    },
    {
      sourceId: 'jma-xml',
      externalId: 'mw1',
      kind: 'marine-warning',
      title: '全般海上警報',
      region: '日本近海',
      occurredAt: at(65).toISOString(),
      metadata: {phenomena: ['海上強風警報']},
    },
    {
      sourceId: 'jma-xml',
      externalId: 'mf1',
      kind: 'marine-forecast',
      title: '海上予報',
      region: '日本近海',
      occurredAt: at(65).toISOString(),
      metadata: {},
    },
    {
      sourceId: 'jma',
      externalId: 'jma-forecast-130010',
      kind: 'forecast',
      title: '天気予報 東京地方',
      region: '東京地方',
      body: '晴れ',
      occurredAt: at(180).toISOString(),
      metadata: {},
    },
    {
      sourceId: 'jma-xml',
      externalId: 'ol1',
      kind: 'outlook',
      title: '早期注意情報',
      region: '千葉県',
      occurredAt: at(200).toISOString(),
      metadata: {},
    },
    {
      sourceId: 'mlit-road',
      externalId: 'mlit-関東-千葉県-国道1号-区間',
      kind: 'road-closure',
      title: '国道1号 区間 通行止（工事）',
      region: '千葉県',
      occurredAt: at(300).toISOString(),
      metadata: {
        prefecture: '千葉県',
        roadName: '国道1号',
        section: '区間',
        cause: '工事',
        source: 'mlit',
      },
    },
    {
      sourceId: 'p2p',
      externalId: 'uq1',
      kind: 'userquake',
      title: 'ユーザー地震感知情報',
      occurredAt: at(3).toISOString(),
      metadata: {count: 12},
    },
    {
      sourceId: 'jma-risk',
      externalId: 'hazard-risk-12',
      kind: 'hazard-risk',
      title: '危険度分布 千葉県 警戒',
      region: '千葉県',
      latitude: 35.6,
      longitude: 140.3,
      occurredAt: at(9).toISOString(),
      metadata: {
        prefCode: '12',
        prefName: '千葉県',
        maxLevel: 3,
        maxLevelName: '警戒',
        elements: {land: 3},
        tileCount: 5,
      },
    },
    {
      sourceId: 'soramame',
      externalId: 'soramame-1',
      kind: 'air-quality',
      title: 'PM2.5 千葉 40 µg/m3',
      region: '千葉市',
      occurredAt: at(70).toISOString(),
      metadata: {pm25: 40, stationCode: '1', station: '千葉'},
    },
    {
      sourceId: 'xroad',
      externalId: 'ta1',
      kind: 'traffic-anomaly',
      title: '交通異常',
      region: '千葉県',
      occurredAt: at(14).toISOString(),
      metadata: {},
    },
    {
      sourceId: 'nowphas',
      externalId: 'nowphas-1',
      kind: 'wave',
      title: '波浪観測 千葉 有義波高1.2m',
      region: '千葉',
      occurredAt: at(22).toISOString(),
      metadata: {
        stationCode: '1',
        stationName: '千葉',
        waveHeightM: 1.2,
        observedAt: at(22).toISOString(),
      },
    },
    {
      sourceId: 'gdacs',
      externalId: 'gdacs:EQ:1',
      kind: 'global-alert',
      title: '世界災害警報 地震',
      region: 'インドネシア',
      occurredAt: at(240).toISOString(),
      metadata: {eventType: 'EQ', alertLevel: 'Orange'},
    },
    {
      sourceId: 'jma-xml',
      externalId: 'ti1',
      kind: 'tide-info',
      title: '潮位情報',
      region: '千葉県',
      occurredAt: at(44).toISOString(),
      metadata: {},
    },
  ];
  seeds.forEach((seed, i) => {
    store.upsertEvent(seed, at(400 - i));
  });
}

/*
 * 🧪 テスト用アプリ
 */
function setup(
  extraEnv: Record<string, string> = {},
  deps: {
    fetchFn?: typeof fetch;
    now?: () => Date;
    sseStallGraceMs?: number;
  } = {},
) {
  const store = new Store(':memory:');
  const masterDir = mkdtempSync(join(tmpdir(), 'atlas-master-'));
  writeFileSync(
    join(masterDir, 'stations.json'),
    JSON.stringify({stations: [{addr: '千葉市', lat: 35.6, lon: 140.1}]}),
  );
  writeFileSync(
    join(masterDir, 'aegis-boundaries.json'),
    JSON.stringify({secret: true}),
  );
  const config = parseConfig({
    ATLAS_COMPAT_API: 'on',
    ATLAS_COMPAT_CLIENTS: 'web-client,aegis-bot,limited',
    ATLAS_COMPAT_TOKEN_WEB_CLIENT: WEB_TOKEN,
    ATLAS_COMPAT_TOKEN_AEGIS_BOT: AEGIS_TOKEN,
    ATLAS_COMPAT_TOKEN_LIMITED: LIMITED_TOKEN,
    ATLAS_COMPAT_EEW_AEGIS_BOT: 'full',
    ATLAS_COMPAT_SOURCES_AEGIS_BOT:
      'evac-portal,evac-yahoo,power-outage,telecom-outage,' +
      'mlit-road,soramame,nowphas,bmkg',
    ATLAS_COMPAT_MASTERS_AEGIS_BOT:
      'stations,station-prefs,tsunami-stations,tsunami-zones,' +
      'coastline,eew-polygons,volcanoes,rivers,amedas,' +
      'forecast-compare,municipalities,primary-areas,' +
      'municipality-polygons,prefectures,world-countries,' +
      'world-regions,taiwan-admin,marine-areas,aegis-boundaries',
    ATLAS_COMPAT_RATE_LIMIT_LIMITED: '2',
    ATLAS_MASTER_DIR: masterDir,
    ...extraEnv,
  });
  const app = createApp({
    store,
    config,
    logger: silent,
    now: deps.now ?? (() => NOW),
    fetchFn: deps.fetchFn,
    forecastPauseMs: 0,
    aggregateCoalesceMs: 20,
    sseStallGraceMs: deps.sseStallGraceMs,
  });
  return {store, app, masterDir};
}
function req(path: string, token?: string, init: RequestInit = {}): Request {
  return new Request(`http://x${path}`, {
    ...init,
    headers: {
      ...(token ? {Authorization: `Bearer ${token}`} : {}),
      ...(init.headers ?? {}),
    },
  });
}
async function eventsOf(
  app: ReturnType<typeof createApp>,
  path: string,
  token: string,
): Promise<Record<string, unknown>[]> {
  const res = await app.handle(req(path, token));
  expect(res.status).toBe(200);
  const body = (await res.json()) as {events: Record<string, unknown>[]};
  return body.events;
}

/*
 * 🗺️ タイル集約の都道府県判定
 */
describe('compat tile aggregation prefecture', () => {
  /* 🗺️ キキクル／雷ナウキャストのタイルはzoom 8（Webメルカトル）。
     イベント座標はタイル中心で、九州南方海上のタイルは中心が
     海上のため中心判定では都道府県が決まらない。
   */
  function tileEvent(
    x: number,
    y: number,
    overrides: Partial<AtlasEvent> = {},
  ): AtlasEvent {
    const n = 2 ** 8;
    return {
      id: `tile-${x}-${y}`,
      fingerprint: `tile-${x}-${y}`,
      contentHash: `tile-${x}-${y}`,
      status: 'active',
      firstSeenAt: NOW.toISOString(),
      lastSeenAt: NOW.toISOString(),
      sourceId: 'jma-risk',
      externalId: `risk-land-frame-${x}-${y}`,
      kind: 'sediment',
      title: 'キキクル 土砂災害 注意',
      body: null,
      region: null,
      severity: 'low',
      state: 'active',
      magnitude: null,
      depthKm: null,
      latitude:
        (Math.atan(Math.sinh(Math.PI - (2 * Math.PI * (y + 0.5)) / n)) * 180) /
        Math.PI,
      longitude: ((x + 0.5) / n) * 360 - 180,
      occurredAt: NOW.toISOString(),
      expiresAt: null,
      metadata: {level: 2, element: 'land', tile: {x, y, zoom: 8}},
      ...overrides,
    };
  }

  test('sea-centred tiles resolve from land inside the tile', () => {
    // 💡 奄美諸島等を含む3枚は範囲内の陸地で鹿児島県になる。
    for (const [x, y] of [
      [219, 106],
      [220, 105],
      [220, 106],
    ] as const) {
      expect(aggregateGroupOf(tileEvent(x, y))).toBe('sediment-tile:鹿児島県');
    }
    // 🗺️ 同じタイル判定は洪水・雷の集約単位にも効く。
    expect(
      aggregateGroupOf(
        tileEvent(220, 106, {
          kind: 'flood',
          metadata: {
            level: 2,
            element: 'inund',
            tile: {x: 220, y: 106, zoom: 8},
          },
        }),
      ),
    ).toBe('flood-tile:鹿児島県:inund');
    expect(
      aggregateGroupOf(
        tileEvent(219, 106, {
          sourceId: 'jma-nowcast',
          kind: 'lightning',
          metadata: {
            level: 2,
            element: 'thns',
            tile: {x: 219, y: 106, zoom: 8},
          },
        }),
      ),
    ).toBe('lightning:鹿児島県');
  });

  test('tile without land stays unknown', () => {
    // 💡 奄美諸島の西隣は範囲内にも陸地が無く、不明のまま。
    expect(aggregateGroupOf(tileEvent(218, 106))).toBe('sediment-tile:不明');
  });

  test('centre-resolved prefecture is not overridden by tile land', () => {
    // 📄 中心で決まる既存の帰属は範囲判定で上書きしない。
    expect(
      aggregateGroupOf(
        tileEvent(220, 106, {latitude: 35.68, longitude: 139.69}),
      ),
    ).toBe('sediment-tile:東京都');
  });
});

describe('compat DTO contract', () => {
  test('all 27 web-client kinds pass client validation; envelope complete', async () => {
    const {store, app} = setup();
    seedAll(store);
    const events = await eventsOf(app, '/v1/events?limit=20000', AEGIS_TOKEN);
    const byKind = new Map(events.map(e => [e.kind as string, e]));
    for (const kind of WEB_KINDS) {
      const event = byKind.get(kind);
      expect({kind, defined: event !== undefined}).toEqual({
        kind,
        defined: true,
      });
      expect({kind, valid: isA2sEvent(event)}).toEqual({kind, valid: true});
    }
    for (const event of events) {
      expect(typeof event.key).toBe('string');
      expect(String(event.updatedAt)).toMatch(
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
      );
      if (['river', 'dam', 'tide'].includes(String(event.kind))) {
        /*
         * 💡 スナップショットは痩身封筒（全量シード対策）
         */
        expect(event.id).toBeUndefined();
        expect(event.receivedAt).toBeUndefined();
        expect(event.sources).toBeUndefined();
        expect(event.body).toBeUndefined();
        expect(event.title).toBeUndefined();
      } else {
        expect(typeof event.id).toBe('string');
        expect(typeof event.source).toBe('string');
        expect(Array.isArray(event.sources)).toBe(true);
        expect(typeof event.receivedAt).toBe('string');
      }
    }
    const quake = byKind.get('quake')!;
    expect(quake.time).toMatch(/^\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}:\d{2}$/);
    expect(quake.maxScale).toBe(40);
    const eew = byKind.get('eew')!;
    expect(eew.estScale).toBe(45);
    expect(eew.estMagnitude).toBe(5.4);
    store.close();
  });

  test('key stable, updatedAt advances only on change', async () => {
    const {store, app} = setup();
    const input: EventInput = {
      sourceId: 'usgs',
      externalId: 'stable1',
      kind: 'quake',
      title: 'M5.0 X',
      region: 'X',
      magnitude: 5,
      occurredAt: NOW.toISOString(),
      metadata: {},
    };
    store.upsertEvent(input, NOW);
    const first = (await eventsOf(app, '/v1/events?kind=quake', WEB_TOKEN))[0]!;
    store.upsertEvent(input, new Date(NOW.getTime() + 60_000));
    const repolled = (
      await eventsOf(app, '/v1/events?kind=quake', WEB_TOKEN)
    )[0]!;
    expect(repolled.key).toBe(first.key);
    expect(repolled.updatedAt).toBe(first.updatedAt);
    store.upsertEvent(
      {...input, title: 'M5.2 X', magnitude: 5.2},
      new Date(NOW.getTime() + 120_000),
    );
    const updated = (
      await eventsOf(app, '/v1/events?kind=quake', WEB_TOKEN)
    )[0]!;
    expect(updated.key).toBe(first.key);
    expect(String(updated.updatedAt) > String(first.updatedAt)).toBe(true);
    store.close();
  });

  test('events paging: kind/source/since/limit clamp/cursor', async () => {
    const {store, app} = setup();
    seedAll(store);
    const page1 = await app.handle(req('/v1/events?limit=5', AEGIS_TOKEN));
    const body1 = (await page1.json()) as {
      events: Record<string, unknown>[];
      nextCursor: string | null;
      truncated: boolean;
    };
    expect(body1.events.length).toBe(5);
    expect(body1.truncated).toBe(true);
    const times = body1.events.map(e => String(e.updatedAt));
    expect([...times].sort().reverse()).toEqual(times);
    expect(body1.nextCursor).not.toBeNull();
    const page2 = await eventsOf(
      app,
      `/v1/events?limit=5&cursor=${encodeURIComponent(body1.nextCursor!)}`,
      AEGIS_TOKEN,
    );
    expect(page2.length).toBeGreaterThan(0);
    const keys1 = new Set(body1.events.map(e => e.key));
    for (const event of page2) expect(keys1.has(event.key)).toBe(false);
    const clamped = await eventsOf(
      app,
      '/v1/events?kind=river&limit=999999',
      AEGIS_TOKEN,
    );
    expect(clamped.length).toBe(1);
    const since = await eventsOf(
      app,
      `/v1/events?since=${encodeURIComponent(NOW.toISOString())}`,
      AEGIS_TOKEN,
    );
    expect(since.length).toBe(0);
    // 🕐 タイムゾーン無し since は日本時間として解釈される
    // （NOW のJST表記でも同じ結果）。
    const naiveJst = new Date(NOW.getTime() + 9 * 3600_000)
      .toISOString()
      .slice(0, 19);
    const sinceNaive = await eventsOf(
      app,
      `/v1/events?since=${encodeURIComponent(naiveJst)}`,
      AEGIS_TOKEN,
    );
    expect(sinceNaive.length).toBe(0);
    const bySource = await eventsOf(app, '/v1/events?source=p2p', AEGIS_TOKEN);
    expect(bySource.every(e => e.source === 'p2p')).toBe(true);
    const hiddenSource = await eventsOf(
      app,
      '/v1/events?source=power-outage',
      WEB_TOKEN,
    );
    expect(hiddenSource.length).toBe(0);
    const bad = await app.handle(req('/v1/events?kind=nope', WEB_TOKEN));
    expect(bad.status).toBe(400);
    store.close();
  });
});

describe('compat auth, policy, EEW', () => {
  test('disabled by default; health and auth when enabled', async () => {
    const store = new Store(':memory:');
    const off = createApp({
      store,
      config: parseConfig({}),
      logger: silent,
    });
    expect((await off.handle(req('/v1/events', WEB_TOKEN))).status).toBe(404);
    expect((await off.handle(req('/health'))).status).toBe(404);
    store.close();

    const {store: store2, app} = setup();
    const health = await app.handle(req('/health'));
    expect(health.status).toBe(200);
    expect(((await health.json()) as {ok: boolean}).ok).toBe(true);
    expect((await app.handle(req('/v1/events'))).status).toBe(401);
    expect((await app.handle(req('/v1/events', 'x'.repeat(24)))).status).toBe(
      401,
    );
    expect(
      (await app.handle(req('/v1/events', WEB_TOKEN, {method: 'POST'}))).status,
    ).toBe(405);
    store2.close();
  });

  test('per-client rate limit', async () => {
    const {store, app} = setup();
    expect((await app.handle(req('/v1/status', LIMITED_TOKEN))).status).toBe(
      200,
    );
    expect((await app.handle(req('/v1/status', LIMITED_TOKEN))).status).toBe(
      200,
    );
    const third = await app.handle(req('/v1/status', LIMITED_TOKEN));
    expect(third.status).toBe(429);
    expect(third.headers.get('retry-after')).not.toBeNull();
    expect((await app.handle(req('/v1/status', WEB_TOKEN))).status).toBe(200);
    store.close();
  });

  test('internal sources hidden unless granted to the client', async () => {
    const {store, app} = setup();
    seedAll(store);
    const web = await eventsOf(app, '/v1/events?limit=20000', WEB_TOKEN);
    const webKinds = new Set(web.map(e => e.kind));
    for (const kind of [
      'power-outage',
      'telecom-outage',
      'evacuation',
      'road-closure',
      'air-quality',
      'wave',
    ]) {
      expect({kind, present: webKinds.has(kind)}).toEqual({
        kind,
        present: false,
      });
    }
    const aegis = await eventsOf(app, '/v1/events?limit=20000', AEGIS_TOKEN);
    expect(aegis.some(e => e.kind === 'power-outage')).toBe(true);
    const status = (await (
      await app.handle(req('/v1/status', WEB_TOKEN))
    ).json()) as {
      sources: Record<string, unknown>;
      counts: Record<string, number>;
      eewDelivery: boolean;
    };
    expect(status.sources['power-outage']).toBeUndefined();
    expect(status.sources.p2p).toBeDefined();
    expect(status.counts['power-outage']).toBe(0);
    expect(status.counts.river).toBe(1);
    /* 💡 一般RESTはスナップショット（river/dam/tide）を含まないが、
       counts は種別ごとの現在件数を返す。
     */
    expect(webKinds.has('river')).toBe(false);
    expect(webKinds.has('dam')).toBe(false);
    expect(webKinds.has('tide')).toBe(false);
    expect(status.counts.total).toBe(web.length + 3);
    expect(status.eewDelivery).toBe(true);
    store.close();
  });

  test('EEW summary by default, full only when granted, off hides', async () => {
    const {store, app} = setup();
    seedAll(store);
    const summary = (await eventsOf(app, '/v1/events?kind=eew', WEB_TOKEN))[0]!;
    expect(isA2sEvent(summary)).toBe(true);
    expect(summary.estMagnitude).toBeNull();
    expect(summary.lat).toBeNull();
    expect(summary.eventId).toBeNull();
    expect(JSON.stringify(summary)).not.toContain('eew1');
    const full = (await eventsOf(app, '/v1/events?kind=eew', AEGIS_TOKEN))[0]!;
    expect(full.estMagnitude).toBe(5.4);
    expect(full.lat).toBe(35.6);
    store.close();

    const offSetup = setup({ATLAS_COMPAT_EEW_WEB_CLIENT: 'off'});
    seedAll(offSetup.store);
    expect(
      (await eventsOf(offSetup.app, '/v1/events?kind=eew', WEB_TOKEN)).length,
    ).toBe(0);
    const status = (await (
      await offSetup.app.handle(req('/v1/status', WEB_TOKEN))
    ).json()) as {
      eewDelivery: boolean;
      counts: Record<string, number>;
    };
    expect(status.eewDelivery).toBe(false);
    expect(status.counts.eew).toBe(0);
    offSetup.store.close();
  });

  /* 🌋 互換APIのEEW summary契約（docs/compat-api.md「EEW summary
     契約」）を固定する。対象都道府県・予想最大震度・震源地名・
     発生時刻と警報／予報／取消／最終報の区分は表示用として出し、
     詳細（推定規模・深さ・座標・報数・上流イベントID・区域別震度・
     到達予想・長周期予報・本文）はキー自体は互換形のまま値が
     null／空で、元の値がどこにも漏れない。
   */
  test('EEW summary contract: display fields only, detail values never leak', async () => {
    const {store, app} = setup({ATLAS_ADMIN_TOKEN: 'm'.repeat(24)});
    store.upsertEvent(
      {
        sourceId: 'wolfx-http',
        externalId: 'eew-detail-secret-id',
        kind: 'eew',
        title: '緊急地震速報（警報）M9.9',
        body: '詳細本文マーカー',
        region: '千葉県北西部',
        magnitude: 9.9,
        depthKm: 99,
        latitude: 35.6,
        longitude: 140.1,
        occurredAt: new Date(NOW.getTime() - 5 * 60_000).toISOString(),
        metadata: {
          maxIntensity: '5弱',
          isWarn: true,
          isFinal: false,
          isCancel: false,
          isAssumption: true,
          serial: 7,
          eventId: 'upstream-event-secret-id',
          warnAreas: ['千葉県', '茨城県'],
          announcedAt: new Date(NOW.getTime() - 4 * 60_000).toISOString(),
          areaScales: [
            {
              pref: '千葉県',
              name: '千葉県北西部マーカー',
              scale: 45,
              scaleTo: 50,
              lgFrom: 1,
              lgTo: 2,
            },
          ],
          areaArrivals: [{pref: '千葉県', arrivalTime: NOW.toISOString()}],
          lgForecast: {marker: 'lg-secret-marker'},
        },
      },
      NOW,
    );
    const summary = (await eventsOf(app, '/v1/events?kind=eew', WEB_TOKEN))[0]!;
    // 💡 契約キー集合そのものを固定する（追加・削除は契約変更）。
    expect(Object.keys(summary).sort()).toEqual(
      [
        'areaArrivals',
        'areaScales',
        'body',
        'cancel',
        'depthKm',
        'estMagnitude',
        'estScale',
        'eventId',
        'hypocenter',
        'id',
        'isAssumption',
        'isFinal',
        'isWarn',
        'key',
        'kind',
        'lat',
        'lgForecast',
        'lon',
        'magnitude',
        'originTime',
        'prefs',
        'receivedAt',
        'region',
        'serial',
        'severity',
        'source',
        'sources',
        'status',
        'time',
        'title',
        'updatedAt',
      ].sort(),
    );
    // 💡 表示用として出す範囲: 対象都道府県・予想最大震度・震源地名・
    // 発生／発表時刻・区分。
    expect(summary.prefs).toEqual(['千葉県', '茨城県']);
    expect(summary.estScale).toBe(45);
    expect(summary.hypocenter).toBe('千葉県北西部');
    expect(summary.region).toBe('千葉県北西部');
    expect(summary.title).toBe('緊急地震速報 千葉県北西部');
    expect(summary.originTime).toMatch(
      /^\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}:\d{2}$/,
    );
    expect(summary.time).toMatch(/^\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}:\d{2}$/);
    expect(summary.isWarn).toBe(true);
    expect(summary.cancel).toBe(false);
    expect(summary.isFinal).toBe(false);
    expect(summary.isAssumption).toBe(true);
    // 🔐 詳細キーは互換形のまま null／空で、元の値は漏れない。
    for (const key of [
      'body',
      'magnitude',
      'depthKm',
      'lat',
      'lon',
      'estMagnitude',
      'serial',
      'eventId',
      'lgForecast',
    ]) {
      expect([key, summary[key]]).toEqual([key, null]);
    }
    expect(summary.areaScales).toEqual([]);
    expect(summary.areaArrivals).toEqual([]);
    const serialized = JSON.stringify(summary);
    for (const marker of [
      'eew-detail-secret-id',
      'upstream-event-secret-id',
      '詳細本文マーカー',
      '千葉県北西部マーカー',
      'lg-secret-marker',
      '9.9',
    ]) {
      expect(serialized).not.toContain(marker);
    }
    // 💡 key はハッシュ化され、上流イベントIDを含まない。
    expect(String(summary.key)).toMatch(/^eew:[0-9a-f]{32}$/);

    /* 💡 公開面 summary との違い: 公開面は対象都道府県・予想最大
       震度を出さず（warnAreas 空・prefs/estScale キー自体なし）、
       互換 summary だけが契約として出す。
     */
    const publicRes = await app.handle(req('/api/v1/events?kind=eew'));
    expect(publicRes.status).toBe(200);
    const publicBody = (await publicRes.json()) as {
      items: Record<string, unknown>[];
    };
    const publicItem = publicBody.items[0]!;
    expect(publicItem.warnAreas).toEqual([]);
    expect(publicItem.areaScales).toEqual([]);
    expect(publicItem.eewSerial).toBeNull();
    expect(publicItem.prefs).toBeUndefined();
    expect(publicItem.estScale).toBeUndefined();
    expect(publicItem.hypocenter).toBeUndefined();
    expect(publicItem.originTime).toBeUndefined();
    expect(publicItem.eewState).toBe('warning');
    store.close();
  });

  test('EEW summary cancel/final report keeps display fields, hides detail', async () => {
    const {store, app} = setup();
    store.upsertEvent(
      {
        sourceId: 'wolfx-http',
        externalId: 'eew-cancel-secret-id',
        kind: 'eew',
        title: '緊急地震速報（取消）',
        body: '取消詳細マーカー',
        region: '千葉県北西部',
        magnitude: 5.4,
        depthKm: 30,
        latitude: 35.6,
        longitude: 140.1,
        occurredAt: new Date(NOW.getTime() - 5 * 60_000).toISOString(),
        metadata: {
          maxIntensity: '5弱',
          isWarn: true,
          isFinal: true,
          isCancel: true,
          serial: 8,
          eventId: 'upstream-cancel-secret-id',
          warnAreas: ['千葉県'],
          announcedAt: NOW.toISOString(),
          areaScales: [{pref: '千葉県', name: '取消区域マーカー', scale: 45}],
        },
      },
      NOW,
    );
    /* 💡 取消報は解決済みになり REST 現在集合には残らない。
       取消は SSE ライブフレーム（同じDTO）で届く契約。
     */
    expect((await eventsOf(app, '/v1/events?kind=eew', WEB_TOKEN)).length).toBe(
      0,
    );
    const stored = store.listEvents({limit: 10}).find(e => e.kind === 'eew')!;
    const summary = compatEventDto(
      stored,
      {
        name: 'web-client',
        eewMode: 'summary',
        sources: [],
        masters: null,
        rateLimitPerMin: 60,
        anonymous: false,
      },
      DEFAULT_PUBLIC_POLICY,
      {live: true},
    )!;
    // 💡 取消報でも区分と表示用フィールドは残る（取消を伝え損ねない）。
    expect(summary.cancel).toBe(true);
    expect(summary.isFinal).toBe(true);
    expect(summary.isWarn).toBe(true);
    expect(summary.prefs).toEqual(['千葉県']);
    expect(summary.estScale).toBe(45);
    expect(summary.hypocenter).toBe('千葉県北西部');
    expect(summary.body).toBeNull();
    expect(summary.serial).toBeNull();
    expect(summary.eventId).toBeNull();
    expect(summary.areaScales).toEqual([]);
    const serialized = JSON.stringify(summary);
    expect(serialized).not.toContain('eew-cancel-secret-id');
    expect(serialized).not.toContain('upstream-cancel-secret-id');
    expect(serialized).not.toContain('取消詳細マーカー');
    expect(serialized).not.toContain('取消区域マーカー');
    store.close();
  });

  test('EEW summary forecast prefs fall back to area prefectures only', async () => {
    const {store, app} = setup();
    store.upsertEvent(
      {
        sourceId: 'wolfx-http',
        externalId: 'eew-forecast-1',
        kind: 'eew',
        title: '緊急地震速報（予報）',
        region: '千葉県北西部',
        occurredAt: NOW.toISOString(),
        metadata: {
          maxIntensity: '4',
          isWarn: false,
          isFinal: false,
          isCancel: false,
          warnAreas: [],
          areaScales: [
            {pref: '千葉県', name: '予報区域マーカー', scale: 40},
            {pref: '茨城県', name: '茨城県南部', scale: 30},
            {pref: '千葉県', name: '千葉県南部', scale: 30},
          ],
        },
      },
      NOW,
    );
    const summary = (await eventsOf(app, '/v1/events?kind=eew', WEB_TOKEN))[0]!;
    // 💡 警報対象が空の予報級では予想区域の都道府県名だけを出す。
    expect(summary.prefs).toEqual(['千葉県', '茨城県']);
    expect(summary.isWarn).toBe(false);
    expect(summary.areaScales).toEqual([]);
    expect(JSON.stringify(summary)).not.toContain('予報区域マーカー');
    store.close();
  });

  test('anonymous opt-in sees public sources and summary EEW only', async () => {
    const {store, app} = setup({
      ATLAS_COMPAT_ALLOW_ANONYMOUS: 'on',
    });
    seedAll(store);
    const events = await eventsOf(app, '/v1/events?limit=20000', '');
    expect(events.some(e => e.kind === 'power-outage')).toBe(false);
    const eew = events.find(e => e.kind === 'eew')!;
    expect(eew.estMagnitude).toBeNull();
    store.close();
  });
});

/*
 * 🖼️ 互換API速報カード画像
 */
describe('compat event image', () => {
  test('認証必須で、見えるイベントのSVGを返す', async () => {
    const {store, app} = setup();
    seedAll(store);
    const events = await eventsOf(app, '/v1/events?kind=quake', AEGIS_TOKEN);
    const id = String(events[0]!.id);
    const noAuth = await app.handle(req(`/v1/events/${id}/image.svg`));
    expect(noAuth.status).toBe(401);
    const res = await app.handle(
      req(`/v1/events/${id}/image.svg`, AEGIS_TOKEN),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('image/svg+xml');
    const svg = await res.text();
    expect(svg).toContain('<svg');
    expect(svg).toContain('千葉県北西部');
  });

  test('見えないソースと未知idは404、EEW summaryはマスクされる', async () => {
    const {store, app} = setup();
    seedAll(store);
    const unknown = await app.handle(
      req('/v1/events/no-such-id/image.svg', AEGIS_TOKEN),
    );
    expect(unknown.status).toBe(404);
    /*
     * 💡 避難（opt-in）はweb-clientに見えない
     */
    const evac = await eventsOf(app, '/v1/events?kind=evacuation', AEGIS_TOKEN);
    if (evac.length) {
      const res = await app.handle(
        req(`/v1/events/${String(evac[0]!.id)}/image.svg`, WEB_TOKEN),
      );
      expect(res.status).toBe(404);
    }
    /*
     * 🌋 EEWはweb-client（summary）で規模・座標が出ない
     */
    const eews = await eventsOf(app, '/v1/events?kind=eew', AEGIS_TOKEN);
    const res = await app.handle(
      req(`/v1/events/${String(eews[0]!.id)}/image.svg`, WEB_TOKEN),
    );
    expect(res.status).toBe(200);
    const svg = await res.text();
    expect(svg).not.toContain('M5.4');
  });

  test('集約停電が全て復旧済みなら復旧カードを返す', async () => {
    const {store, app} = setup();
    const seeded = store.upsertEvent(
      {
        sourceId: 'power-outage',
        externalId: 'kansai-wakayama-hashimoto',
        kind: 'power-outage',
        title: '停電情報 関西電力 和歌山県橋本市 約10軒',
        body: '和歌山県橋本市で約10軒が停電しています。',
        region: '和歌山県橋本市',
        occurredAt: NOW.toISOString(),
        state: 'resolved',
        metadata: {
          company: 'kansai',
          companyName: '関西電力',
          prefecture: '和歌山県',
          municipality: '橋本市',
          households: 10,
        },
      },
      NOW,
    );
    const res = await app.handle(
      req(`/v1/events/${seeded.event.id}/image.svg`, AEGIS_TOKEN),
    );
    expect(res.status).toBe(200);
    const svg = await res.text();
    expect(svg).toContain('停電復旧');
    expect(svg).toContain('和歌山県の停電は復旧しました');
    expect(svg).toContain('0戸');
    expect(svg).not.toContain('10戸');
    expect(svg).not.toContain('停電しています');
    store.close();
  });

  test('集約停電カードの戸数は市区町村ごとに最新だけを数える', async () => {
    const {store, app} = setup();
    const seed = (
      externalId: string,
      municipality: string,
      households: number,
      at: Date,
      state?: 'resolved',
    ) =>
      store.upsertEvent(
        {
          sourceId: 'power-outage',
          externalId,
          kind: 'power-outage',
          title: `停電情報 関西電力 和歌山県${municipality} 約${households}軒`,
          body: `和歌山県${municipality}で約${households}軒が停電しています。`,
          region: `和歌山県${municipality}`,
          occurredAt: at.toISOString(),
          state,
          metadata: {
            company: 'kansai',
            companyName: '関西電力',
            prefecture: '和歌山県',
            municipality,
            households,
          },
        },
        at,
      );
    // 💡 同一市区町村の重複行（旧行10軒・新行12軒）と別市区町村5軒、
    // 復旧済みの別市区町村100軒。合計は12+5=17軒でなければならず、
    // 重複行と復旧済み行を数えると127軒になってしまう。
    seed('kansai-wakayama-old', '橋本市', 10, NOW);
    const newest = seed(
      'kansai-wakayama-new',
      '橋本市',
      12,
      new Date(NOW.getTime() + 60_000),
    );
    seed('kansai-wakayama-other', '田辺市', 5, NOW);
    seed('kansai-wakayama-done', '海南市', 100, NOW, 'resolved');
    const res = await app.handle(
      req(`/v1/events/${newest.event.id}/image.svg`, AEGIS_TOKEN),
    );
    expect(res.status).toBe(200);
    const svg = await res.text();
    expect(svg).toContain('約17軒');
    expect(svg).not.toContain('127');
    expect(svg).not.toContain('停電復旧');
    store.close();
  });

  test('停電集約DTOに市区町村別差分（新たに／増加／復旧）が付く', async () => {
    const {store, app} = setup();
    const seed = (
      externalId: string,
      municipality: string,
      households: number,
      at: Date,
    ) =>
      store.upsertEvent(
        {
          sourceId: 'power-outage',
          externalId,
          kind: 'power-outage',
          title: `停電情報 関西電力 和歌山県${municipality} 約${households}軒`,
          region: `和歌山県${municipality}`,
          occurredAt: at.toISOString(),
          metadata: {
            company: 'kansai',
            companyName: '関西電力',
            prefecture: '和歌山県',
            prefectureCode: '30',
            municipality,
            households,
            scopeKey: 'kansai:30',
          },
        },
        at,
      );
    seed('kansai-wakayama-hashimoto', '橋本市', 10, NOW);
    const hashimotoSeed = seed(
      'kansai-wakayama-hashimoto',
      '橋本市',
      25,
      new Date(NOW.getTime() + 600_000),
    );
    seed(
      'kansai-wakayama-tanabe',
      '田辺市',
      5,
      new Date(NOW.getTime() + 600_000),
    );
    const events = await eventsOf(
      app,
      '/v1/events?kind=power-outage',
      AEGIS_TOKEN,
    );
    const dto = events.find(e => e.kind === 'power-outage')!;
    const munis = dto.municipalities as Record<string, unknown>[];
    const hashimoto = munis.find(m => m.name === '橋本市')!;
    expect(hashimoto).toMatchObject({
      households: 25,
      status: 'ongoing',
      change: 'increased',
      previousHouseholds: 10,
      deltaHouseholds: 15,
    });
    const tanabe = munis.find(m => m.name === '田辺市')!;
    expect(tanabe).toMatchObject({change: 'new', deltaHouseholds: 5});

    /* 💡 部分復旧のライブフレームでは、復旧した市区町村が
       集約DTOから消えずに復旧差分として残る。
     */
    const closed = store.closeMissingActiveSetEvents({
      sourceId: 'power-outage',
      kinds: ['power-outage'],
      presentFingerprints: new Set([hashimotoSeed.event.fingerprint]),
      scopes: ['kansai:30'],
      complete: false,
      closure: 'resolved',
      now: new Date(NOW.getTime() + 1200_000),
    });
    expect(closed).toHaveLength(1);
    const res = await app.handle(req('/v1/stream', AEGIS_TOKEN));
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    const pump = (async () => {
      for (;;) {
        const {value, done} = await reader.read();
        if (done) break;
        text += decoder.decode(value, {stream: true});
      }
    })();
    try {
      app.compat.publishTransition(closed[0]!, 'recovered');
      for (let i = 0; i < 100 && !text.includes('"change":"recovered"'); i++) {
        await new Promise(r => setTimeout(r, 10));
      }
      expect(text).toContain('田辺市');
      expect(text).toContain('"change":"recovered"');
      expect(text).toContain('"previousHouseholds":5');
      expect(text).toContain('"totalHouseholds":25');
    } finally {
      await reader.cancel();
      await pump;
      store.close();
    }
  });

  test('PNG不可環境では501 png_unavailable', async () => {
    const {store, app} = setup({ATLAS_FLASH_IMAGE_PNG: 'off'});
    seedAll(store);
    const events = await eventsOf(app, '/v1/events?kind=quake', AEGIS_TOKEN);
    const res = await app.handle(
      req(`/v1/events/${String(events[0]!.id)}/image.png`, AEGIS_TOKEN),
    );
    expect(res.status).toBe(501);
    expect(((await res.json()) as {error: string}).error).toBe(
      'png_unavailable',
    );
  });
});

describe('compat SSE', () => {
  test('large replay is delivered before ready as the reader pulls', async () => {
    const {store, app} = setup();
    for (let i = 0; i < 1000; i++) {
      store.upsertEvent(
        {
          sourceId: 'jma-xml',
          externalId: `replay-${i}`,
          kind: 'warning',
          title: `Replay warning ${i}`,
          region: `Region ${i}`,
          occurredAt: NOW.toISOString(),
        },
        NOW,
      );
    }
    const res = await app.handle(req('/v1/stream', AEGIS_TOKEN));
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    try {
      while (!text.includes('event: ready')) {
        const {value, done} = await reader.read();
        if (done) break;
        text += decoder.decode(value, {stream: true});
      }
      expect(text).toContain('"replayed":1000');
      expect(text.match(/event: warning/g)).toHaveLength(1000);
    } finally {
      await reader.cancel();
      store.close();
    }
  });

  test('replay excludes snapshots, ready follows, live release frame', async () => {
    const {store, app} = setup();
    seedAll(store);
    const res = await app.handle(req('/v1/stream', AEGIS_TOKEN));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    const readUntil = async (needle: string): Promise<void> => {
      while (!text.includes(needle)) {
        const {value, done} = await reader.read();
        if (done) break;
        text += decoder.decode(value, {stream: true});
      }
    };
    await readUntil('event: ready');
    expect(text).toContain('event: quake');
    expect(text).not.toContain('event: river');
    expect(text).not.toContain('event: road-closure');
    expect(text.indexOf('event: ready')).toBeGreaterThan(
      text.indexOf('event: quake'),
    );

    /*
     * 📡 解除の配信専用フレーム
     */
    const warning = store.listEvents({kind: 'warning'})[0]!;
    const {event: released} = store.upsertEvent(
      {
        sourceId: 'jma-xml',
        externalId: 'w1',
        kind: 'warning',
        title: '千葉県気象警報・注意報',
        region: '千葉県',
        state: 'resolved',
        metadata: {phenomena: []},
      },
      NOW,
    );
    expect(released.id).toBe(warning.id);
    app.compat.publishTransition(released, 'recovered');
    await readUntil('"released":true');
    expect(text).toContain('event: warning');

    /*
     * 📡 道路規制の遷移は配信される
     */
    const {event: road} = store.upsertEvent(
      {
        sourceId: 'mlit-road',
        externalId: 'mlit-関東-千葉県-国道1号-区間',
        kind: 'road-closure',
        title: '国道1号 区間 通行止（工事）',
        region: '千葉県',
        state: 'resolved',
        metadata: {prefecture: '千葉県', roadName: '国道1号', section: '区間'},
      },
      NOW,
    );
    app.compat.publishTransition(road, 'recovered');
    await readUntil('"status":"lifted"');
    await reader.cancel();
    store.close();
  });

  test('aggregate group transitions coalesce into one frame', async () => {
    /* 🕐 同一ポーリングで同じ電力会社×都道府県の複数市区町村が遷移すると、
       畳み込み単位のフレームが連続してクライアントが重複投稿していた。
       合流後は最終状態の1フレームだけが届くこと。
     */
    const {store, app} = setup();
    const res = await app.handle(req('/v1/stream', AEGIS_TOKEN));
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    const pump = (async () => {
      for (;;) {
        const {value, done} = await reader.read();
        if (done) break;
        text += decoder.decode(value, {stream: true});
      }
    })();
    try {
      const waitFor = async (needle: string) => {
        for (let i = 0; i < 100 && !text.includes(needle); i++) {
          await new Promise(r => setTimeout(r, 10));
        }
        expect(text).toContain(needle);
      };
      await waitFor('event: ready');
      const base = {
        sourceId: 'power-outage',
        kind: 'power-outage' as const,
        region: '岐阜県',
      };
      const meta = (municipality: string, households: number) => ({
        company: 'chuden',
        companyName: '中部電力パワーグリッド',
        prefecture: '岐阜県',
        prefectureCode: '21',
        municipality,
        households,
        lessThan: false,
        districts: [],
        reportedAt: NOW.toISOString(),
      });
      const first = store.upsertEvent(
        {
          ...base,
          externalId: 'power-chuden-21-郡上市',
          title: '停電情報 中部電力 郡上市 10戸',
          metadata: meta('郡上市', 10),
        },
        NOW,
      );
      app.compat.publishTransition(first.event, first.transition);
      const second = store.upsertEvent(
        {
          ...base,
          externalId: 'power-chuden-21-高山市',
          title: '停電情報 中部電力 高山市 20戸',
          metadata: meta('高山市', 20),
        },
        NOW,
      );
      app.compat.publishTransition(second.event, second.transition);
      await waitFor('event: power-outage');
      /*
       * 💡 合流待ちを過ぎても2フレーム目が来ないこと
       */
      await new Promise(r => setTimeout(r, 80));
      expect(text.split('event: power-outage').length - 1).toBe(1);
      expect(text).toContain('郡上市');
      expect(text).toContain('高山市');
      expect(text).toContain('"totalHouseholds":30');
    } finally {
      await reader.cancel();
      await pump;
      store.close();
    }
  });

  test('live burst over 1000 frames in one tick is delivered in order', async () => {
    /* 🕐 取り込みの1ポーリングは数百件の遷移を同期的に発行する。
       pullが回らない間に未読が100件を超えても切断されず、
       全件が順序どおり届くこと（切断→REST回収の繰り返し防止）。
     */
    const {store, app} = setup();
    const res = await app.handle(req('/v1/stream', AEGIS_TOKEN));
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
      const waitFor = async (needle: string) => {
        for (let i = 0; i < 500 && !text.includes(needle); i++) {
          await new Promise(r => setTimeout(r, 10));
        }
        expect(text).toContain(needle);
      };
      await waitFor('event: ready');
      /*
       * 💡 awaitを挟まない同期バーストで1,500件を発行する
       */
      for (let i = 0; i < 1500; i++) {
        const {event, transition} = store.upsertEvent(
          {
            sourceId: 'jma-xml',
            externalId: `burst-${i}`,
            kind: 'warning',
            title: `Burst warning ${i}`,
            region: '千葉県',
            occurredAt: NOW.toISOString(),
            metadata: {phenomena: ['大雨警報']},
          },
          NOW,
        );
        app.compat.publishTransition(event, transition);
      }
      await waitFor('jma-xml:burst-1499');
      expect(done).toBe(false);
      expect(text.match(/event: warning/g)).toHaveLength(1500);
      expect(text.indexOf('jma-xml:burst-0')).toBeLessThan(
        text.indexOf('jma-xml:burst-777'),
      );
      expect(text.indexOf('jma-xml:burst-777')).toBeLessThan(
        text.indexOf('jma-xml:burst-1499'),
      );
      expect(app.compat.listenerCount).toBe(1);
    } finally {
      await reader.cancel();
      await pump;
      store.close();
    }
  });

  test('reader that stops reading is disconnected after the grace', async () => {
    const {store, app} = setup({}, {sseStallGraceMs: 30});
    const res = await app.handle(req('/v1/stream', AEGIS_TOKEN));
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    try {
      while (!text.includes('event: ready')) {
        const {value, done} = await reader.read();
        if (done) break;
        text += decoder.decode(value, {stream: true});
      }
      expect(app.compat.listenerCount).toBe(1);
      /*
       * 💡 ここから読まずに滞留だけを積む
       */
      for (let i = 0; i < 150; i++) {
        const {event, transition} = store.upsertEvent(
          {
            sourceId: 'jma-xml',
            externalId: `stall-${i}`,
            kind: 'warning',
            title: `Stall warning ${i}`,
            region: '千葉県',
            occurredAt: NOW.toISOString(),
            metadata: {phenomena: ['大雨警報']},
          },
          NOW,
        );
        app.compat.publishTransition(event, transition);
      }
      /*
       * 🚀 猶予を過ぎても排出が進まない接続は終了している
       */
      for (let i = 0; i < 500 && app.compat.listenerCount !== 0; i++) {
        await new Promise(r => setTimeout(r, 10));
      }
      expect(app.compat.listenerCount).toBe(0);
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

describe('compat master', () => {
  test('index, static delivery with ETag, 503, internal hidden', async () => {
    const {store, app} = setup();
    const index = (await (
      await app.handle(req('/v1/master', WEB_TOKEN))
    ).json()) as {
      datasets: {
        name: string;
        available: boolean;
        count: number | null;
        generatedAt: string | null;
      }[];
    };
    const names = index.datasets.map(d => d.name);
    expect(names).toContain('stations');
    expect(names).toContain('forecast-compare');
    expect(names).not.toContain('aegis-boundaries');
    expect(index.datasets.find(d => d.name === 'stations')!.available).toBe(
      true,
    );
    // 💡 bot の /status 用 count / generatedAt（a2s 契約）。
    const stationsInfo = index.datasets.find(d => d.name === 'stations')!;
    expect(stationsInfo.count).toBe(1);
    expect(stationsInfo.generatedAt).not.toBeNull();
    expect(index.datasets.find(d => d.name === 'rivers')!.count).toBeNull();
    expect(index.datasets.find(d => d.name === 'rivers')!.available).toBe(
      false,
    );

    const stations = await app.handle(req('/v1/master/stations', WEB_TOKEN));
    expect(stations.status).toBe(200);
    expect(stations.headers.get('cache-control')).toContain('max-age=3600');
    const etag = stations.headers.get('etag')!;
    const cached = await app.handle(
      req('/v1/master/stations', WEB_TOKEN, {
        headers: {'If-None-Match': etag},
      }),
    );
    expect(cached.status).toBe(304);

    const missing = await app.handle(req('/v1/master/rivers', WEB_TOKEN));
    expect(missing.status).toBe(503);
    expect(await missing.json()).toEqual({
      error: 'master_unavailable',
      dataset: 'rivers',
    });

    const internal = await app.handle(
      req('/v1/master/aegis-boundaries', WEB_TOKEN),
    );
    expect(internal.status).toBe(404);
    expect(JSON.stringify(await internal.json())).not.toContain('secret');
    const granted = await app.handle(
      req('/v1/master/aegis-boundaries', AEGIS_TOKEN),
    );
    expect(granted.status).toBe(200);

    const unknown = await app.handle(req('/v1/master/nope', WEB_TOKEN));
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toEqual({error: 'unknown_master_dataset'});
    store.close();
  });

  test('amedas runtime fetch, daily cache, stale on failure', async () => {
    let calls = 0;
    let fail = false;
    let clock = NOW.getTime();
    const table: Record<string, unknown> = {};
    for (let i = 0; i < 150; i++) {
      table[String(10000 + i)] = {kjName: `観測所${i}`, lat: [35, 0]};
    }
    const fetchFn = (async () => {
      calls++;
      if (fail) throw new Error('upstream down');
      return Response.json(table);
    }) as unknown as typeof fetch;
    const {store, app} = setup(
      {},
      {
        fetchFn,
        now: () => new Date(clock),
      },
    );
    const first = await app.handle(req('/v1/master/amedas', WEB_TOKEN));
    expect(first.status).toBe(200);
    expect(first.headers.get('x-atlas-stale')).toBe('false');
    const body = (await first.json()) as Record<string, {kjName: string}>;
    expect(body['10000']!.kjName).toBe('観測所0');
    await app.handle(req('/v1/master/amedas', WEB_TOKEN));
    expect(calls).toBe(1);
    clock += 25 * 3600_000;
    fail = true;
    const stale = await app.handle(req('/v1/master/amedas', WEB_TOKEN));
    expect(stale.status).toBe(200);
    expect(stale.headers.get('x-atlas-stale')).toBe('true');
    store.close();
  });

  test('forecast-compare version 1 shape and stale column keep', async () => {
    let failModels = false;
    let clock = NOW.getTime();
    const officeCity = new Map(FORECAST_CAPITALS.map(c => [c.office, c.city]));
    const fetchFn = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('jma.go.jp/bosai/forecast')) {
        const office = url.match(/forecast\/(\d{6})\.json/)![1]!;
        const city = officeCity.get(office)!;
        return Response.json([
          {
            reportDatetime: '2026-12-12T05:00:00+09:00',
            timeSeries: [
              {
                timeDefines: [
                  '2026-12-12T05:00:00+09:00',
                  '2026-12-13T00:00:00+09:00',
                ],
                areas: [{area: {name: '地方'}, weathers: ['晴れ', 'くもり']}],
              },
              {
                timeDefines: [
                  '2026-12-12T06:00:00+09:00',
                  '2026-12-12T12:00:00+09:00',
                  '2026-12-13T00:00:00+09:00',
                ],
                areas: [{area: {name: '地方'}, pops: ['10', '30', '20']}],
              },
              {
                timeDefines: [
                  '2026-12-12T00:00:00+09:00',
                  '2026-12-12T09:00:00+09:00',
                  '2026-12-13T00:00:00+09:00',
                  '2026-12-13T09:00:00+09:00',
                ],
                areas: [{area: {name: city}, temps: ['5', '14', '6', '15']}],
              },
            ],
          },
        ]);
      }
      if (url.includes('api.open-meteo.com')) {
        if (failModels) throw new Error('model down');
        const count = new URL(url).searchParams
          .get('latitude')!
          .split(',').length;
        return Response.json(
          Array.from({length: count}, () => ({
            daily: {
              weather_code: [0, 1],
              temperature_2m_max: [14, 15],
              temperature_2m_min: [5, 6],
              precipitation_probability_max: [10, 20],
            },
          })),
        );
      }
      throw new Error(`unexpected fetch ${url}`);
    }) as unknown as typeof fetch;
    const {store, app} = setup(
      {},
      {
        fetchFn,
        now: () => new Date(clock),
      },
    );
    const res = await app.handle(req('/v1/master/forecast-compare', WEB_TOKEN));
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      version: number;
      fetchedAt: number;
      jmaReportDatetime: string;
      capitals: {city: string; office: string}[];
      jma: (
        [{weather: string; popMax: number; tMin: number; tMax: number}] | null
      )[];
      models: Record<string, ([{popMax: number | null}] | null)[]>;
      sources: Record<string, {ready: boolean; stale: boolean}>;
      sourceOk: Record<string, boolean>;
    };
    expect(body.version).toBe(1);
    expect(body.capitals.length).toBe(47);
    expect(body.capitals[0]).toEqual({city: '札幌', office: '016000'});
    expect(body.capitals[46]).toEqual({city: '那覇', office: '471000'});
    expect(body.jma.length).toBe(47);
    expect(body.jma[0]![0]).toEqual({
      weather: '晴れ',
      popMax: 30,
      tMin: 5,
      tMax: 14,
    });
    for (const model of ['ecmwf_ifs025', 'gfs_seamless', 'jma_seamless']) {
      expect(body.models[model]!.length).toBe(47);
      expect(body.sourceOk[model]).toBe(true);
      expect(body.sources[model]!.ready).toBe(true);
    }
    expect(body.models.jma_seamless![0]![0].popMax).toBeNull();
    expect(body.models.ecmwf_ifs025![0]![0].popMax).toBe(10);

    clock += 31 * 60_000;
    failModels = true;
    const staleRes = await app.handle(
      req('/v1/master/forecast-compare', WEB_TOKEN),
    );
    expect(staleRes.status).toBe(200);
    expect(staleRes.headers.get('x-atlas-stale')).toBe('true');
    const staleBody = (await staleRes.json()) as typeof body;
    expect(staleBody.sources.ecmwf_ifs025!.stale).toBe(true);
    expect(staleBody.sources.ecmwf_ifs025!.ready).toBe(true);
    expect(staleBody.models.ecmwf_ifs025![0]).not.toBeNull();
    store.close();
  });

  test('forecast-compare 503 when no source ever succeeded', async () => {
    const fetchFn = (async () => {
      throw new Error('all down');
    }) as unknown as typeof fetch;
    const {store, app} = setup({}, {fetchFn});
    const res = await app.handle(req('/v1/master/forecast-compare', WEB_TOKEN));
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      error: 'master_unavailable',
      dataset: 'forecast-compare',
    });
    store.close();
  });
});

describe('web client compat fixes', () => {
  test('river/dam slim DTO, fallback names, JST observedAt, gzip seed', async () => {
    const {store, app, masterDir} = setup();
    seedAll(store);
    const river = (
      await eventsOf(app, '/v1/events?kind=river&limit=20000', WEB_TOKEN)
    )[0]!;
    expect(isA2sEvent(river)).toBe(true);
    for (const field of [
      'body',
      'title',
      'id',
      'receivedAt',
      'sources',
      'source',
      'region',
      'severity',
      'status',
      'prefName',
      'thresholds',
      'rain10m',
    ]) {
      expect({field, value: river[field]}).toEqual({field, value: undefined});
    }
    expect(river.stationName).toBe('千葉県 123');
    expect(river.riverName).toBeUndefined();
    expect(river.metric).toBeUndefined();
    expect(String(river.observedAt)).toMatch(
      /^\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}$/,
    );
    const dam = (await eventsOf(app, '/v1/events?kind=dam', WEB_TOKEN))[0]!;
    expect(isA2sEvent(dam)).toBe(true);
    expect(dam.name).toBe('千葉県 456');
    expect(String(dam.observedAt)).toMatch(/^\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}$/);

    /*
     * 💡 運用者名称マスタが暫定名より優先される
     */
    writeFileSync(
      join(masterDir, 'kawabou-names.json'),
      JSON.stringify({
        stations: {
          '123': {
            stationName: '試験観測所',
            riverName: '試験川',
            systemName: '試験水系',
          },
        },
        dams: {
          '456': {
            name: '試験ダム',
            riverName: '試験川',
            systemName: '試験水系',
          },
        },
      }),
    );
    const namedRiver = (
      await eventsOf(app, '/v1/events?kind=river', WEB_TOKEN)
    )[0]!;
    expect(namedRiver.stationName).toBe('試験観測所');
    expect(namedRiver.riverName).toBe('試験川');
    expect(namedRiver.systemName).toBe('試験水系');
    const namedDam = (
      await eventsOf(app, '/v1/events?kind=dam', WEB_TOKEN)
    )[0]!;
    expect(namedDam.name).toBe('試験ダム');

    /*
     * 🚨 一般REST除外とaegis例外
     */
    const webGeneral = await eventsOf(app, '/v1/events?limit=20000', WEB_TOKEN);
    expect(webGeneral.some(e => e.kind === 'river')).toBe(false);
    const aegisGeneral = await eventsOf(
      app,
      '/v1/events?limit=20000',
      AEGIS_TOKEN,
    );
    expect(aegisGeneral.some(e => e.kind === 'river')).toBe(true);

    /*
     * 💡 gzip: 全量シードが圧縮され、展開すると同じJSON
     */
    for (let i = 0; i < 200; i++) {
      store.upsertEvent(
        {
          sourceId: 'kawabou',
          externalId: `kawabou-g${i}`,
          kind: 'river',
          title: '河川水位 千葉県 平常',
          region: '千葉県',
          occurredAt: NOW.toISOString(),
          metadata: {ovlvl: 0, state: '平常', stationCd: `g${i}`, levelM: 1},
        },
        NOW,
      );
    }
    const plain = await app.handle(
      req('/v1/events?kind=river&limit=20000', WEB_TOKEN),
    );
    const plainBody = await plain.text();
    const gz = await app.handle(
      req('/v1/events?kind=river&limit=20000', WEB_TOKEN, {
        headers: {'Accept-Encoding': 'gzip'},
      }),
    );
    expect(gz.headers.get('content-encoding')).toBe('gzip');
    const gzBody = Buffer.from(await gz.arrayBuffer());
    expect(gzBody.length).toBeLessThan(Buffer.byteLength(plainBody) / 2);
    expect(gunzipSync(gzBody).toString()).toBe(plainBody);
    store.close();
  });

  test('tide operator, fdma total/areas, quake placeholder and points', async () => {
    const {store, app} = setup();
    store.upsertEvent(
      {
        sourceId: 'tide',
        externalId: 'tide-1-20261212',
        kind: 'tide',
        title: '潮位観測 試験 150cm',
        region: '試験',
        latitude: 35,
        longitude: 140,
        occurredAt: NOW.toISOString(),
        metadata: {
          stationCode: '1',
          stationName: '試験',
          levelCm: 150,
          operatorType: 'phb',
          operatorName: '港湾局',
          address: '試験県 試験市',
          cityCode: '990000',
          cityName: '試験市',
          warningAreaCode: '9900100',
        },
      },
      NOW,
    );
    const tide = (await eventsOf(app, '/v1/events?kind=tide', WEB_TOKEN))[0]!;
    expect(tide.operatorType).toBe('phb');
    expect(tide.operatorName).toBe('港湾局');
    expect(tide.cityName).toBe('試験市');
    expect(tide.body).toBeUndefined();

    store.upsertEvent(
      {
        sourceId: 'fdma',
        externalId: 'fdma-nodamage',
        kind: 'fdma-report',
        title: '試験災害 第1報',
        occurredAt: NOW.toISOString(),
        metadata: {reportNo: 1, stem: 'nodamage', damage: null, hq: []},
      },
      NOW,
    );
    store.upsertEvent(
      {
        sourceId: 'fdma',
        externalId: 'fdma-areas',
        kind: 'fdma-report',
        title: '試験災害 第2報',
        occurredAt: NOW.toISOString(),
        metadata: {
          reportNo: 2,
          stem: 'areas',
          hq: [],
          damage: {
            prefectures: [
              {name: '千葉県', deaths: 0},
              {name: '東京都', deaths: 1},
            ],
            total: {deaths: 1},
          },
        },
      },
      NOW,
    );
    const reports = await eventsOf(
      app,
      '/v1/events?kind=fdma-report',
      WEB_TOKEN,
    );
    const noDamage = reports.find(e => e.stem === 'nodamage')!;
    expect((noDamage.damage as {total: {name: string}}).total.name).toBe(
      '合計',
    );
    const withAreas = reports.find(e => e.stem === 'areas')!;
    expect(withAreas.areas).toEqual(['千葉県', '東京都']);
    expect((withAreas.damage as {total: {name: string}}).total.name).toBe(
      '合計',
    );

    /*
     * 🌋 プレースホルダ地震は出ず、実地震のpointsが写る
     */
    store.upsertEvent(
      {
        sourceId: 'jma-xml',
        externalId: 'placeholder',
        kind: 'quake',
        title: '震源・震度情報',
        region: '震源・震度情報',
        occurredAt: NOW.toISOString(),
        metadata: {},
      },
      NOW,
    );
    store.upsertEvent(
      {
        sourceId: 'p2p',
        externalId: 'real-quake',
        kind: 'quake',
        title: '地震情報 千葉県北西部',
        region: '千葉県北西部',
        magnitude: 5.1,
        depthKm: 40.6,
        latitude: 35.6,
        longitude: 140.1,
        occurredAt: NOW.toISOString(),
        metadata: {
          maxScale: 40,
          issueType: 'DetailScale',
          tsunamiStatus: 'watch',
          intensityPoints: [
            {
              pref: '千葉県',
              addr: '千葉市',
              scale: 40,
              isArea: false,
              /*
               * 🌋 自治体震度計の印は内部metadataのみで外部へ出ない
               */
              isMunicipal: true,
            },
            {pref: '千葉県', addr: '船橋市', scale: 30, isArea: false},
            {pref: '東京都', addr: '新宿区', scale: 20, isArea: false},
          ],
        },
      },
      NOW,
    );
    const quakes = await eventsOf(app, '/v1/events?kind=quake', WEB_TOKEN);
    expect(quakes.length).toBe(1);
    expect(quakes[0]?.hypocenter).toBe('千葉県北西部');
    expect(quakes[0]?.depthKm).toBe(41);
    expect(quakes[0]?.tsunamiKind).toBe('Advisory');
    expect(quakes[0]?.points).toEqual([
      {pref: '千葉県', name: '千葉市', isArea: false, scale: 40},
      {pref: '千葉県', name: '船橋市', isArea: false, scale: 30},
      {pref: '東京都', name: '新宿区', isArea: false, scale: 20},
    ]);
    expect(quakes[0]?.prefScales).toEqual([
      {pref: '千葉県', scale: 40},
      {pref: '東京都', scale: 20},
    ]);
    store.close();
  });

  test('quake history is kept 90 days by occurrence time', async () => {
    const {store, app} = setup();
    const day = 24 * 3600_000;
    const seed = (id: string, daysAgo: number) =>
      store.upsertEvent(
        {
          sourceId: 'p2p',
          externalId: id,
          kind: 'quake',
          title: `地震情報 ${id}`,
          region: '千葉県北西部',
          magnitude: 3.0,
          depthKm: 40,
          latitude: 35.6,
          longitude: 140.1,
          occurredAt: new Date(NOW.getTime() - daysAgo * day).toISOString(),
          metadata: {maxScale: 20, issueType: 'DetailScale'},
        },
        NOW,
      );
    seed('recent', 1);
    seed('past-30d', 30);
    seed('past-89d', 89);
    seed('past-91d', 91);
    const quakes = await eventsOf(
      app,
      '/v1/events?kind=quake&limit=100',
      WEB_TOKEN,
    );
    const regions = quakes.map(e => e.key);
    expect(quakes.length).toBe(3);
    expect(regions.some(k => String(k).includes('past-91d'))).toBe(false);
    store.close();
  });

  test('warning areaName from detailAreas; weather-info Japanese category', async () => {
    const {store, app} = setup();
    store.upsertEvent(
      {
        sourceId: 'jma-xml',
        externalId: 'w-detail',
        kind: 'warning',
        title: '千葉県気象警報・注意報',
        region: '千葉県',
        body: '大雨警報',
        occurredAt: NOW.toISOString(),
        metadata: {
          phenomena: ['大雨警報'],
          detailAreas: ['千葉県北西部', '千葉県南部'],
        },
      },
      NOW,
    );
    store.upsertEvent(
      {
        sourceId: 'jma-xml',
        externalId: 'w-nodetail',
        kind: 'warning',
        title: '東京都気象警報・注意報',
        region: '東京都',
        body: '雷注意報',
        occurredAt: NOW.toISOString(),
        metadata: {phenomena: ['雷注意報']},
      },
      NOW,
    );
    const warnings = await eventsOf(app, '/v1/events?kind=warning', WEB_TOKEN);
    expect(warnings.find(e => e.prefName === '千葉県')?.areaName).toBe(
      '千葉県北西部、千葉県南部',
    );
    expect(warnings.find(e => e.prefName === '東京都')?.areaName).toBe('');

    store.upsertEvent(
      {
        sourceId: 'jma-xml',
        externalId: 'wi-rain',
        kind: 'weather-info',
        title: '千葉県大雨に関する気象情報',
        region: '千葉県',
        body: '大雨に注意してください',
        occurredAt: NOW.toISOString(),
        metadata: {},
      },
      NOW,
    );
    const infos = await eventsOf(
      app,
      '/v1/events?kind=weather-info',
      WEB_TOKEN,
    );
    expect(infos[0]?.category).toBe('大雨');
    store.close();
  });

  test('live river frame keeps envelope and thresholds for bot clients', async () => {
    const {store, app} = setup();
    const res = await app.handle(req('/v1/stream', AEGIS_TOKEN));
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    const readUntil = async (needle: string): Promise<void> => {
      while (!text.includes(needle)) {
        const {value, done} = await reader.read();
        if (done) break;
        text += decoder.decode(value, {stream: true});
      }
    };
    await readUntil('event: ready');
    const {event, transition} = store.upsertEvent(
      {
        sourceId: 'kawabou',
        externalId: 'kawabou-live1',
        kind: 'river',
        title: '河川水位 千葉県 氾濫注意水位超過',
        region: '千葉県',
        occurredAt: NOW.toISOString(),
        metadata: {
          ovlvl: 20,
          state: '氾濫注意水位超過',
          stationCd: 'live1',
          levelM: 3,
        },
      },
      NOW,
    );
    app.compat.publishTransition(event, transition);
    await readUntil('event: river');
    expect(text).toContain('"thresholds"');
    expect(text).toContain('"receivedAt"');
    expect(text).toContain('"stationName":"千葉県 live1"');
    await reader.cancel();
    store.close();
  });
});

/*
 * 🌊 津波新電文（VTSE42/53）の市町村名・補足説明のDTO出力
 */
describe('compat tsunami areas (VTSE42/53)', () => {
  test('areas に cities / areaDetail / arrivalTime が通る', async () => {
    const {store, app} = setup();
    store.upsertEvent(
      {
        sourceId: 'jma-xml',
        externalId:
          'https://www.data.jma.go.jp/developer/xml/data/20110311144959_0_VTSE41_010000.xml',
        kind: 'tsunami',
        title: '大津波警報・津波警報・津波注意報・津波予報',
        region: '気象庁',
        occurredAt: NOW.toISOString(),
        metadata: {
          code: 'VTSE42',
          grade: 'MajorWarning',
          cancelled: false,
          areas: [
            {
              name: '愛知県外海',
              code: '390',
              grade: 'Warning',
              kindName: '津波警報',
              kindCode: '51',
              lastKindName: '津波なし',
              maxHeightLabel: '高い',
              maxHeightValue: null,
              arrivalTime: '2011-03-11T15:30:00+09:00',
              arrivalLabel: '15:30',
              areaDetail: '伊良湖岬から東の太平洋沿岸',
              cities: [{name: '豊橋市（太平洋沿岸）', code: '2320151'}],
            },
          ],
        },
      },
      NOW,
    );
    const events = await eventsOf(app, '/v1/events?kind=tsunami', AEGIS_TOKEN);
    expect(events).toHaveLength(1);
    expect(events[0]?.grade).toBe('MajorWarning');
    const areas = events[0]?.areas as Record<string, unknown>[];
    expect(areas).toHaveLength(1);
    expect(areas[0]?.name).toBe('愛知県外海');
    expect(areas[0]?.areaDetail).toBe('伊良湖岬から東の太平洋沿岸');
    expect(areas[0]?.arrivalTime).toBe('2011-03-11T15:30:00+09:00');
    expect(areas[0]?.cities).toEqual([
      {name: '豊橋市（太平洋沿岸）', code: '2320151'},
    ]);
    store.close();
  });
});
