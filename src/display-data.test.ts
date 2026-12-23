/* 🧪 参照デザイン表示データのテスト */
/* 🌋 EEW報数・警報対象・区域別予想震度、停電戸数、長周期階級、
   噴火警戒レベルのDTO露出と、停電カード管内集約を担保する。
 */
import {describe, test} from 'node:test';
import {expect} from 'expect';
import type {AtlasEvent} from '@atlas-earth-signal/earth-signal-core';
import {
  maskEewSummary,
  publicEventDto,
  resolvePublicPolicy,
} from './public-policy.ts';
import {adminEventDto} from './server-http.ts';
import {outageCardMetadata, withOutageCardMetadata} from './outage-card.ts';

const NOW = '2026-12-16T11:13:07.000Z';

/**
 * 🧪 テスト用イベントの土台。
 */
function event(overrides: Partial<AtlasEvent> = {}): AtlasEvent {
  return {
    id: 'event-1',
    fingerprint: 'event-1',
    contentHash: 'event-1',
    status: 'active',
    firstSeenAt: NOW,
    lastSeenAt: NOW,
    updatedAt: NOW,
    sourceId: 'dmdss',
    externalId: 'external-1',
    kind: 'eew',
    title: '緊急地震速報（警報）',
    body: '本文',
    region: '熊本県熊本地方',
    severity: 'critical',
    state: 'active',
    magnitude: 6.7,
    depthKm: 10,
    latitude: 32.8,
    longitude: 130.7,
    occurredAt: NOW,
    expiresAt: null,
    metadata: {},
    ...overrides,
  };
}

const EEW_METADATA = {
  serial: 12,
  isWarn: true,
  warnAreas: ['熊本県', '長崎県', '熊本県', '', 42],
  areaScales: [
    {
      pref: '熊本県',
      name: '熊本県熊本',
      scale: 70,
      scaleTo: 99,
      lgFrom: 3,
      lgTo: 4,
    },
    {
      pref: '福岡県',
      name: '福岡県福岡',
      scale: 40,
      scaleTo: null,
      lgFrom: null,
      lgTo: null,
    },
    {pref: '不正', name: '不正区域', scale: 41, scaleTo: 50},
    '不正',
  ],
};

describe('display DTO fields', () => {
  test('EEW full DTO carries serial, warn areas and area scales', () => {
    const policy = resolvePublicPolicy({
      publicSources: ['dmdss'],
      internalSources: [],
      publicEew: 'full',
    });
    const dto = publicEventDto(event({metadata: EEW_METADATA}), policy)!;
    expect(dto.eewSerial).toBe(12);
    expect(dto.warnAreas).toEqual(['熊本県', '長崎県']);
    expect(dto.areaScales).toEqual([
      {
        pref: '熊本県',
        name: '熊本県熊本',
        scale: 70,
        scaleTo: 99,
        lgFrom: 3,
        lgTo: 4,
      },
      {
        pref: '福岡県',
        name: '福岡県福岡',
        scale: 40,
        scaleTo: null,
        lgFrom: null,
        lgTo: null,
      },
    ]);
    // 🌋 長周期階級は区域別予想の最大値から導出する。
    expect(dto.longPeriodClass).toBe(4);
  });

  test('EEW summary DTO hides serial, warn areas and area scales', () => {
    const policy = resolvePublicPolicy({
      publicSources: ['dmdss'],
      internalSources: [],
      publicEew: 'summary',
    });
    const dto = publicEventDto(event({metadata: EEW_METADATA}), policy)!;
    expect(dto.eewSerial).toBeNull();
    expect(dto.warnAreas).toEqual([]);
    expect(dto.areaScales).toEqual([]);
    expect(dto.longPeriodClass).toBeNull();
    expect(dto.magnitude).toBeNull();
  });

  test('admin DTO carries the same EEW display fields', () => {
    const dto = adminEventDto(event({metadata: EEW_METADATA}));
    expect(dto.eewSerial).toBe(12);
    expect(dto.warnAreas).toEqual(['熊本県', '長崎県']);
    expect(dto.areaScales).toHaveLength(2);
  });

  test('outage and volcano DTO fields are validated', () => {
    const policy = resolvePublicPolicy({
      publicSources: ['power-outage', 'jma-xml'],
      internalSources: [],
      publicEew: 'summary',
    });
    const outage = publicEventDto(
      event({
        sourceId: 'power-outage',
        kind: 'power-outage',
        metadata: {
          company: 'kansai',
          companyName: '関西電力送配電株式会社',
          municipality: '舞鶴市',
          households: 4970,
          previousHouseholds: 43560,
        },
      }),
      policy,
    )!;
    expect(outage.households).toBe(4970);
    expect(outage.previousHouseholds).toBe(43560);
    expect(outage.companyName).toBe('関西電力送配電株式会社');
    expect(outage.municipality).toBe('舞鶴市');

    const volcano = publicEventDto(
      event({
        sourceId: 'jma-xml',
        kind: 'volcano',
        metadata: {level: 3, volcanoLevelLabel: '入山規制'},
      }),
      policy,
    )!;
    expect(volcano.volcanoLevel).toBe(3);

    const invalid = publicEventDto(
      event({
        sourceId: 'power-outage',
        kind: 'power-outage',
        metadata: {households: -1, previousHouseholds: 1.5},
      }),
      policy,
    )!;
    expect(invalid.households).toBeNull();
    expect(invalid.previousHouseholds).toBeNull();
  });
});

