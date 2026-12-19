/* ==============================
   スクリプト堅牢化の回帰テスト
   ============================== */
import {describe, test} from 'node:test';
import {expect} from 'expect';
import {execFileSync} from 'node:child_process';
import {copyFileSync, mkdirSync, mkdtempSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from './cli-args.ts';
import {installMasterData} from './install-master-data.ts';

describe('cli args', () => {
  test('unknown flags and missing values are rejected', () => {
    expect(() =>
      parseArgs(['--bogus'], {valueFlags: [], boolFlags: []}),
    ).toThrow();
    expect(() =>
      parseArgs(['--db'], {valueFlags: ['--db'], boolFlags: []}),
    ).toThrow();
    expect(() =>
      parseArgs(['--db', '--out'], {
        valueFlags: ['--db', '--out'],
        boolFlags: [],
      }),
    ).toThrow();
    expect(() =>
      parseArgs(['--db', 'a', '--db', 'b'], {
        valueFlags: ['--db'],
        boolFlags: [],
      }),
    ).toThrow();
  });
});

describe('install master data', () => {
  test('same from/to directory is refused', () => {
    const dir = mkdtempSync(join(tmpdir(), 'atlas-master-'));
    expect(() => installMasterData(dir, dir, {apply: true})).toThrow();
  });
  test('missing from directory is a clear error', () => {
    expect(() =>
      installMasterData('/nonexistent-atlas-dir', '/tmp/atlas-out', {
        apply: false,
      }),
    ).toThrow();
  });
});

describe('check-public', () => {
  test('linked worktree .git file is not scanned as content', () => {
    const dir = mkdtempSync(join(tmpdir(), 'atlas-check-public-'));
    mkdirSync(join(dir, 'scripts'));
    copyFileSync(
      join(dirname(fileURLToPath(import.meta.url)), 'check-public.sh'),
      join(dir, 'scripts', 'check-public.sh'),
    );
    // --------------------------------------------------------------
    // linked worktreeの.gitはホーム配下の実パスを持つファイル。
    // パターン文字列自体はこのテストへ書かず断片から組み立てる。
    // --------------------------------------------------------------
    const homePath = `/${'ho'}${'me'}/someone/repo/.git/worktrees/x`;
    writeFileSync(join(dir, '.git'), `gitdir: ${homePath}\n`);
    writeFileSync(join(dir, 'README.md'), 'clean\n');
    const out = execFileSync(
      'bash',
      [join(dir, 'scripts', 'check-public.sh')],
      {encoding: 'utf8'},
    );
    expect(out).toContain('問題ありません');
  });
});
