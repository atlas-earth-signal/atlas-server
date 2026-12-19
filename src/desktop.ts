import {createHash} from 'node:crypto';
import {existsSync, mkdirSync, renameSync, writeFileSync} from 'node:fs';
import {dirname, join, resolve} from 'node:path';

/**
 * ------------------
 * 単体実行ファイル（Windows exe）向けの起動まわり。
 * サーバー本体（main.ts）は環境変数で設定を受け取る設計のまま変えず、
 * ここでデータフォルダ・設定ファイル・同梱コンソールの展開を用意して
 * 環境変数へ橋渡しする。副作用の小さい純粋寄りの関数を集め、
 * 実際の起動・トレイ・ブラウザ表示は desktop-main.ts が担う。
 * ------------------
 */

/**
 * ------------------
 * 起動モード。run はサーバーを起動する通常動作、それ以外は
 * 既に動いているインスタンスへの操作か、情報表示で終わる。
 * ------------------
 */
export type DesktopMode =
  | 'run'
  | 'open'
  | 'status'
  | 'stop'
  | 'install-startup'
  | 'uninstall-startup'
  | 'help'
  | 'version'
  | 'check-update'
  | 'update';

/**
 * ------------------
 * コマンドライン引数の解析結果。
 * ------------------
 */
export interface DesktopArgs {
  mode: DesktopMode;
  /** ブラウザでコンソールを開くか（run / open 時）。 */
  openBrowser: boolean;
  /** コンソールではなく常時表示モード（#/display）を開くか。 */
  display: boolean;
  /** 地震ライブ配信画面（#/broadcast、OBSブラウザソース用）を開くか。 */
  broadcast: boolean;
  /*
   * ------------------
   * 配信画面をブラウザのタブではなく単体ウィンドウ
   * （Edge/Chromeのアプリモード）で開くか。
   * ------------------
   */
  broadcastWindow: boolean;
  /** 配信スタジオ（#/studio）を単体ウィンドウで開くか。 */
  studio: boolean;
  /** ログを標準出力へ出すか。false のときはログファイルのみ。 */
  foreground: boolean;
  /** データフォルダの明示指定（未指定は null）。 */
  dataDir: string | null;
  /** ポートの明示指定（未指定は null）。 */
  port: number | null;
  /** 解析できなかった引数（呼び出し側が使い方を表示する）。 */
  errors: string[];
}

/**
 * ------------------
 * 使い方テキスト（--help と引数エラー時に表示する）。
 * ------------------
 */
export const DESKTOP_USAGE = [
  'ATLAS — 災害・インフラ情報集約（単体実行ファイル版）',
  '',
  '使い方:',
  '  ATLAS.exe                  起動してコンソールをブラウザで開く',
  '  ATLAS.exe --background     ブラウザを開かずに常駐起動する',
  '  ATLAS.exe --open           コンソールを開く（未起動なら起動する）',
  '  ATLAS.exe --display        常時表示モードを開く（未起動なら起動する）',
  '  ATLAS.exe --broadcast      配信画面を開く（OBSブラウザソース用）',
  '  ATLAS.exe --broadcast-window  配信画面を単体ウィンドウで開く',
  '  ATLAS.exe --studio         配信スタジオ（自動シーン切換え）を開く',
  '  ATLAS.exe --status         起動状態を表示する',
  '  ATLAS.exe --stop           起動中の ATLAS を終了する',
  '  ATLAS.exe --install-startup    Windows ログイン時の自動起動を登録する',
  '  ATLAS.exe --uninstall-startup  自動起動の登録を解除する',
  '  ATLAS.exe --version        バージョンを表示する',
  '  ATLAS.exe --check-update   最新版があるか確認する',
  '  ATLAS.exe --update         最新版インストーラーを取得して更新する',
  '',
  'オプション:',
  '  --port <番号>        待ち受けポート（既定 8787）',
  '  --data-dir <パス>    データフォルダ（既定 %LOCALAPPDATA%\\ATLAS）',
  '  --foreground         ログをこの画面にも出す（ATLAS-CLI.exe 用）',
  '  --no-open            起動時にブラウザを開かない',
  '',
  '設定はデータフォルダ内の atlas.env で変更できます。',
  'ATLAS は非公式の情報集約です。避難判断には公式発表を確認してください。',
].join('\n');

/**
 * ------------------
 * コマンドライン引数を解析する。未知の引数は errors に集め、
 * 呼び出し側が使い方と一緒に表示して終了する。
 * ------------------
 */
