#!/usr/bin/env node
/**
 * ------------------------------------------------------------------
 * ATLASデータベースバックアップを復元する。
 *
 *   node scripts/restore-db.ts <backup.db> [--db ./atlas.db] [--force]
 *
 * サーバーは先に停止必須。何かを置き換える前にバックアップを検証し
 * （integrity_check＋マニフェストsha256）、既存対象DBは自動で
 * 脇へコピーされる。
 * ------------------------------------------------------------------
 */
import {restoreDb} from '../src/ops-db.ts';
import {instanceLockHolderAlive} from '../src/instance-lock.ts';
import {parseArgs} from './cli-args.ts';

const args = process.argv.slice(2);
if (args.includes('--help') || args.includes('-h') || !args.length) {
  console.log(
    '使い方: node scripts/restore-db.ts <backup.db> [--db <復元先atlas.db>] [--force]\n' +
      'サーバーを停止してから実行してください。既存DBがある場合は --force が必要で、' +
      '上書き前に安全コピーを自動作成します。',
  );
  process.exit(args.length ? 0 : 1);
}

let parsed;
try {
  parsed = parseArgs(args, {valueFlags: ['--db'], boolFlags: ['--force']});
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(2);
}
const backupPath = parsed.positional[0];
const targetPath =
  parsed.values.get('--db') ?? process.env.ATLAS_DB_PATH ?? './atlas.db';
if (!backupPath || parsed.positional.length !== 1) {
  console.error('バックアップファイルを1つ指定してください（--help 参照）。');
  process.exit(1);
}
/* ------------------
   稼働中サーバーのDBへ復元すると壊れる。インスタンスロックの
   保持者が生存していたら、注意喚起でなく拒否する。
   ------------------ */
if (instanceLockHolderAlive(targetPath)) {
  console.error(
    '復元先DBは稼働中プロセスが使用しています。サーバーを停止してから' +
      '再実行してください。',
  );
  process.exit(1);
}

console.error(
  '注意: ATLASサーバーが停止していることを確認してください。' +
    '稼働中に復元するとDBが壊れる可能性があります。',
);
try {
  console.log(
    `バックアップを検証して復元しています: ${backupPath} → ${targetPath}`,
  );
  const {report, safetyCopyPath} = restoreDb(backupPath, targetPath, {
    force: parsed.flags.has('--force'),
  });
  if (safetyCopyPath) console.log(`既存DBの安全コピー: ${safetyCopyPath}`);
  console.log(`復元完了: ${targetPath}`);
  console.log(
    `スキーマ版 v${report.schemaVersion} / イベント ${report.tables.events ?? 0}件 / ` +
      `配信キュー ${report.tables.delivery_queue ?? 0}件`,
  );
  console.log(
    'サーバーを起動し、/healthz と GET /api/v1/ops/status（operator権限）で状態を確認してください。' +
      '復元時点より後の配信待ちジョブは再送される場合があります（重複通知に注意）。',
  );
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}
