import {createHash} from 'node:crypto';
import {existsSync, readFileSync, realpathSync, statSync} from 'node:fs';
import {join, resolve, sep} from 'node:path';
import {SqliteDatabase} from '@atlas-earth-signal/earth-signal-core';

/**
 * ------------------------------------------------------------------
 * 自前ホスト地図タイル。ATLASサーバー自身が配信し、コンソール地図が
 * タイル提供元へ連絡せず完全にオフライン／LANで動くようにする。
 *
 * 対応ソース（ATLAS_MAP_TILE_SOURCEから自動検出）:
 * - XYZタイルのディレクトリ: {z}/{x}/{y}.png|jpg|jpeg|webp — 大半の
 *   タイル生成器が出力する形式で、rsync／検査は容易だが小ファイルが多い。
 * - MBTilesファイル（.mbtiles）: 単一SQLiteファイル（TMSのy反転は
 *   ここで処理）で、1成果物としてコピー／バックアップしやすい。
 *   metadataテーブルがあれば形式／帰属表示／ズーム範囲を供給する。
 * PMTilesは検討して見送った: 利点（1ファイル、静的ホスティング）は、
 * 既にSQLiteを動かすサーバーではMBTilesで既にカバーでき、HTTP range
 * リクエストのディレクトリ解析（またはクライアントライブラリ）が必要なため。
 * ライセンス済みデータからのタイル構築はdocs/self-hosted-tiles.md参照。
 * タイルデータはATLASに同梱しない。
 *
 * タイルはコンソール自体や/api/v1/console-configと同様に無認証配信される:
 * コンソールへ到達できる誰に見せてもよいタイル以外を指さないこと。
 * ------------------------------------------------------------------
 */

export interface TileSourceInfo {
  kind: 'directory' | 'mbtiles';
  format: 'png' | 'jpg' | 'webp';
  attribution: string | null;
  minZoom: number;
  maxZoom: number;
}

/**
 * ------------------
 * タイル1件の取得結果。本文バイト・Content-Type・ETagを持つ。
 * ------------------
 */
export interface TileResult {
  bytes: Uint8Array;
  contentType: string;
  etag: string;
}

const CONTENT_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
};

const MAX_ZOOM = 22;
/*
 * ------------------
 * タイル1件のサイズ上限（巨大ファイルの全量読み防止）
 * ------------------
 */
const MAX_TILE_BYTES = 8 * 1024 * 1024;

/**
 * ------------------
 * XYZタイル座標が範囲内か。ズーム上限とx／yの範囲を検証する。
 * ------------------
 */
export function isValidTileCoord(z: number, x: number, y: number): boolean {
  return (
    Number.isInteger(z) &&
    Number.isInteger(x) &&
    Number.isInteger(y) &&
    z >= 0 &&
    z <= MAX_ZOOM &&
    x >= 0 &&
    y >= 0 &&
    x < 2 ** z &&
    y < 2 ** z
  );
}

function etagFor(bytes: Uint8Array): string {
  return `"${createHash('sha256').update(bytes).digest('hex').slice(0, 32)}"`;
}

/**
 * ------------------
 * 自前ホストタイルの読み取り元。XYZディレクトリとMBTilesの両方を開ける。
 * ------------------
 */
export class TileSource {
  readonly info: TileSourceInfo;
  private readonly root: string;
  private readonly db: SqliteDatabase | null;

