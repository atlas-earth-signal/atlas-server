import {describe, test} from 'node:test';
import {expect} from 'expect';
import {existsSync, mkdtempSync, readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {
  defaultEnvFile,
  extractConsoleAssets,
  compareVersions,
  parseDesktopArgs,
  parseEnvFile,
  resolveDataDir,
  selectNotifications,
  startupCommand,
} from './desktop.ts';

describe('desktop args', () => {
  test('--broadcast-window opens broadcast as an app window', () => {
    const args = parseDesktopArgs(['--broadcast-window']);
    expect(args.broadcast).toBe(true);
    expect(args.broadcastWindow).toBe(true);
    expect(args.openBrowser).toBe(true);
    expect(args.errors).toEqual([]);
  });

  test('defaults open the browser in run mode', () => {
    const args = parseDesktopArgs([]);
    expect(args.mode).toBe('run');
    expect(args.openBrowser).toBe(true);
    expect(args.errors).toEqual([]);
  });

  test('background, port and data dir parse', () => {
    const args = parseDesktopArgs([
      '--background',
      '--port',
      '9000',
      '--data-dir',
      'C:\\ATLAS data',
    ]);
    expect(args.openBrowser).toBe(false);
    expect(args.port).toBe(9000);
    expect(args.dataDir).toBe('C:\\ATLAS data');
  });

  test('--display opens the always-on display mode', () => {
    const args = parseDesktopArgs(['--background', '--display']);
    expect(args.display).toBe(true);
    expect(args.openBrowser).toBe(true);
    expect(parseDesktopArgs([]).display).toBe(false);
  });

  test('unknown args and bad ports are errors, not silent ignores', () => {
    expect(parseDesktopArgs(['--nope']).errors.length).toBe(1);
    expect(parseDesktopArgs(['--port', '0']).errors.length).toBe(1);
    expect(parseDesktopArgs(['--port']).errors.length).toBe(1);
    expect(parseDesktopArgs(['--stop', '--status']).errors.length).toBe(1);
  });
});

describe('desktop data dir', () => {
  test('windows uses LOCALAPPDATA, explicit paths win', () => {
    expect(
      resolveDataDir(
        {dataDir: null},
        {LOCALAPPDATA: 'C:\\Users\\a\\AppData\\Local'},
        'win32',
        'C:\\Users\\a',
      ),
    ).toContain('ATLAS');
    expect(
      resolveDataDir({dataDir: '/tmp/atlas-x'}, {}, 'linux', '/home/a'),
    ).toBe('/tmp/atlas-x');
    expect(resolveDataDir({dataDir: null}, {}, 'linux', '/srv/user-a')).toBe(
      '/srv/user-a/.atlas',
    );
  });
});

describe('desktop env file', () => {
  test('parses values, quotes and comments; reports broken lines', () => {
    const {values, errors} = parseEnvFile(
      ['# comment', 'ATLAS_PORT=9000', 'ATLAS_HOST="127.0.0.1"', 'broken'].join(
        '\n',
      ),
    );
    expect(values.ATLAS_PORT).toBe('9000');
    expect(values.ATLAS_HOST).toBe('127.0.0.1');
    expect(errors.length).toBe(1);
  });

  test('default env file is loopback and dry-run', () => {
    const text = defaultEnvFile(8787);
    expect(text).toContain('ATLAS_HOST=127.0.0.1');
    expect(text).toContain('ATLAS_PORT=8787');
    expect(text).toContain('ATLAS_DELIVERY_MODE=dry-run');
    expect(parseEnvFile(text).errors).toEqual([]);
  });
});

describe('desktop console extraction', () => {
  test('extracts once and reuses the fingerprint directory', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'atlas-desktop-'));
    const assets = [
      {name: 'console/index.html', data: new TextEncoder().encode('<html>')},
      {
        name: 'console/assets/app.js',
        data: new TextEncoder().encode('console.log(1)'),
      },
    ];
    const first = extractConsoleAssets(assets, dataDir);
    expect(readFileSync(join(first, 'index.html'), 'utf8')).toBe('<html>');
    expect(existsSync(join(first, 'assets', 'app.js'))).toBe(true);
    expect(extractConsoleAssets(assets, dataDir)).toBe(first);
    const changed = extractConsoleAssets(
      [{name: 'console/index.html', data: new TextEncoder().encode('<v2>')}],
      dataDir,
    );
    expect(changed).not.toBe(first);
  });

  test('rejects asset names that escape the console directory', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'atlas-desktop-'));
    expect(() =>
      extractConsoleAssets(
        [{name: 'console/../evil.txt', data: new Uint8Array()}],
        dataDir,
      ),
    ).toThrow(/不正/);
  });
});

describe('desktop notifications', () => {
  const event = (id: string, severity = 'high', status = 'active') => ({
    id,
    title: `event ${id}`,
    severity,
    status,
  });

  test('initial batch is recorded without notifying', () => {
    const result = selectNotifications([event('a')], new Set(), true);
    expect(result.notify).toEqual([]);
    expect(result.seen.has('a')).toBe(true);
  });

  test('only new active high/critical events notify, capped at 3', () => {
    const seen = new Set(['old']);
    const result = selectNotifications(
      [
        event('old'),
        event('low', 'medium'),
        event('done', 'critical', 'resolved'),
        event('n1'),
        event('n2', 'critical'),
        event('n3'),
        event('n4'),
      ],
      seen,
      false,
    );
    expect(result.notify.map(e => e.id)).toEqual(['n1', 'n2', 'n3']);
  });
});

describe('desktop startup command', () => {
  test('quotes the exe path and starts in background', () => {
    expect(startupCommand('C:\\Program Files\\ATLAS\\ATLAS.exe')).toBe(
      '"C:\\Program Files\\ATLAS\\ATLAS.exe" --background',
    );
  });
});

describe('compareVersions', () => {
  test('compares numeric version parts', () => {
    expect(compareVersions('0.2.0', '0.1.9')).toBeGreaterThan(0);
    expect(compareVersions('v0.1.0', '0.1.0')).toBe(0);
    expect(compareVersions('0.1.0', '0.2.0')).toBeLessThan(0);
  });
});
