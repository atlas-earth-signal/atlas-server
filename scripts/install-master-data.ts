#!/usr/bin/env node
/**
 * ------------------------------------------------------------------
 * 運用者が用意したマスターデータの入力ディレクトリから、ATLAS互換APIが
 * 配信する静的マスター（ATLAS_MASTER_DIR）へ必要な分だけを配置する。
 *
 *   node scripts/install-master-data.ts --from <入力Dir> --to <ATLAS_MASTER_DIR>
 *   node scripts/install-master-data.ts --from <入力Dir> --to <ATLAS_MASTER_DIR> --apply
 *
 * 既定はdry-runで、何も書かない。配置対象は互換APIの既知データセット
 * （src/compat.ts の MASTER_DATASETS）のうち実行時取得
 * でないものだけ。未知のファイルはコピーせず一覧として報告する
 * （要否判断なしに持ち込まない）。本文はJSONとして検証し、壊れた
 * ファイルは配置しない。配置先に同名ファイルがある場合は上書きせず
 * 報告する（--forceでのみ上書き）。データ自体はリポジトリに入れない。
 * データセットの一覧と運用は docs/master-data.md 参照。
 * ------------------------------------------------------------------
 */
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import {join, resolve} from 'node:path';
import {randomUUID} from 'node:crypto';
import {isMainModule, parseArgs} from './cli-args.ts';
import {MASTER_DATASETS} from '../src/compat.ts';

/*
 * ------------------
 * 配置結果の区分
 * ------------------
 */
/**
 * ------------------
 * マスター配置1件分の結果。名前・バイト数・取った行動を持つ。
 * ------------------
 */
export interface MasterInstallEntry {
  name: string;
  bytes: number;
  action: 'copied' | 'would-copy' | 'exists' | 'invalid-json' | 'missing';
}
/**
 * ------------------
 * マスター配置の集計。配置対象と未知ファイルの一覧を含む。
 * ------------------
 */
export interface MasterInstallSummary {
  entries: MasterInstallEntry[];
  /*
   * ------------------
   * 既知データセットでない入力ファイル（コピーしない）
   * ------------------
   */
  unknownFiles: {file: string; bytes: number}[];
  dryRun: boolean;
}

/**
 * ------------------
 * マスター配置の選択肢。実際に書くか、既存を上書きするか。
 * ------------------
 */
export interface MasterInstallOptions {
  apply: boolean;
  force?: boolean;
}

/*
 * ------------------
 * 静的マスター名の一覧
 * ------------------
 */
/**
 * ------------------
 * 静的マスターとして配置対象になるデータセット名の一覧。
 * ------------------
 */
export function staticMasterNames(): string[] {
  return MASTER_DATASETS.filter(d => d.runtime === null).map(d => d.name);
}

/* ==============================
   配置本体
   ============================== */
/*
 * ------------------
 * 配置対象ファイルのサイズ上限
 * ------------------
 */
const MAX_MASTER_BYTES = 64 * 1024 * 1024;

/**
 * ------------------
 * 入力ディレクトリから必要な静的マスターだけを配置する。既定はdry-run。
 * ------------------
 */
