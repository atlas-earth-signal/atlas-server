/* ==============================
   CLI引数解析（共通）
   ============================== */
/* ------------------
   スクリプト間で重複していた引数解析を統一する。
   未知フラグ、値なしフラグ、重複フラグは黙って無視せず
   エラーにする（タイプミスで意図しない対象を操作しない）。
   ------------------ */
import {realpathSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

/**
 * ------------------
 * CLI引数の解析結果。値付きフラグ・真偽フラグ・位置引数を分けて持つ。
 * ------------------
 */
export interface ParsedArgs {
  values: Map<string, string>;
  flags: Set<string>;
  positional: string[];
}

/**
 * ------------------
 * CLI引数を解析する。未知フラグ・値なし・重複は黙って無視せずエラーにする。
 * ------------------
 */
export function parseArgs(
  argv: string[],
  spec: {valueFlags: string[]; boolFlags: string[]},
): ParsedArgs {
  const values = new Map<string, string>();
  const flags = new Set<string>();
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (spec.valueFlags.includes(arg)) {
      if (values.has(arg))
        throw new Error(
          `${arg} が重複しています。1回だけ指定してください（--help 参照）。`,
        );
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) {
        throw new Error(`${arg} には値が必要です（--help 参照）。`);
      }
      values.set(arg, value);
      i++;
    } else if (spec.boolFlags.includes(arg)) {
      flags.add(arg);
    } else if (arg.startsWith('-')) {
      throw new Error(`未知の引数です: ${arg}（--help 参照）`);
    } else {
      positional.push(arg);
    }
  }
  return {values, flags, positional};
}

/* ------------------
   直接実行判定（isMainModule）では、実行ファイルの実パスと
   モジュールURLを突き合わせる（シンボリックリンク経由の
   実行でも一致するよう実パスで比べる）。
   ------------------ */

/**
 * ---------------------------------------------------------------
 * 呼び出し元モジュールがコマンドラインから直接実行されている
 * 場合にtrueを返す。テストからimportされた場合はfalseになり、
 * CLI本体を走らせない。
 * ---------------------------------------------------------------
 */
export function isMainModule(importMetaUrl: string): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(importMetaUrl));
  } catch {
    return false;
  }
}