export function parseDesktopArgs(argv: string[]): DesktopArgs {
  const args: DesktopArgs = {
    mode: 'run',
    openBrowser: true,
    display: false,
    broadcast: false,
    broadcastWindow: false,
    studio: false,
    foreground: false,
    dataDir: null,
    port: null,
    errors: [],
  };
  let modeSet = false;
  const setMode = (mode: DesktopMode) => {
    if (modeSet && args.mode !== mode) {
      args.errors.push('操作は1つだけ指定してください。');
      return;
    }
    modeSet = true;
    args.mode = mode;
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    switch (arg) {
      case '--background':
        args.openBrowser = false;
        break;
      case '--no-open':
        args.openBrowser = false;
        break;
      case '--foreground':
        args.foreground = true;
        break;
      case '--open':
        setMode('open');
        break;
      case '--display':
        /* ------------------
           常時表示は起動と表示を兼ねる。--background と併用された
           場合は後勝ちで開く側へ倒す。
           ------------------ */
        args.display = true;
        args.openBrowser = true;
        break;
      case '--broadcast':
        args.broadcast = true;
        args.openBrowser = true;
        break;
      case '--broadcast-window':
        args.broadcast = true;
        args.broadcastWindow = true;
        args.openBrowser = true;
        break;
      case '--studio':
        args.studio = true;
        args.broadcastWindow = true;
        args.openBrowser = true;
        break;
      case '--status':
        setMode('status');
        break;
      case '--stop':
        setMode('stop');
        break;
      case '--install-startup':
        setMode('install-startup');
        break;
      case '--uninstall-startup':
        setMode('uninstall-startup');
        break;
      case '--help':
      case '-h':
        setMode('help');
        break;
      case '--version':
      case '-v':
        setMode('version');
        break;
      case '--check-update':
        setMode('check-update');
        break;
      case '--update':
        setMode('update');
        break;
      case '--port': {
        const value = argv[++i];
        const port = value === undefined ? NaN : Number(value);
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
          args.errors.push(
            `--port には 1〜65535 の番号を指定してください: ${value ?? '(なし)'}`,
          );
        } else {
          args.port = port;
        }
        break;
      }
      case '--data-dir': {
        const value = argv[++i];
        if (!value) {
          args.errors.push('--data-dir にはパスを指定してください。');
        } else {
          args.dataDir = value;
        }
        break;
      }
      default:
        args.errors.push(`不明な引数です: ${arg}`);
    }
  }
  return args;
}

/**
 * ------------------
 * データフォルダを決める。優先順は --data-dir、環境変数
 * ATLAS_DATA_DIR、Windows の %LOCALAPPDATA%\\ATLAS、
 * それ以外はホーム配下の .atlas。
 * ------------------
 */
export function resolveDataDir(
  args: Pick<DesktopArgs, 'dataDir'>,
  env: Record<string, string | undefined>,
  platform: string,
  homeDir: string,
): string {
  if (args.dataDir) return resolve(args.dataDir);
  if (env.ATLAS_DATA_DIR?.trim()) return resolve(env.ATLAS_DATA_DIR.trim());
  if (platform === 'win32' && env.LOCALAPPDATA?.trim()) {
    return join(env.LOCALAPPDATA.trim(), 'ATLAS');
  }
  return join(homeDir, '.atlas');
}

/**
 * ------------------
 * atlas.env 形式（KEY=VALUE、# コメント、引用符なし）の解析。
 * 値の前後空白は取り除く。壊れた行は無視せず errors に集める。
 * ------------------
 */
export function parseEnvFile(text: string): {
  values: Record<string, string>;
  errors: string[];
} {
  const values: Record<string, string> = {};
  const errors: string[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) {
      errors.push(`atlas.env ${i + 1}行目: KEY=VALUE 形式ではありません`);
      continue;
    }
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    }
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      errors.push(`atlas.env ${i + 1}行目: 設定名が不正です: ${key}`);
      continue;
    }
    values[key] = value;
  }
  return {values, errors};
}

/**
 * ------------------
 * 初回起動時に作る atlas.env の内容。安全な既定値のみを有効にし、
 * 危険側・要認証情報の設定はコメントで案内する。
 * ------------------
 */
export function defaultEnvFile(port: number): string {
  return [
    '# ------------------',
    '# ATLAS（単体実行ファイル版）の設定。',
    '# 変更したら ATLAS を再起動してください（トレイから終了 → 再度起動）。',
    '# 全設定の一覧は docs/operations.md を参照してください。',
    '# ------------------',
    '',
    '# 待ち受けアドレス。既定はこの PC の中だけ（ループバック）。',
    '# 他の端末から開く場合は ATLAS_ADMIN_TOKEN の設定が必須です。',
    'ATLAS_HOST=127.0.0.1',
    '',
    '# 待ち受けポート。コンソールは http://127.0.0.1:<ポート>/ です。',
    `ATLAS_PORT=${port}`,
    '',
    '# 配信モード。dry-run は送信せず判定だけ記録します。',
    '# 実際に Discord / Webhook へ送る場合は live にして配信先も設定します。',
    'ATLAS_DELIVERY_MODE=dry-run',
    '# ATLAS_DISCORD_WEBHOOK_URL=',
    '# ATLAS_WEBHOOK_URL=',
    '',
    '# 有効化する情報源。空 = 既定の18経路（キー必須の2経路を含む）。',
    '# 再配布条件が確認できない9経路は明示指定したときだけ有効になります。',
    '# 停電マップ=power-outage、避難情報=evac-portal,evac-yahoo、',
    '# 交通マップ=mlit-road,telecom-outage、大気質=soramame、波浪=nowphas。',
    '# 有効化する場合は各提供元の利用条件を確認してください。',
    'ATLAS_SOURCES=',
    '',
    '# 管理者トークン（16文字以上）。非ループバック公開時に必須。',
    '# ATLAS_ADMIN_TOKEN=',
    '',
    '# dmdata.jp / CWA の API キー（持っている場合のみ）。',
    '# ATLAS_DMDSS_API_KEY=',
    '# ATLAS_CWA_API_KEY=',
    '',
  ].join('\n');
}

