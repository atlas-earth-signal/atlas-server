#!/usr/bin/env node
/**
 * ------------------------------------------------------------------
 * 復元訓練: 現在のDBをバックアップして復元できることを証明する。
 *
 *   node scripts/restore-drill.ts [--db ./atlas.db] [--work <dir>]
 *
 * スクラッチディレクトリへバックアップし（ソースDBは読むだけ）、
 * 完全性＋マニフェストを検証し、復元し、結果を実Storeで開き
 * （マイグレーション含む）、保留中配信ジョブが再オープン後も残ることを
 * 確認する（再起動復旧）。アップグレード後と定期的に実行すること。
 * テストしていないバックアップはバックアップではない。
 * ------------------------------------------------------------------
 */
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {restoreDrill} from '../src/ops-db.ts';

import {parseArgs} from './cli-args.ts';

if (process.argv.includes('--help') || process.argv.includes('-h')) {
  console.log(
    '使い方: node scripts/restore-drill.ts [--db <atlas.db>] [--work <作業ディレクトリ>]\n' +
      '元DBは読み取りのみ。バックアップ→検証→復元→起動相当のオープンまでを通しで確認します。',
  );
  process.exit(0);
}

let parsed;
try {
  parsed = parseArgs(process.argv.slice(2), {
    valueFlags: ['--db', '--work'],
    boolFlags: [],
  });
  if (parsed.positional.length) {
    throw new Error(`位置引数は使えません: ${parsed.positional.join(' ')}`);
  }
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(2);
}
const dbPath =
  parsed.values.get('--db') ?? process.env.ATLAS_DB_PATH ?? './atlas.db';
const workDir =
  parsed.values.get('--work') ??
  mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'atlas-restore-drill-'));

try {
  console.log(`復元ドリルを実行しています（元DBは読み取りのみ）: ${dbPath}`);
  const result = restoreDrill(dbPath, workDir);
  console.log('復元ドリル成功');
  console.log(`  バックアップ: ${result.backupPath}`);
  console.log(`  復元先:       ${result.restoredPath}`);
  console.log(
    `  スキーマ版 v${result.report.schemaVersion} / イベント ${result.eventsVisible}件 / ` +
      `集約待ち ${result.pendingDigestItems}件`,
  );
  console.log('  配信待ちジョブは再起動後も残ります: 確認済み');
} catch (err) {
  console.error(
    `復元ドリル失敗: ${err instanceof Error ? err.message : String(err)}`,
  );
  process.exit(1);
}