  /**
   * -----------------------------------------------------------------
   * タイルソースを開く。パスが欠けているか使用可能なタイルソースでない場合、
   * 運用者が読めるメッセージで投げる（黙って空白の地図にせず起動時に
   * 即座に失敗させる）。
   * -----------------------------------------------------------------
   */
  constructor(path: string, attributionOverride?: string | null) {
    if (!existsSync(path)) {
      throw new Error(
        `ATLAS_MAP_TILE_SOURCE=${path} が存在しません。` +
          'タイルディレクトリ（{z}/{x}/{y}.png 形式）か .mbtiles ファイルのパスを指定してください。',
      );
    }
    const st = statSync(path);
    if (st.isDirectory()) {
      /*
       * ------------------
       * ルート自体の実パスを基準にする（symlink先は許可）
       * ------------------
       */
      this.root = realpathSync(path);
      this.db = null;
      this.info = {
        kind: 'directory',
        format: 'png',
        attribution: attributionOverride ?? null,
        minZoom: 0,
        maxZoom: MAX_ZOOM,
      };
      return;
    }
    if (!st.isFile()) {
      throw new Error(
        `ATLAS_MAP_TILE_SOURCE=${path} はファイルでもディレクトリでもありません。タイルディレクトリか .mbtiles ファイルを指定してください。`,
      );
    }
    this.root = resolve(path);
    let db: SqliteDatabase;
    try {
      db = new SqliteDatabase(path, {readOnly: true});
    } catch (err) {
      throw new Error(
        `ATLAS_MAP_TILE_SOURCE=${path} をMBTiles/SQLiteファイルとして開けませんでした` +
          `（${err instanceof Error ? err.message : String(err)}）。` +
          'ファイル形式と読み取り権限を確認してください。',
      );
    }
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type IN ('table','view')")
      .all() as {name: string}[];
    if (!tables.some(t => t.name === 'tiles')) {
      db.close();
      throw new Error(
        `ATLAS_MAP_TILE_SOURCE=${path} に tiles テーブルがありません。` +
          'MBTilesファイルかタイルディレクトリを指定してください。',
      );
    }
    /* ------------------
       必要カラムが無いtilesビュー／テーブルは、取得時の例外でなく
       起動時エラーにする。
       ------------------ */
    const columns = (
      db.prepare('PRAGMA table_info(tiles)').all() as {name: string}[]
    ).map(c => c.name);
    if (
      !['zoom_level', 'tile_column', 'tile_row', 'tile_data'].every(c =>
        columns.includes(c),
      )
    ) {
      db.close();
      throw new Error(
        `ATLAS_MAP_TILE_SOURCE=${path} の tiles テーブルに必要カラム` +
          '（zoom_level/tile_column/tile_row/tile_data）がありません。',
      );
    }
    const meta = new Map<string, string>();
    if (tables.some(t => t.name === 'metadata')) {
      for (const row of db
        .prepare('SELECT name, value FROM metadata')
        .all() as {name: unknown; value: unknown}[]) {
        if (typeof row.name === 'string' && typeof row.value === 'string') {
          meta.set(row.name, row.value);
        }
      }
    }
    const formatRaw = (meta.get('format') ?? 'png').toLowerCase();
    if (!['png', 'jpg', 'jpeg', 'webp'].includes(formatRaw)) {
      db.close();
      throw new Error(
        `ATLAS_MAP_TILE_SOURCE=${path} の format=${formatRaw} は未対応です` +
          '（png/jpg/webpのみ。ベクタタイルは配信できません）。',
      );
    }
    const format =
      formatRaw === 'jpg' || formatRaw === 'jpeg'
        ? 'jpg'
        : formatRaw === 'webp'
          ? 'webp'
          : 'png';
    const zoom = (key: string, fallback: number) => {
      const n = Number(meta.get(key));
      return Number.isInteger(n) && n >= 0 && n <= MAX_ZOOM ? n : fallback;
    };
    const minZoom = zoom('minzoom', 0);
    const maxZoom = Math.max(minZoom, zoom('maxzoom', MAX_ZOOM));
    this.db = db;
    this.info = {
      kind: 'mbtiles',
      format,
      attribution: attributionOverride ?? meta.get('attribution') ?? null,
      minZoom,
      maxZoom,
    };
  }