/**
 * ------------------
 * 同梱コンソール資産1件分（実行ファイル内アセット名と展開先の相対パス）。
 * ------------------
 */
export interface ConsoleAsset {
  /** 実行ファイル内アセット名（console/index.html 形式）。 */
  name: string;
  /** 内容。 */
  data: Uint8Array;
}

/**
 * ------------------
 * 資産一式の指紋（内容ハッシュ）。展開済みかどうかと、
 * バージョンアップで中身が変わったかの判定に使う。
 * ------------------
 */
export function consoleAssetsFingerprint(assets: ConsoleAsset[]): string {
  const hash = createHash('sha256');
  for (const asset of [...assets].sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    hash.update(asset.name);
    hash.update('\0');
    hash.update(asset.data);
    hash.update('\0');
  }
  return hash.digest('hex').slice(0, 16);
}

/**
 * ------------------
 * 同梱コンソールをデータフォルダ配下へ展開する。
 * 指紋が一致する展開済みフォルダがあれば再利用し、無ければ
 * 一時フォルダへ書いてから差し替える（途中失敗で壊れた
 * コンソールを配信しないため）。展開先パスを返す。
 * ------------------
 */
export function extractConsoleAssets(
  assets: ConsoleAsset[],
  dataDir: string,
): string {
  const fingerprint = consoleAssetsFingerprint(assets);
  const target = join(dataDir, 'console', fingerprint);
  const marker = join(target, '.atlas-console-fingerprint');
  if (existsSync(marker) && existsSync(join(target, 'index.html'))) {
    return target;
  }
  const staging = join(dataDir, 'console', `.staging-${process.pid}`);
  mkdirSync(staging, {recursive: true});
  for (const asset of assets) {
    const relative = asset.name.replace(/^console\//, '');
    if (
      !relative ||
      relative.includes('..') ||
      relative.startsWith('/') ||
      relative.includes('\\')
    ) {
      throw new Error(`同梱コンソール資産名が不正です: ${asset.name}`);
    }
    const path = join(staging, relative);
    mkdirSync(dirname(path), {recursive: true});
    writeFileSync(path, asset.data);
  }
  writeFileSync(join(staging, '.atlas-console-fingerprint'), fingerprint);
  mkdirSync(dirname(target), {recursive: true});
  try {
    renameSync(staging, target);
  } catch {
    /* ------------------
       別プロセスが先に展開した場合はそちらを使う。
       ------------------ */
    if (!existsSync(join(target, 'index.html')))
      throw new Error('コンソールの展開に失敗しました');
  }
  return target;
}

/**
 * ------------------
 * Windows スタートアップ登録（HKCU Run キー）のコマンドライン。
 * 実行ファイルパスは引用符で囲み、背景起動で登録する。
 * ------------------
 */
export function startupCommand(exePath: string): string {
  return `"${exePath}" --background`;
}

/**
 * ------------------
 * トレイ通知の対象イベント（公開APIの項目から必要な分だけ）。
 * ------------------
 */
export interface NotifyEvent {
  id: string;
  title: string;
  severity: string;
  status: string;
}

/**
 * ------------------
 * 新着の高深刻度イベントだけを通知対象として選び出す。
 * 初回（seen が空で initial=true）は既存分を通知せず記録だけする
 * ことで、起動直後に過去分が一斉に通知されるのを防ぐ。
 * 戻り値の seen を次回へ引き継ぐ。
 * ------------------
 */
export function selectNotifications(
  events: NotifyEvent[],
  seen: ReadonlySet<string>,
  initial: boolean,
): {notify: NotifyEvent[]; seen: Set<string>} {
  const next = new Set(seen);
  const notify: NotifyEvent[] = [];
  for (const event of events) {
    if (!event.id || next.has(event.id)) continue;
    next.add(event.id);
    if (initial) continue;
    if (event.status !== 'active') continue;
    if (event.severity !== 'high' && event.severity !== 'critical') continue;
    notify.push(event);
  }
  /* ------------------
     際限なく溜めない。古いものから落として直近分だけ残す。
     ------------------ */
  const capped = [...next].slice(-500);
  return {notify: notify.slice(0, 3), seen: new Set(capped)};
}

/**
 * ------------------
 * バージョン文字列（v接頭辞可）を数値比較する。
 * a<b で負、a=b で0、a>b で正を返す。
 * ------------------
 */
export function compareVersions(a: string, b: string): number {
  const parse = (v: string) =>
    v
      .replace(/^v/, '')
      .split('-')[0]!
      .split('.')
      .map(n => Number.parseInt(n, 10) || 0);
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}
