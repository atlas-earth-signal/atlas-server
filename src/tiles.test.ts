import {describe, test} from 'node:test';
import {expect} from 'expect';
import {mkdirSync, mkdtempSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {
  SqliteDatabase,
  createLogger,
  parseConfig,
  Store,
} from '@atlas-earth-signal/earth-signal-core';
import {createApp} from './app.ts';
import {handleTileRequest, isValidTileCoord, TileSource} from './tiles.ts';

// ------------------
// このテスト用に生成した1x1透明PNG（第三者データなし）。
// ------------------
const PNG_1PX = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=',
  'base64',
);

function fixtureDir(): string {
  const root = mkdtempSync(join(tmpdir(), 'atlas-tiles-'));
  mkdirSync(join(root, '5', '27'), {recursive: true});
  writeFileSync(join(root, '5', '27', '12.png'), PNG_1PX);
  mkdirSync(join(root, '5', '27'), {recursive: true});
  writeFileSync(
    join(root, '5', '27', '13.jpg'),
    Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
  );
  return root;
}

function fixtureMbtiles(): string {
  const dir = mkdtempSync(join(tmpdir(), 'atlas-mbtiles-'));
  const path = join(dir, 'test.mbtiles');
  const db = new SqliteDatabase(path);
  db.exec('CREATE TABLE metadata (name TEXT, value TEXT)');
  db.exec(
    'CREATE TABLE tiles (zoom_level INTEGER, tile_column INTEGER, ' +
      'tile_row INTEGER, tile_data BLOB)',
  );
  const meta = db.prepare('INSERT INTO metadata VALUES (?, ?)');
  meta.run('format', 'png');
  meta.run('attribution', 'Fixture attribution');
  meta.run('minzoom', '5');
  meta.run('maxzoom', '14');
  // ------------------
  // XYZ 5/27/12はTMS行 2^5-1-12 = 19。
  // ------------------
  db.prepare('INSERT INTO tiles VALUES (?, ?, ?, ?)').run(5, 27, 19, PNG_1PX);
  db.close();
  return path;
}

