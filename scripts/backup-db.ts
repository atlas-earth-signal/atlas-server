#!/usr/bin/env node
/**
 * ------------------------------------------------------------------
 * ATLASデータベースのオンラインバックアップ（サーバー稼働中でも安全）。
 *
 *   node scripts/backup-db.ts [--db ./atlas.db] [--out <file|dir>]
 *
 * 既定: ATLAS_DB_PATH（または./atlas.db）-> ./backups/atlas-backup-<JST>.db
 * と.manifest.jsonサイドカー（sha256、スキーマ版、テーブル件数）。
 * VACUUM INTOを使うためWAL内容も一貫して含まれる。サーバー稼働中に
 * atlas.dbだけをコピーしては決してならない。
 * ------------------------------------------------------------------
 */
import {statSync} from 'node:fs';
import {join} from 'node:path';
import {backupDb, defaultBackupName} from '../src/ops-db.ts';

import {parseArgs} from './cli-args.ts';

if (process.argv.includes('--help') || process.argv.includes('-h')) {
  console.log(
    '使い方: node scripts/backup-db.ts [--db <atlas.db>] [--out <ファイル|ディレクトリ>]\n' +
      '既定: ATLAS_DB_PATH（無ければ ./atlas.db）を ./backups/ に日時付きでバックアップします。' +
      'サーバー稼働中でも安全です。',
  );
  process.exit(0);
}

let parsed;
try {
  parsed = parseArgs(process.argv.slice(2), {
    valueFlags: ['--db', '--out'],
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
let out = parsed.values.get('--out') ?? join('./backups', defaultBackupName());
try {
  if (statSync(out).isDirectory()) out = join(out, defaultBackupName());
} catch {
  // --------------------------------------------------------------
  // まだ存在しない: .db接尾辞のないパスは作成すべきディレクトリで、
  // そうでなければバックアップファイル自体である。
  // --------------------------------------------------------------
  if (!out.endsWith('.db')) out = join(out, defaultBackupName());
}

try {
  console.log(`バックアップを作成しています: ${dbPath} → ${out}`);
  const {backupPath, manifestPath, report} = backupDb(dbPath, out);
  console.log(`バックアップ完了: ${backupPath}`);
  console.log(`マニフェスト:     ${manifestPath}`);
  console.log(
    `サイズ ${report.sizeBytes} バイト / スキーマ版 v${report.schemaVersion} / ` +
      `イベント ${report.tables.events ?? 0}件 / 配信キュー ${report.tables.delivery_queue ?? 0}件`,
  );
  console.log(
    '復元前に node scripts/restore-drill.ts で復元可能性を確認してください。',
  );
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}