/**
 * 🧪 停電イベントの生成。
 */
function outage(
  id: string,
  municipality: string,
  households: number,
  overrides: Partial<AtlasEvent> = {},
  metadata: Record<string, unknown> = {},
): AtlasEvent {
  return event({
    id,
    fingerprint: id,
    sourceId: 'power-outage',
    kind: 'power-outage',
    title: `停電情報 関西電力 京都府${municipality}`,
    region: `京都府${municipality}`,
    metadata: {
      company: 'kansai',
      companyName: '関西電力送配電株式会社',
      prefecture: '京都府',
      municipality,
      households,
      reportedAt: NOW,
      ...metadata,
    },
    ...overrides,
  });
}

describe('outage card aggregation', () => {
  test('aggregates same-company municipalities with change status', () => {
    const target = outage(
      'maizuru',
      '舞鶴市',
      4970,
      {},
      {
        previousHouseholds: 43560,
        previousStatus: 'active',
      },
    );
    const aggregated = outageCardMetadata(target, [
      target,
      outage(
        'fukuchiyama',
        '福知山市',
        1240,
        {status: 'resolved'},
        {
          previousHouseholds: 1240,
          previousStatus: 'active',
        },
      ),
      outage('ayabe', '綾部市', 3200, {}, {previousStatus: 'resolved'}),
      // 🚨 別事業者と古い復旧行は集約に入れない。
      outage('other-company', '大阪市', 999, {}, {company: 'tepco'}),
      outage(
        'old-resolved',
        '宮津市',
        950,
        {
          status: 'resolved',
          updatedAt: '2026-12-14T11:13:07.000Z',
          lastSeenAt: '2026-12-14T11:13:07.000Z',
        },
        {previousHouseholds: 950},
      ),
    ])!;
    expect(aggregated.outageScope).toEqual({
      companyName: '関西電力送配電株式会社',
      totalHouseholds: 8170,
      reportedAt: NOW,
    });
    expect(aggregated.outageMunicipalities).toEqual([
      {
        name: '舞鶴市',
        prefecture: '京都府',
        households: 4970,
        previousHouseholds: 43560,
        status: 'active',
        change: 'decreased',
      },
      {
        name: '綾部市',
        prefecture: '京都府',
        households: 3200,
        previousHouseholds: null,
        status: 'active',
        change: 'new',
      },
      {
        name: '福知山市',
        prefecture: '京都府',
        households: 0,
        previousHouseholds: 1240,
        status: 'resolved',
        change: 'recovered',
      },
    ]);
  });

  test('aggregation failure keeps the single event unchanged', () => {
    const target = outage('maizuru', '舞鶴市', 4970);
    const result = withOutageCardMetadata(target, () => {
      throw new Error('store unavailable');
    });
    expect(result).toBe(target);
    const noCompany = outage('x', '舞鶴市', 1, {}, {company: undefined});
    expect(outageCardMetadata(noCompany, [noCompany])).toBeNull();
  });
});