describe('self-hosted tile source', () => {
  test('directory source serves XYZ tiles with content types', () => {
    const source = new TileSource(fixtureDir(), 'Dir attribution');
    expect(source.info.kind).toBe('directory');
    expect(source.info.attribution).toBe('Dir attribution');
    const png = source.get(5, 27, 12);
    expect(png?.contentType).toBe('image/png');
    expect([...png!.bytes.subarray(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
    expect(source.get(5, 27, 13)?.contentType).toBe('image/jpeg');
    expect(source.get(5, 27, 14)).toBeNull();
    expect(source.get(5, 99, 12)).toBeNull();
    source.close();
  });

  test('mbtiles source flips TMS rows and reads metadata', () => {
    const source = new TileSource(fixtureMbtiles());
    expect(source.info).toMatchObject({
      kind: 'mbtiles',
      format: 'png',
      attribution: 'Fixture attribution',
      minZoom: 5,
      maxZoom: 14,
    });
    expect(source.get(5, 27, 12)?.contentType).toBe('image/png');
    // ------------------
    // TMS行自体がXYZとして到達可能であってはならない。
    // ------------------
    expect(source.get(5, 27, 19)).toBeNull();
    source.close();
    // ------------------
    // 帰属表示の上書きがメタデータに勝つ。
    // ------------------
    const overridden = new TileSource(fixtureMbtiles(), 'Override');
    expect(overridden.info.attribution).toBe('Override');
    overridden.close();
  });

  test('missing or invalid source fails fast', () => {
    expect(() => new TileSource('/nonexistent/tiles')).toThrow(/存在しません/);
    const dir = mkdtempSync(join(tmpdir(), 'atlas-notmb-'));
    const path = join(dir, 'x.mbtiles');
    const db = new SqliteDatabase(path);
    db.exec('CREATE TABLE other (a TEXT)');
    db.close();
    expect(() => new TileSource(path)).toThrow(/tiles テーブルがありません/);
  });

  test('coordinate validation', () => {
    expect(isValidTileCoord(0, 0, 0)).toBe(true);
    expect(isValidTileCoord(5, 31, 31)).toBe(true);
    expect(isValidTileCoord(5, 32, 0)).toBe(false);
    expect(isValidTileCoord(-1, 0, 0)).toBe(false);
    expect(isValidTileCoord(23, 0, 0)).toBe(false);
    expect(isValidTileCoord(5.5, 0, 0)).toBe(false);
  });

  test('HTTP handler: cache headers, ETag 304, 404s, traversal', async () => {
    const source = new TileSource(fixtureDir());
    const req = (path: string, headers: Record<string, string> = {}) =>
      new Request(`http://x${path}`, {headers});

    const ok = handleTileRequest(
      source,
      '/tiles/5/27/12.png',
      req('/tiles/5/27/12.png'),
    )!;
    expect(ok.status).toBe(200);
    expect(ok.headers.get('content-type')).toBe('image/png');
    expect(ok.headers.get('cache-control')).toContain('max-age=86400');
    const etag = ok.headers.get('etag')!;
    expect(etag).toMatch(/^"[0-9a-f]{32}"$/);

    const cached = handleTileRequest(
      source,
      '/tiles/5/27/12.png',
      req('/tiles/5/27/12.png', {'if-none-match': etag}),
    )!;
    expect(cached.status).toBe(304);

    for (const path of [
      // ------------------
      // 存在しないタイル
      // ------------------
      '/tiles/5/27/99.png',
      // ------------------
      // 範囲外
      // ------------------
      '/tiles/5/99/12.png',
      // ------------------
      // トラバーサル
      // ------------------
      '/tiles/../etc/passwd',
      // ------------------
      // トラバーサル
      // ------------------
      '/tiles/5/27/../../secret',
      // ------------------
      // 未対応拡張子
      // ------------------
      '/tiles/5/27/12.gif',
      // ------------------
      // ゴミ
      // ------------------
      '/tiles/abc',
    ]) {
      expect(handleTileRequest(source, path, req(path))!.status).toBe(404);
    }
    expect(
      handleTileRequest(source, '/api/v1/events', req('/api/v1/events')),
    ).toBeNull();
    expect(
      handleTileRequest(null, '/tiles/5/27/12.png', req('/tiles/5/27/12.png'))!
        .status,
    ).toBe(404);
    source.close();
  });

  test('app wiring: /tiles served, console-config advertises layer, no path leak', async () => {
    const dir = fixtureDir();
    const store = new Store(':memory:');
    const config = parseConfig({ATLAS_MAP_TILE_SOURCE: dir});
    // ------------------
    // ソースを設定するとそれが既定レイヤーになる。
    // ------------------
    expect(config.mapTileLayer).toBe('self-hosted');
    const app = createApp({
      store,
      config,
      logger: createLogger('test', () => {}),
    });
    const tile = await app.handle(new Request('http://x/tiles/5/27/12.png'));
    expect(tile.status).toBe(200);
    const cfg = (await (
      await app.handle(new Request('http://x/api/v1/console-config'))
    ).json()) as {
      map: {defaultLayer: string; selfHosted: unknown};
    };
    expect(cfg.map.defaultLayer).toBe('self-hosted');
    expect(cfg.map.selfHosted).toMatchObject({format: 'png'});
    expect(JSON.stringify(cfg)).not.toContain(dir);
    store.close();
  });

  test('config: self-hosted layer requires a source', () => {
    expect(() => parseConfig({ATLAS_MAP_TILE_LAYER: 'self-hosted'})).toThrow();
    expect(parseConfig({}).mapTileLayer).toBe('gsi-pale');
    expect(parseConfig({ATLAS_MAP_TILE_SOURCE: '/tiles'}).mapTileLayer).toBe(
      'self-hosted',
    );
    expect(
      parseConfig({
        ATLAS_MAP_TILE_SOURCE: '/tiles',
        ATLAS_MAP_TILE_LAYER: 'osm',
      }).mapTileLayer,
    ).toBe('osm');
  });
});