  /**
   * ------------------
   * XYZタイル1件を取得する。存在しない／不正ならnull。
   * ------------------
   */
  get(z: number, x: number, y: number): TileResult | null {
    if (!isValidTileCoord(z, x, y)) return null;
    if (this.db) {
      // ------------------
      // MBTilesはTMS行を保存する: tile_rowはXYZのyに対して反転している。
      // ------------------
      const tmsY = 2 ** z - 1 - y;
      const row = this.db
        .prepare(
          'SELECT tile_data AS data FROM tiles ' +
            'WHERE zoom_level = ? AND tile_column = ? AND tile_row = ?',
        )
        .get(z, x, tmsY) as {data: Uint8Array} | null;
      if (!row?.data?.length || row.data.length > MAX_TILE_BYTES) return null;
      const bytes = new Uint8Array(row.data);
      return {
        bytes,
        contentType: CONTENT_TYPES[this.info.format]!,
        etag: etagFor(bytes),
      };
    }
    // ----------------------------------------------------------------
    // ディレクトリソース。座標は検証済み整数だが、タイルファイルや
    // サブディレクトリがシンボリックリンクだとルート外を読めてしまう。
    // 無認証配信のため、実パスがルート配下の場合だけ配信する
    // （ルート自体がsymlinkなのは許可。内部の外部symlinkは不可）。
    // ----------------------------------------------------------------
    for (const ext of ['png', 'jpg', 'jpeg', 'webp']) {
      const candidate = resolve(
        join(this.root, String(z), String(x), `${y}.${ext}`),
      );
      if (!candidate.startsWith(this.root + sep)) return null;
      try {
        const real = realpathSync(candidate);
        if (!real.startsWith(this.root + sep)) continue;
        const st = statSync(real);
        if (!st.isFile() || st.size > MAX_TILE_BYTES) continue;
        const bytes = readFileSync(real);
        if (!bytes.length) continue;
        return {
          bytes: new Uint8Array(bytes),
          contentType: CONTENT_TYPES[ext]!,
          etag: etagFor(bytes),
        };
      } catch {
        continue;
      }
    }
    return null;
  }

  close(): void {
    this.db?.close();
  }
}

/**
 * -------------------------------------------------------------
 * タイルリクエストを配信する: GET /tiles/{z}/{x}/{y}[.png|.jpg|.webp]
 * パスがタイルパスで全くない場合はnullを返す。
 * -------------------------------------------------------------
 */
export function handleTileRequest(
  source: TileSource | null,
  path: string,
  req: Request,
): Response | null {
  const match = path.match(
    /^\/tiles\/(\d+)\/(\d+)\/(\d+)(?:\.(?:png|jpe?g|webp))?$/,
  );
  if (!match) {
    // --------------------------------------------------------------
    // /tiles/配下のそれ以外（URL正規化を生き残ったトラバーサル試行を含む）は
    // 素の404であり、決してファイル読み取りにしない。
    // --------------------------------------------------------------
    return path.startsWith('/tiles/')
      ? new Response(
          'タイルが見つかりません。ズームと座標を確認してください。',
          {
            status: 404,
            headers: {
              'Content-Type': 'text/plain; charset=utf-8',
              'X-Content-Type-Options': 'nosniff',
            },
          },
        )
      : null;
  }
  if (!source)
    return new Response(
      'タイルが見つかりません。ズームと座標を確認してください。',
      {
        status: 404,
        headers: {
          'Content-Type': 'text/plain; charset=utf-8',
          'X-Content-Type-Options': 'nosniff',
        },
      },
    );
  const tile = source.get(Number(match[1]), Number(match[2]), Number(match[3]));
  if (!tile)
    return new Response(
      'タイルが見つかりません。ズームと座標を確認してください。',
      {
        status: 404,
        headers: {
          'Content-Type': 'text/plain; charset=utf-8',
          'X-Content-Type-Options': 'nosniff',
        },
      },
    );
  const headers = {
    'Content-Type': tile.contentType,
    ETag: tile.etag,
    // ------------------
    // タイルは滅多に変わらない。ブラウザに1日キャッシュさせ再検証させる。
    // ------------------
    'Cache-Control': 'public, max-age=86400, stale-while-revalidate=604800',
    'X-Content-Type-Options': 'nosniff',
  };
  const inm = req.headers.get('if-none-match');
  if (
    inm &&
    inm
      .split(',')
      .map(s => s.trim())
      .includes(tile.etag)
  ) {
    return new Response(null, {status: 304, headers});
  }
  return new Response(tile.bytes as BodyInit, {headers});
}
