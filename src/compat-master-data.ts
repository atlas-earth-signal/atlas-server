/* ==============================
   互換マスターデータ定義
   ============================== */
import type {Obj} from './compat-dto.ts';

/**
 * ------------------
 * 互換マスター1データセットの定義。名前・取得元・内部専用かどうかを持つ。
 * ------------------
 */
export interface MasterDataset {
  name: string;
  description: string;
  runtime: 'amedas' | 'forecast-compare' | null;
  internalByDefault: boolean;
}
/**
 * ------------------
 * 互換APIが配信するマスターデータセットの全定義。
 * ------------------
 */
export const MASTER_DATASETS: readonly MasterDataset[] = [
  {
    name: 'stations',
    description: '震度観測点',
    runtime: null,
    internalByDefault: false,
  },
  {
    name: 'station-prefs',
    description: '観測点の都道府県',
    runtime: null,
    internalByDefault: false,
  },
  {
    name: 'tsunami-stations',
    description: '津波観測点',
    runtime: null,
    internalByDefault: false,
  },
  {
    name: 'tsunami-zones',
    description: '津波予報区代表点',
    runtime: null,
    internalByDefault: false,
  },
  {
    name: 'coastline',
    description: '津波予報区海岸線',
    runtime: null,
    internalByDefault: false,
  },
  {
    name: 'eew-polygons',
    description: '緊急地震速報細分区域',
    runtime: null,
    internalByDefault: false,
  },
  {
    name: 'volcanoes',
    description: '火山代表点',
    runtime: null,
    internalByDefault: false,
  },
  {
    name: 'rivers',
    description: '河川ライン',
    runtime: null,
    internalByDefault: false,
  },
  {
    name: 'amedas',
    description: 'アメダス観測所表',
    runtime: 'amedas',
    internalByDefault: false,
  },
  {
    name: 'forecast-compare',
    description: '天気予報くらべ',
    runtime: 'forecast-compare',
    internalByDefault: false,
  },
  {
    name: 'municipalities',
    description: '市区町村',
    runtime: null,
    internalByDefault: false,
  },
  {
    name: 'primary-areas',
    description: '一次細分区域',
    runtime: null,
    internalByDefault: false,
  },
  {
    name: 'municipality-polygons',
    description: '市区町村ポリゴン',
    runtime: null,
    internalByDefault: false,
  },
  {
    name: 'prefectures',
    description: '都道府県',
    runtime: null,
    internalByDefault: false,
  },
  {
    name: 'world-countries',
    description: '世界各国',
    runtime: null,
    internalByDefault: false,
  },
  {
    name: 'world-regions',
    description: '世界地域',
    runtime: null,
    internalByDefault: false,
  },
  {
    name: 'taiwan-admin',
    description: '台湾行政区',
    runtime: null,
    internalByDefault: false,
  },
  {
    name: 'marine-areas',
    description: '海上予報区',
    runtime: null,
    internalByDefault: false,
  },
  {
    name: 'aegis-boundaries',
    description: '境界データ',
    runtime: null,
    internalByDefault: true,
  },
];
/**
 * ------------------
 * マスターデータセットを名前で引くための索引。
 * ------------------
 */
export const MASTER_BY_NAME = new Map(MASTER_DATASETS.map(d => [d.name, d]));

/*
 * ------------------
 * 47地点表
 * ------------------
 */
/* ------------------
   JMA予報官署コード付き都道府県庁所在地で、forecast-compare
   クライアントが検証する順序。マスターディレクトリの運用者ファイル
   forecast-capitals.json（city/office/lat/lonの47件）が、
   クライアント表と食い違う場合にこの表を上書きする。
   ------------------ */
/**
 * ------------------
 * 予報比較の対象都市。緯度・経度と表示名を持つ。
 * ------------------
 */
export interface ForecastCapital {
  city: string;
  office: string;
  lat: number;
  lon: number;
}
/**
 * ------------------
 * 予報比較（forecast-compare）の対象都市一覧。
 * ------------------
 */