export function installMasterData(
  fromDir: string,
  toDir: string,
  options: MasterInstallOptions,
): MasterInstallSummary {
  if (!existsSync(fromDir) || !statSync(fromDir).isDirectory()) {
    throw new Error(`配置元ディレクトリが存在しません: ${fromDir}`);
  }
  /* ------------------
     fromとtoが同一（symlink経由含む）だと、force時に
     同一ファイルコピーで壊れるため拒否する。
     ------------------ */
  const fromReal = realpathSync(fromDir);
  const toReal = existsSync(toDir) ? realpathSync(toDir) : resolve(toDir);
  if (fromReal === toReal) {
    throw new Error('配置元と配置先が同じディレクトリです。');
  }
  const entries: MasterInstallEntry[] = [];
  const known = new Set(staticMasterNames());
  for (const name of staticMasterNames()) {
    const src = join(fromDir, `${name}.json`);
    if (!existsSync(src)) {
      entries.push({name, bytes: 0, action: 'missing'});
      continue;
    }
    const bytes = statSync(src).size;
    try {
      if (bytes > MAX_MASTER_BYTES)
        throw new Error(
          `マスターデータが大きすぎます（上限 ${MAX_MASTER_BYTES} バイト）`,
        );
      JSON.parse(readFileSync(src, 'utf8'));
    } catch {
      entries.push({name, bytes, action: 'invalid-json'});
      continue;
    }
    const dst = join(toDir, `${name}.json`);
    if (existsSync(dst) && !options.force) {
      entries.push({name, bytes, action: 'exists'});
      continue;
    }
    if (options.apply) {
      mkdirSync(toDir, {recursive: true});
      /* ------------------
         配置先がsymlinkなら外部を上書きし得るため拒否し、
         一時ファイル＋renameで原子的に置く。
         ------------------ */
      if (existsSync(dst) && lstatSync(dst).isSymbolicLink()) {
        throw new Error(`配置先がシンボリックリンクです: ${dst}`);
      }
      const tmp = join(toDir, `.${name}.${process.pid}-${randomUUID()}.tmp`);
      try {
        copyFileSync(src, tmp);
        renameSync(tmp, dst);
      } catch (err) {
        rmSync(tmp, {force: true});
        throw err;
      }
      entries.push({name, bytes, action: 'copied'});
    } else {
      entries.push({name, bytes, action: 'would-copy'});
    }
  }
  /* ------------------
     kawabou-names.json / forecast-capitals.json は互換APIが
     同じディレクトリから読む補助ファイルで、未知ファイルでは
     ないが配置対象データセットでもない（手動配置）。
     ------------------ */
  const auxFiles = new Set(['kawabou-names.json', 'forecast-capitals.json']);
  const unknownFiles = readdirSync(fromDir)
    .filter(file => file.endsWith('.json'))
    .filter(file => !auxFiles.has(file))
    .filter(file => !known.has(file.slice(0, -'.json'.length)))
    .map(file => ({file, bytes: statSync(join(fromDir, file)).size}))
    .sort((a, b) => b.bytes - a.bytes);
  return {entries, unknownFiles, dryRun: !options.apply};
}

/*
 * ------------------
 * CLI
 * ------------------
 */
if (isMainModule(import.meta.url)) {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    console.log(
      '使い方: node scripts/install-master-data.ts --from <入力Dir> ' +
        '--to <ATLAS_MASTER_DIR> [--apply] [--force]\n' +
        '既定は dry-run（何も書き込みません）。--apply で実際に配置します。',
    );
    process.exit(0);
  }
  let parsed;
  try {
    parsed = parseArgs(process.argv.slice(2), {
      valueFlags: ['--from', '--to'],
      boolFlags: ['--apply', '--force'],
    });
    if (parsed.positional.length) {
      throw new Error(`位置引数は使えません: ${parsed.positional.join(' ')}`);
    }
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(2);
  }
  const fromDir = parsed.values.get('--from');
  const toDir = parsed.values.get('--to');
  if (!fromDir || !toDir) {
    console.error(
      '使い方: node scripts/install-master-data.ts --from <dir> --to <dir> [--apply] [--force]',
    );
    process.exit(2);
  }
  const summary = installMasterData(fromDir, toDir, {
    apply: parsed.flags.has('--apply'),
    force: parsed.flags.has('--force'),
  });
  for (const entry of summary.entries) {
    console.log(`${entry.action}\t${entry.name}\t${entry.bytes} バイト`);
  }
  for (const unknown of summary.unknownFiles) {
    console.log(
      `未知のためコピーしません\t${unknown.file}\t${unknown.bytes} バイト`,
    );
  }
  console.log(
    summary.dryRun ? 'dry-run: 何も書き込んでいません' : '配置を適用しました',
  );
}