describe('display DTO fields for other kinds', () => {
  const policy = resolvePublicPolicy({
    publicSources: ['dmdss'],
    internalSources: [],
    publicEew: 'summary',
  });
  const dtoOf = (kind: AtlasEvent['kind'], metadata: Record<string, unknown>) =>
    publicEventDto(event({kind, metadata}), policy)!;

  test('tsunami height and arrival come from forecast areas', () => {
    const dto = dtoOf('tsunami', {
      grade: 'Warning',
      areas: [
        {
          name: '宮城県',
          grade: 'Warning',
          maxHeightValue: 3,
          maxHeightLabel: '3m',
          arrivalTime: '2026-12-16T12:00:00.000Z',
          arrivalLabel: '12時00分',
        },
        {
          name: '岩手県',
          grade: 'Advisory',
          maxHeightValue: 1,
          maxHeightLabel: '1m',
          arrivalTime: '2026-12-16T11:30:00.000Z',
          arrivalLabel: '11時30分',
        },
        {
          name: '解除区',
          grade: 'Cancelled',
          maxHeightValue: 10,
          arrivalTime: '2026-12-16T11:00:00.000Z',
        },
        {name: '', maxHeightValue: 99},
      ],
    });
    expect(dto.tsunamiGrade).toBe('Warning');
    // 💡 高さ・到達とも解除区を除く（高さは最大値、到達は最速値）。
    expect(dto.tsunamiHeightM).toBe(3);
    expect(dto.tsunamiHeightLabel).toBe('3m');
    expect(dto.tsunamiArrivalAt).toBe('2026-12-16T11:30:00.000Z');
    expect(dto.tsunamiArrivalLabel).toBe('11時30分');
    expect(dto.tsunamiAreas).toHaveLength(3);
  });

  test('evacuation, heat, river and hazard indicators', () => {
    const evac = dtoOf('evacuation', {
      level: 4,
      totalHouseholds: 1200,
      totalPeople: 3000,
      city: '熊本市',
      districts: [{name: '中央区', category: '避難指示', level: 4}, {name: ''}],
    });
    expect(evac.alertLevel).toBe(4);
    expect(evac.evacuationLevel).toBe(4);
    expect(evac.targetHouseholds).toBe(1200);
    expect(evac.targetPeople).toBe(3000);
    expect(evac.evacDistricts).toEqual([
      {name: '中央区', category: '避難指示', level: 4},
    ]);

    const heat = dtoOf('heat', {level: 2, maxWbgt: 33.5});
    expect(heat.alertLevel).toBe(2);
    expect(heat.wbgtMax).toBe(33.5);

    const river = dtoOf('river', {
      levelM: 5.25,
      state: '氾濫危険水位超過',
      stationName: null,
      riverName: null,
    });
    expect(river.riverLevelM).toBe(5.25);
    expect(river.riverState).toBe('氾濫危険水位超過');
    expect(river.floodDangerLevelM).toBeNull();

    const hazard = dtoOf('hazard-risk', {
      maxLevel: 4,
      maxLevelName: '危険',
      elements: {land: 4, inund: 3, flood_mesh: 99},
    });
    expect(hazard.alertLevel).toBe(4);
    expect(hazard.alertLevelName).toBe('危険');
    expect(hazard.hazardElements).toEqual({
      land: 4,
      inund: 3,
      floodMesh: null,
    });
  });

  test('warning phenomena, forecast weather and typhoon nulls', () => {
    const warning = dtoOf('warning', {
      phenomena: ['大雨警報', '洪水注意報', '大雨警報', 42],
      detailAreas: ['熊本県熊本地方'],
    });
    expect(warning.phenomena).toEqual(['大雨警報', '洪水注意報']);
    expect(warning.detailAreas).toEqual(['熊本県熊本地方']);

    const forecast = dtoOf('forecast', {
      weather: ['晴れ', '曇り'],
      tempMin: 3,
      tempMax: 14,
    });
    expect(forecast.weather).toEqual(['晴れ', '曇り']);
    expect(forecast.tempMin).toBe(3);
    expect(forecast.tempMax).toBe(14);

    // 🌀 現行metadataに中心気圧・最大風速が無い間はnullで常時存在する。
    const typhoon = dtoOf('typhoon', {phenomena: ['暴風警報']});
    expect(typhoon.centralPressureHpa).toBeNull();
    expect(typhoon.maxWindSpeedMs).toBeNull();
    expect(typhoon.phenomena).toEqual(['暴風警報']);
    const typhoonFull = dtoOf('typhoon', {
      centralPressureHpa: 950,
      maxWindSpeedMs: 40,
      maxGustSpeedMs: 55,
    });
    expect(typhoonFull.centralPressureHpa).toBe(950);
    expect(typhoonFull.maxWindSpeedMs).toBe(40);
    expect(typhoonFull.maxGustSpeedMs).toBe(55);
  });

  test('dam, tide, wave, air, telecom, road, fdma, global', () => {
    const dam = dtoOf('dam', {
      storageRate: 82.5,
      inflow: 120,
      outflow: 100,
      discharging: true,
    });
    expect(dam.damStorageRatePercent).toBe(82.5);
    expect(dam.damDischarging).toBe(true);

    const tide = dtoOf('tide', {
      levelCm: 210,
      departureCm: 30,
      maxLevelCm: 240,
      stationName: '熊本',
    });
    expect(tide.tideLevelCm).toBe(210);
    expect(tide.stationName).toBe('熊本');

    const wave = dtoOf('wave', {
      waveHeightM: 2.5,
      wavePeriodS: 8,
      waveDirectionJa: '南東',
    });
    expect(wave.waveHeightM).toBe(2.5);
    expect(wave.waveDirectionJa).toBe('南東');

    expect(dtoOf('air-quality', {pm25: 72}).pm25).toBe(72);

    const telecom = dtoOf('telecom-outage', {
      carrierName: 'NTTドコモ',
      status: 'down',
      statusLabel: '障害が発生しています',
    });
    expect(telecom.carrierName).toBe('NTTドコモ');
    expect(telecom.telecomStatus).toBe('down');
    expect(
      dtoOf('telecom-outage', {status: 'unknown'}).telecomStatus,
    ).toBeNull();

    const road = dtoOf('road-closure', {
      roadName: '国道3号',
      section: '熊本市～宇土市',
      cause: '冠水',
    });
    expect(road.roadName).toBe('国道3号');
    expect(road.roadCause).toBe('冠水');

    // 🚗 構造化諸元（規制延長は渋滞長ではない。速度・渋滞長は無い）。
    const structured = dtoOf('road-closure', {
      prefecture: '熊本県',
      roadName: '国道3号',
      roadSection: '熊本市～宇土市',
      roadSectionStart: '熊本市',
      roadSectionEnd: '宇土市',
      roadCause: '冠水',
      roadDirection: '上下線',
      roadRestrictionType: '通行止',
      roadCategory: '国道',
      roadSectionLengthKm: 0.85,
      restrictionStartedAt: '2026-12-23T10:00:00+09:00',
      restrictionScheduledEndAt: null,
    });
    expect(structured.roadSectionLengthKm).toBe(0.85);
    expect(structured.roadRestrictionType).toBe('通行止');
    expect(structured.restrictionScheduledEndAt).toBeNull();
    expect(structured.roadPrefecture).toBe('熊本県');
    expect('congestionLengthKm' in structured).toBe(false);
    expect('averageSpeedKmh' in structured).toBe(false);
    // 💡 無関係な種別へは漏れない。
    expect(dtoOf('quake', {roadName: '国道3号'}).roadName).toBeNull();

    const fdma = dtoOf('fdma-report', {
      reportNumber: 5,
      damage: {
        total: {deaths: 1, missing: 2, injuredTotal: 30, housesTotal: 100},
      },
    });
    expect(fdma.reportNumber).toBe(5);
    expect(fdma.damageTotals).toEqual({
      deaths: 1,
      missing: 2,
      injuredTotal: 30,
      housesTotal: 100,
    });

    const global = dtoOf('global-alert', {
      alertLevel: 'Orange',
      eventType: 'EQ',
      mmi: 6.5,
    });
    expect(global.globalAlertLevel).toBe('Orange');
    expect(global.mmi).toBe(6.5);
  });

  test('console-read kinds get their DTO fields (flood/tide-info/heat)', () => {
    // 🖥️ コンソール右パネルが読む種別とDTOの種別ゲートを揃える。
    const flood = dtoOf('flood', {
      levelM: 4.2,
      state: '氾濫危険水位超過',
      rain10m: 12,
      floodDangerLevelM: 4.0,
      stationName: '熊本観測所',
      riverName: '白川',
    });
    expect(flood.riverLevelM).toBe(4.2);
    expect(flood.riverState).toBe('氾濫危険水位超過');
    expect(flood.riverRain10mMm).toBe(12);
    expect(flood.floodDangerLevelM).toBe(4.0);
    expect(flood.stationName).toBe('熊本観測所');
    expect(flood.riverName).toBe('白川');

    const tideInfo = dtoOf('tide-info', {
      levelCm: 180,
      departureCm: 20,
      maxLevelCm: 200,
    });
    expect(tideInfo.tideLevelCm).toBe(180);
    expect(tideInfo.tideDepartureCm).toBe(20);
    expect(tideInfo.tideMaxLevelCm).toBe(200);

    expect(dtoOf('heat', {tempMax: 36, wbgt: 31}).tempMax).toBe(36);
    expect(dtoOf('heat', {wbgt: 31}).wbgtMax).toBe(31);
    expect(dtoOf('sediment', {phenomena: ['土砂災害警戒']}).phenomena).toEqual([
      '土砂災害警戒',
    ]);
    expect(dtoOf('warning', {weather: ['雨'], tempMax: 20}).weather).toEqual([
      '雨',
    ]);
    expect(dtoOf('userquake', {mmi: 5}).mmi).toBe(5);
    expect(dtoOf('fdma-report', {edition: 3}).reportNumber).toBe(3);
  });

  test('sourceUpdatedAt is validated, EEW mask keeps cancel flags', () => {
    expect(
      dtoOf('quake', {sourceUpdatedAt: 'not-a-date'}).sourceUpdatedAt,
    ).toBeNull();
    expect(
      dtoOf('quake', {sourceUpdatedAt: '2026-12-16T11:13:07+09:00'})
        .sourceUpdatedAt,
    ).toBe('2026-12-16T11:13:07+09:00');
    // 🌋 summaryマスクでも取消・警報の真偽は残し、詳細は落とす。
    const masked = maskEewSummary(
      event({metadata: {...EEW_METADATA, isCancel: true}}),
    );
    expect(masked.metadata.isCancel).toBe(true);
    expect(masked.metadata.isWarn).toBe(true);
    expect(masked.metadata.serial).toBeUndefined();
    expect(masked.metadata.warnAreas).toBeUndefined();
    expect(masked.magnitude).toBeNull();
  });

  test('stray metadata does not surface on unrelated kinds', () => {
    const dto = dtoOf('forecast', {
      level: 5,
      maxWbgt: 35,
      households: 100,
      centralPressureHpa: 950,
    });
    expect(dto.alertLevel).toBeNull();
    expect(dto.wbgtMax).toBeNull();
    expect(dto.households).toBeNull();
    expect(dto.centralPressureHpa).toBeNull();
  });
});