export const FORECAST_CAPITALS: readonly ForecastCapital[] = [
  {city: '札幌', office: '016000', lat: 43.06, lon: 141.35},
  {city: '青森', office: '020000', lat: 40.82, lon: 140.75},
  {city: '盛岡', office: '030000', lat: 39.7, lon: 141.15},
  {city: '仙台', office: '040000', lat: 38.27, lon: 140.87},
  {city: '秋田', office: '050000', lat: 39.72, lon: 140.1},
  {city: '山形', office: '060000', lat: 38.24, lon: 140.36},
  {city: '福島', office: '070000', lat: 37.75, lon: 140.47},
  {city: '水戸', office: '080000', lat: 36.34, lon: 140.45},
  {city: '宇都宮', office: '090000', lat: 36.57, lon: 139.88},
  {city: '前橋', office: '100000', lat: 36.39, lon: 139.06},
  {city: 'さいたま', office: '110000', lat: 35.86, lon: 139.65},
  {city: '千葉', office: '120000', lat: 35.61, lon: 140.12},
  {city: '東京', office: '130000', lat: 35.69, lon: 139.69},
  {city: '横浜', office: '140000', lat: 35.45, lon: 139.64},
  {city: '甲府', office: '190000', lat: 35.66, lon: 138.57},
  {city: '長野', office: '200000', lat: 36.65, lon: 138.18},
  {city: '新潟', office: '150000', lat: 37.92, lon: 139.06},
  {city: '富山', office: '160000', lat: 36.7, lon: 137.21},
  {city: '金沢', office: '170000', lat: 36.59, lon: 136.63},
  {city: '福井', office: '180000', lat: 36.07, lon: 136.22},
  {city: '岐阜', office: '210000', lat: 35.42, lon: 136.76},
  {city: '静岡', office: '220000', lat: 34.98, lon: 138.38},
  {city: '名古屋', office: '230000', lat: 35.18, lon: 136.91},
  {city: '津', office: '240000', lat: 34.72, lon: 136.51},
  {city: '大津', office: '250000', lat: 35.02, lon: 135.85},
  {city: '京都', office: '260000', lat: 35.02, lon: 135.76},
  {city: '大阪', office: '270000', lat: 34.69, lon: 135.5},
  {city: '神戸', office: '280000', lat: 34.69, lon: 135.2},
  {city: '奈良', office: '290000', lat: 34.69, lon: 135.83},
  {city: '和歌山', office: '300000', lat: 34.23, lon: 135.17},
  {city: '鳥取', office: '310000', lat: 35.5, lon: 134.24},
  {city: '松江', office: '320000', lat: 35.47, lon: 133.05},
  {city: '岡山', office: '330000', lat: 34.66, lon: 133.92},
  {city: '広島', office: '340000', lat: 34.4, lon: 132.46},
  {city: '山口', office: '350000', lat: 34.19, lon: 131.47},
  {city: '徳島', office: '360000', lat: 34.07, lon: 134.56},
  {city: '高松', office: '370000', lat: 34.34, lon: 134.05},
  {city: '松山', office: '380000', lat: 33.84, lon: 132.77},
  {city: '高知', office: '390000', lat: 33.55, lon: 133.53},
  {city: '福岡', office: '400000', lat: 33.61, lon: 130.42},
  {city: '佐賀', office: '410000', lat: 33.25, lon: 130.3},
  {city: '長崎', office: '420000', lat: 32.79, lon: 129.87},
  {city: '熊本', office: '430000', lat: 32.79, lon: 130.74},
  {city: '大分', office: '440000', lat: 33.24, lon: 131.61},
  {city: '宮崎', office: '450000', lat: 31.91, lon: 131.42},
  {city: '鹿児島', office: '460100', lat: 31.59, lon: 130.56},
  {city: '那覇', office: '471000', lat: 26.21, lon: 127.68},
];
/**
 * ------------------
 * 予報比較で使う気象モデル名の一覧。
 * ------------------
 */
export const COMPARE_MODELS = [
  'ecmwf_ifs025',
  'gfs_seamless',
  'jma_seamless',
] as const;
/**
 * ------------------
 * 予報比較で使える気象モデル名。
 * ------------------
 */
export type CompareModel = (typeof COMPARE_MODELS)[number];
/**
 * ------------------
 * 予報比較の1日分（対象日と前日）の組。欠ける場合はnull。
 * ------------------
 */
export type DayPair = [Obj, Obj] | null;

/**
 * ------------------
 * 実行時に取得するマスター（アメダス等）のキャッシュ1件分。
 * ------------------
 */
export interface RuntimeCache {
  body: string;
  fetchedAtMs: number;
  stale: boolean;
}
