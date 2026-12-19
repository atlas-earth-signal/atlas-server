/*
 * ------------------
 * マスターデータ配置ツールのテスト
 * ------------------
 */
import {describe, test} from 'node:test';
import {expect} from 'expect';
import {existsSync, mkdtempSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {installMasterData, staticMasterNames} from './install-master-data.ts';

function fixture(): {from: string; to: string} {
  const from = mkdtempSync(join(tmpdir(), 'atlas-master-from-'));
  const to = mkdtempSync(join(tmpdir(), 'atlas-master-to-'));
  writeFileSync(join(from, 'stations.json'), '{"stations":[]}');
  writeFileSync(join(from, 'rivers.json'), 'not json');
  writeFileSync(join(from, 'unknown-thing.json'), '{"x":1}');
  return {from, to};
}

describe('installMasterData', () => {
  test('dry-runでは書かず、未知ファイルは報告のみ', () => {
    const {from, to} = fixture();
    const summary = installMasterData(from, to, {apply: false});
    expect(summary.dryRun).toBe(true);
    expect(existsSync(join(to, 'stations.json'))).toBe(false);
    expect(summary.entries.find(e => e.name === 'stations')?.action).toBe(
      'would-copy',
    );
    expect(summary.entries.find(e => e.name === 'rivers')?.action).toBe(
      'invalid-json',
    );
    expect(summary.entries.find(e => e.name === 'volcanoes')?.action).toBe(
      'missing',
    );
    expect(summary.unknownFiles.map(u => u.file)).toEqual([
      'unknown-thing.json',
    ]);
  });

  test('applyで既知の正常JSONだけコピーし、既存は上書きしない', () => {
    const {from, to} = fixture();
    writeFileSync(join(to, 'stations.json'), '{"stations":[1]}');
    const summary = installMasterData(from, to, {apply: true});
    expect(summary.entries.find(e => e.name === 'stations')?.action).toBe(
      'exists',
    );
    expect(existsSync(join(to, 'rivers.json'))).toBe(false);
    expect(existsSync(join(to, 'unknown-thing.json'))).toBe(false);
  });

  test('実行時取得データセットは配置対象に含めない', () => {
    expect(staticMasterNames()).not.toContain('amedas');
    expect(staticMasterNames()).not.toContain('forecast-compare');
    expect(staticMasterNames()).toContain('stations');
    expect(staticMasterNames()).toHaveLength(17);
  });
});
