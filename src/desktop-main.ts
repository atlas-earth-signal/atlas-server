import {spawn, spawnSync} from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import {homedir} from 'node:os';
import {join, resolve} from 'node:path';
import {getAsset, getAssetKeys, isSea} from 'node:sea';
import {fileURLToPath} from 'node:url';
import {
  defaultEnvFile,
  DESKTOP_USAGE,
  extractConsoleAssets,
  compareVersions,
  parseDesktopArgs,
  parseEnvFile,
  resolveDataDir,
  selectNotifications,
  startupCommand,
  type ConsoleAsset,
  type DesktopArgs,
  type NotifyEvent,
} from './desktop.ts';

/**
 * ------------------
 * 単体実行ファイル版の入口。データフォルダと設定を用意し、
 * 既に動いていればコンソールを開くだけで終わり、そうでなければ
 * トレイ常駐（Windows）とログ記録を付けてサーバー本体を起動する。
 * サーバー本体の設定は環境変数経由で、通常起動と全く同じ経路を通る。
 * ------------------
 */

const DEFAULT_PORT = 8787;

/**
 * ------------------
 * 実行ファイルに同梱された資産を読む。単体実行ファイルでない
 * 開発起動では null を返し、呼び出し側がファイルシステムへ落とす。
 * ------------------
 */
function seaAsset(name: string): Uint8Array | null {
  if (!isSea()) return null;
  try {
    return new Uint8Array(getAsset(name));
  } catch {
    return null;
  }
}

/**
 * ------------------
 * バージョン表示。同梱資産が正で、開発起動では package.json を読む。
 * ------------------
 */
function readVersion(): string {
  const asset = seaAsset('atlas-version.txt');
  if (asset) return new TextDecoder().decode(asset).trim();
  try {
    const pkgPath = fileURLToPath(
      new URL('../../../package.json', import.meta.url),
    );
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
      version?: string;
    };
    return pkg.version ?? '0.1.0';
  } catch {
    return '0.1.0';
  }
}

/**
 * ------------------
 * 同梱コンソール資産一式。単体実行ファイルでは内蔵資産、
 * 開発起動では console-dist を読む。
 * ------------------
 */
function loadConsoleAssets(): ConsoleAsset[] {
  if (isSea()) {
    return getAssetKeys()
      .filter(name => name.startsWith('console/'))
      .map(name => ({name, data: new Uint8Array(getAsset(name))}));
  }
  const distDir = resolve('console-dist');
  const assets: ConsoleAsset[] = [];
  const walk = (dir: string, prefix: string) => {
    for (const entry of readdirSync(dir, {withFileTypes: true})) {
      const path = join(dir, entry.name);
      const name = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path, name);
      else assets.push({name: `console/${name}`, data: readFileSync(path)});
    }
  };
  walk(distDir, '');
  return assets;
}

/**
 * ------------------
 * ログを日付ファイルへも書く。背景起動（コンソール画面なし）では
 * 標準出力が見えないため、ファイルが唯一の手掛かりになる。
 * ------------------
 */
function setupLogging(dataDir: string, foreground: boolean): string {
  const logDir = join(dataDir, 'logs');
  mkdirSync(logDir, {recursive: true});
  const stamp = new Date().toISOString().slice(0, 10);
  const logPath = join(logDir, `atlas-${stamp}.log`);
  const write = (level: string, values: unknown[]) => {
    const line = values
      .map(v => (typeof v === 'string' ? v : JSON.stringify(v)))
      .join(' ');
    try {
      appendFileSync(logPath, `${level} ${line}\n`);
    } catch {
      /* ------------------
         ログが書けなくてもサーバー自体は止めない。
         ------------------ */
    }
  };
  const original = {
    log: console.log.bind(console),
    info: console.info.bind(console),
    warn: console.warn.bind(console),
    error: console.error.bind(console),
  };
  console.log = (...values: unknown[]) => {
    write('', values);
    if (foreground) original.log(...values);
  };
  console.info = (...values: unknown[]) => {
    write('', values);
    if (foreground) original.info(...values);
  };
  console.warn = (...values: unknown[]) => {
    write('[warn]', values);
    if (foreground) original.warn(...values);
  };
  console.error = (...values: unknown[]) => {
    write('[error]', values);
    if (foreground) original.error(...values);
  };
  return logPath;
}

/**
 * ------------------
 * ブラウザで URL を開く。失敗してもサーバー起動は続ける。
 * ------------------
 */
function openBrowser(url: string): void {
  try {
    if (process.platform === 'win32') {
      spawn('cmd.exe', ['/c', 'start', '', url], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      }).unref();
    } else if (process.platform === 'darwin') {
      spawn('open', [url], {detached: true, stdio: 'ignore'}).unref();
    } else {
      spawn('xdg-open', [url], {detached: true, stdio: 'ignore'}).unref();
    }
  } catch {
    /* ------------------
       ブラウザが開けなくても URL をログに残すので手で開ける。
       ------------------ */
  }
}

/**
 * ------------------
 * 配信画面を単体ウィンドウで開く。Edge/Chromeのアプリモード
 * （アドレスバーなし）を使い、専用プロファイルで通常の
 * ブラウザと分離する。見つからなければ通常ブラウザで開く。
 * ------------------
 */
function openAppWindow(url: string, dataDir: string): void {
  if (process.platform !== 'win32') {
    openBrowser(url);
    return;
  }
  const candidates = [
    join(
      process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)',
      'Microsoft',
      'Edge',
      'Application',
      'msedge.exe',
    ),
    join(
      process.env.ProgramFiles ?? 'C:\\Program Files',
      'Microsoft',
      'Edge',
      'Application',
      'msedge.exe',
    ),
    join(
      process.env.ProgramFiles ?? 'C:\\Program Files',
      'Google',
      'Chrome',
      'Application',
      'chrome.exe',
    ),
    join(
      process.env.LOCALAPPDATA ?? '',
      'Google',
      'Chrome',
      'Application',
      'chrome.exe',
    ),
  ];
  const exe = candidates.find(c => c && existsSync(c));
  if (!exe) {
    openBrowser(url);
    return;
  }
  try {
    spawn(
      exe,
      [
        `--app=${url}`,
        '--window-size=1920,1080',
        `--user-data-dir=${join(dataDir, 'broadcast-window')}`,
        '--no-first-run',
        '--disable-extensions',
      ],
      {detached: true, stdio: 'ignore'},
    ).unref();
  } catch {
    openBrowser(url);
  }
}

/**
 * ------------------
 * Windows のエラーダイアログ。背景起動で起動失敗したときに
 * 何も起きていないように見えるのを防ぐ。文面は環境変数で渡し、
 * コマンドラインへの埋め込みによる引用符事故を避ける。
 * ------------------
 */
function showErrorDialog(message: string): void {
  if (process.platform !== 'win32') return;
  try {
    spawn(
      'powershell.exe',
      [
        '-NoProfile',
        '-WindowStyle',
        'Hidden',
        '-Command',
        'Add-Type -AssemblyName System.Windows.Forms; ' +
          '[System.Windows.Forms.MessageBox]::Show(' +
          '$env:ATLAS_DIALOG_MESSAGE, "ATLAS") | Out-Null',
      ],
      {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        env: {...process.env, ATLAS_DIALOG_MESSAGE: message},
      },
    ).unref();
  } catch {
    /* ------------------
       ダイアログが出せなくてもログには残っている。
       ------------------ */
  }
}

/**
 * ------------------
 * 死活確認。ATLAS 本体の /healthz が ok を返すかだけを見る。
 * ------------------
 */
async function checkHealth(port: number): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/healthz`, {
      signal: AbortSignal.timeout(1500),
    });
    if (!res.ok) return false;
    const body = (await res.json()) as {status?: string};
    return body.status === 'ok';
  } catch {
    return false;
  }
}

/**
 * ------------------
 * pid が生きているか（シグナル0の存在確認）。
 * ------------------
 */
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * ------------------
 * 起動中インスタンスの記録（atlas.pid.json）。
 * ------------------
 */
interface PidRecord {
  pid: number;
  port: number;
  version: string;
  startedAt: string;
}

function readPidRecord(dataDir: string): PidRecord | null {
  try {
    const parsed = JSON.parse(
      readFileSync(join(dataDir, 'atlas.pid.json'), 'utf8'),
    ) as PidRecord;
    return typeof parsed.pid === 'number' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * ------------------
 * 設定ファイル（atlas.env）を用意して環境変数へ反映する。
 * 既に環境変数で与えられた値が優先し、ファイルは不足分を補う。
 * 戻り値は最終的なポート番号。
 * ------------------
 */
function loadConfig(
  dataDir: string,
  args: DesktopArgs,
): {port: number; errors: string[]} {
  const envPath = join(dataDir, 'atlas.env');
  if (!existsSync(envPath)) {
    writeFileSync(envPath, defaultEnvFile(args.port ?? DEFAULT_PORT));
  }
  const {values, errors} = parseEnvFile(readFileSync(envPath, 'utf8'));
  for (const [key, value] of Object.entries(values)) {
    if (process.env[key] === undefined && value !== '') {
      process.env[key] = value;
    }
  }
  if (args.port !== null) process.env.ATLAS_PORT = String(args.port);
  process.env.ATLAS_HOST ??= '127.0.0.1';
  process.env.ATLAS_PORT ??= String(DEFAULT_PORT);
  process.env.ATLAS_DB_PATH ??= join(dataDir, 'atlas.db');
  const port = Number(process.env.ATLAS_PORT);
  return {
    port:
      Number.isInteger(port) && port >= 1 && port <= 65535
        ? port
        : DEFAULT_PORT,
    errors,
  };
}

/**
 * ------------------
 * トレイ常駐（Windows）を起動する。同梱の tray.ps1 とアイコンを
 * データフォルダへ展開してから PowerShell で実行する。
 * トレイが出せなくてもサーバー自体は動き続ける。
 * ------------------
 */
function startTray(dataDir: string, port: number): void {
  if (process.platform !== 'win32') return;
  const script = seaAsset('tray.ps1');
  if (!script) return;
  try {
    const scriptPath = join(dataDir, 'tray.ps1');
    /* ------------------
       Windows PowerShell 5.1 は BOM なし UTF-8 を ANSI と誤読して
       日本語が化けるため、BOM を付けて書き出す。
       ------------------ */
    const bom = Buffer.from([0xef, 0xbb, 0xbf]);
    const body = Buffer.from(script);
    writeFileSync(
      scriptPath,
      body.subarray(0, 3).equals(bom) ? body : Buffer.concat([bom, body]),
    );
    const icon = seaAsset('atlas.ico');
    const iconPath = join(dataDir, 'atlas.ico');
    if (icon) writeFileSync(iconPath, icon);
    spawn(
      'powershell.exe',
      [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-WindowStyle',
        'Hidden',
        '-File',
        scriptPath,
        '-AtlasPid',
        String(process.pid),
        '-Port',
        String(port),
        '-DataDir',
        dataDir,
        '-ExePath',
        process.execPath,
        '-IconPath',
        iconPath,
      ],
      {detached: true, stdio: 'ignore', windowsHide: true},
    ).unref();
  } catch (err) {
    console.warn(
      `トレイ常駐を開始できませんでした: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * ------------------
 * 高深刻度イベントの新着をトレイ通知へ回す。
 * 公開APIを定期的に読み、初回分は記録だけして通知しない。
 * ------------------
 */
function startNotificationPolling(dataDir: string, port: number): void {
  if (process.platform !== 'win32') return;
  const notifyDir = join(dataDir, 'notify');
  mkdirSync(notifyDir, {recursive: true});
  let seen = new Set<string>();
  let initial = true;
  const poll = async () => {
    try {
      const res = await fetch(
        `http://127.0.0.1:${port}/api/v1/events?minSeverity=high&status=active&limit=20`,
        {signal: AbortSignal.timeout(5000)},
      );
      if (!res.ok) return;
      const body = (await res.json()) as {items?: NotifyEvent[]};
      const result = selectNotifications(body.items ?? [], seen, initial);
      seen = result.seen;
      initial = false;
      for (const event of result.notify) {
        const name = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`;
        writeFileSync(
          join(notifyDir, name),
          JSON.stringify({
            title: `ATLAS: ${event.title}`,
            body:
              event.severity === 'critical'
                ? '重大な情報が入りました。コンソールで確認してください。'
                : '重要な情報が入りました。コンソールで確認してください。',
          }),
        );
      }
    } catch {
      /* ------------------
         サーバー起動直後など読めない間は次の周期で再試行する。
         ------------------ */
    }
  };
  void poll();
  setInterval(() => void poll(), 20_000).unref();
}

/**
 * ------------------
 * --stop / トレイの「終了」からの停止要求を見張り、
 * サーバー本体の終了処理（SIGTERM ハンドラ）へつなぐ。
 * ------------------
 */
function watchStopRequest(dataDir: string, startedAt: number): void {
  const stopPath = join(dataDir, 'stop.request');
  const timer = setInterval(() => {
    try {
      if (!existsSync(stopPath)) return;
      if (statSync(stopPath).mtimeMs < startedAt) return;
      unlinkSync(stopPath);
      clearInterval(timer);
      console.log('停止要求を受けました。ATLAS を終了します。');
      process.emit('SIGTERM');
    } catch {
      /* ------------------
         読めない停止要求は無視して見張りを続ける。
         ------------------ */
    }
  }, 500);
  timer.unref();
}

/**
 * ------------------
 * Windows スタートアップ登録の追加・解除（HKCU Run キー）。
 * 管理者権限は不要で、現在のユーザーだけに効く。
 * ------------------
 */
function setStartup(enabled: boolean): boolean {
  if (process.platform !== 'win32') {
    console.error('スタートアップ登録は Windows でのみ使えます。');
    return false;
  }
  const key = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
  const result = enabled
    ? spawnSync(
        'reg.exe',
        [
          'add',
          key,
          '/v',
          'ATLAS',
          '/t',
          'REG_SZ',
          '/d',
          startupCommand(process.execPath),
          '/f',
        ],
        {encoding: 'utf8', windowsHide: true},
      )
    : spawnSync('reg.exe', ['delete', key, '/v', 'ATLAS', '/f'], {
        encoding: 'utf8',
        windowsHide: true,
      });
  if (result.status !== 0 && enabled) {
    console.error(
      `スタートアップ登録に失敗しました: ${result.stderr?.trim() ?? ''}`,
    );
    return false;
  }
  console.log(
    enabled
      ? 'Windows ログイン時の自動起動を登録しました。'
      : '自動起動の登録を解除しました。',
  );
  return true;
}

/**
 * ------------------
 * 入口。モードごとに処理し、run / open の未起動時だけ
 * サーバー本体を読み込んで起動する。
 * ------------------
 */
async function desktopMain(): Promise<void> {
  const args = parseDesktopArgs(process.argv.slice(2));
  if (args.errors.length) {
    for (const error of args.errors) console.error(error);
    console.error('');
    console.error(DESKTOP_USAGE);
    process.exit(2);
  }
  if (args.mode === 'help') {
    console.log(DESKTOP_USAGE);
    return;
  }
  if (args.mode === 'version') {
    console.log(`ATLAS ${readVersion()}`);
    return;
  }
  if (args.mode === 'check-update' || args.mode === 'update') {
    process.exit(await runUpdate(args.mode === 'update'));
  }
  if (args.mode === 'install-startup' || args.mode === 'uninstall-startup') {
    process.exit(setStartup(args.mode === 'install-startup') ? 0 : 1);
  }

  const dataDir = resolveDataDir(
    args,
    process.env,
    process.platform,
    homedir(),
  );
  mkdirSync(dataDir, {recursive: true});
  const {port, errors} = loadConfig(dataDir, args);
  const consoleUrl = `http://127.0.0.1:${port}/`;
  const openUrl = args.studio
    ? `${consoleUrl}#/studio`
    : args.broadcast
      ? `${consoleUrl}#/broadcast`
      : args.display
        ? `${consoleUrl}#/display`
        : consoleUrl;
  const pidRecord = readPidRecord(dataDir);
  const running =
    (await checkHealth(port)) ||
    (pidRecord !== null &&
      pidRecord.pid !== process.pid &&
      pidAlive(pidRecord.pid));

  if (args.mode === 'status') {
    if (running) {
      console.log(
        `ATLAS は起動中です（${consoleUrl}` +
          `${pidRecord ? `、pid ${pidRecord.pid}` : ''}）。`,
      );
    } else {
      console.log('ATLAS は起動していません。');
    }
    process.exit(running ? 0 : 1);
  }

  if (args.mode === 'stop') {
    if (!running) {
      console.log('ATLAS は起動していません。');
      return;
    }
    writeFileSync(join(dataDir, 'stop.request'), `${Date.now()}\n`);
    for (let i = 0; i < 30; i++) {
      await new Promise(r => setTimeout(r, 500));
      if (!(await checkHealth(port))) {
        console.log('ATLAS を終了しました。');
        return;
      }
    }
    console.error(
      '終了を確認できませんでした。トレイまたはタスクマネージャーから終了してください。',
    );
    process.exit(1);
  }

  if (running) {
    console.log(`ATLAS は既に起動中です: ${consoleUrl}`);
    if (args.openBrowser) {
      if (args.broadcastWindow) openAppWindow(openUrl, dataDir);
      else openBrowser(openUrl);
    }
    return;
  }

  /* ------------------
     ここからサーバー起動。ログ・コンソール展開・pid記録を用意して
     本体へ渡す。設定ファイルの壊れた行は起動前に知らせる。
     ------------------ */
  const logPath = setupLogging(dataDir, args.foreground);
  if (errors.length) {
    for (const error of errors) console.error(error);
    showErrorDialog(
      `設定ファイルに問題があります:\n${errors.join('\n')}\n\n` +
        `${join(dataDir, 'atlas.env')} を確認してください。`,
    );
    process.exit(1);
  }
  try {
    if (!process.env.ATLAS_CONSOLE_DIR) {
      process.env.ATLAS_CONSOLE_DIR = extractConsoleAssets(
        loadConsoleAssets(),
        dataDir,
      );
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`コンソールの準備に失敗しました: ${message}`);
    showErrorDialog(
      `ATLAS を起動できませんでした。\n${message}\n\nログ: ${logPath}`,
    );
    process.exit(1);
  }
  const startedAt = Date.now();
  writeFileSync(
    join(dataDir, 'atlas.pid.json'),
    JSON.stringify(
      {
        pid: process.pid,
        port,
        version: readVersion(),
        startedAt: new Date(startedAt).toISOString(),
      } satisfies PidRecord,
      null,
      2,
    ),
  );
  process.on('exit', () => {
    try {
      const current = readPidRecord(dataDir);
      if (current?.pid === process.pid) {
        unlinkSync(join(dataDir, 'atlas.pid.json'));
      }
    } catch {
      /* ------------------
         後片付けの失敗で終了を妨げない。
         ------------------ */
    }
  });
  console.log(
    `ATLAS ${readVersion()} を起動します（データ: ${dataDir}、ログ: ${logPath}）`,
  );
  watchStopRequest(dataDir, startedAt);
  startTray(dataDir, port);
  startNotificationPolling(dataDir, port);

  /* ------------------
     本体が待ち受けを始めたらブラウザを開く。開けないまま
     30秒過ぎたら、失敗として知らせる（本体は止めない）。
     ------------------ */
  if (args.openBrowser) {
    void (async () => {
      for (let i = 0; i < 60; i++) {
        if (await checkHealth(port)) {
          console.log(`コンソールを開きます: ${openUrl}`);
          if (args.broadcastWindow) openAppWindow(openUrl, dataDir);
          else openBrowser(openUrl);
          return;
        }
        await new Promise(r => setTimeout(r, 500));
      }
      console.error(
        `起動を確認できませんでした。ログを確認してください: ${logPath}`,
      );
      showErrorDialog(
        'ATLAS の起動を確認できませんでした。\n' +
          `ポート ${port} が他のアプリに使われていないか確認してください。\n\n` +
          `ログ: ${logPath}`,
      );
    })();
  }

  await import('./main.ts');
}

desktopMain().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`ATLAS を起動できませんでした: ${message}`);
  showErrorDialog(`ATLAS を起動できませんでした。\n${message}`);
  process.exit(1);
});
/**
 * ------------------
 * アップデート確認・更新。GitHub Releasesの最新版と比べ、
 * 新しければインストーラーを取得して起動する。
 * 取得先は ATLAS_UPDATE_API_URL で差し替え可能。
 * ------------------
 */
async function runUpdate(apply: boolean): Promise<number> {
  const current = readVersion();
  const apiUrl = process.env.ATLAS_UPDATE_API_URL?.trim();
  if (!apiUrl) {
    console.error('アップデート確認先が未設定です（ATLAS_UPDATE_API_URL）。');
    return 1;
  }
  let release: {
    tag_name?: string;
    html_url?: string;
    assets?: {name?: string; browser_download_url?: string}[];
  };
  try {
    const res = await fetch(apiUrl, {
      headers: {'User-Agent': `ATLAS/${current}`},
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      console.error(
        `アップデート確認に失敗しました（HTTP ${res.status}）。` +
          'リポジトリが非公開の場合は取得できません。',
      );
      return 1;
    }
    release = (await res.json()) as typeof release;
  } catch (error) {
    console.error(
      `アップデート確認に失敗しました: ${error instanceof Error ? error.message : String(error)}`,
    );
    return 1;
  }
  const latest = (release.tag_name ?? '').replace(/^v/, '');
  if (!latest) {
    console.error('最新版のバージョンを取得できませんでした。');
    return 1;
  }
  console.log(`現在のバージョン: ${current} / 最新版: ${latest}`);
  if (compareVersions(latest, current) <= 0) {
    console.log('最新版です。');
    return 0;
  }
  const asset = release.assets?.find(a =>
    /^ATLAS-Setup-.*\.exe$/.test(a.name ?? ''),
  );
  if (!apply) {
    console.log(
      `新しいバージョン ${latest} があります。` +
        'ATLAS.exe --update で更新できます。',
    );
    return 0;
  }
  if (!asset?.browser_download_url || !asset.name) {
    console.error(
      `インストーラーが見つかりません。手動で取得してください: ${release.html_url ?? ''}`,
    );
    return 1;
  }
  const dataDir = resolveDataDir(
    parseDesktopArgs([]),
    process.env,
    process.platform,
    homedir(),
  );
  const updateDir = join(dataDir, 'update');
  mkdirSync(updateDir, {recursive: true});
  const dest = join(updateDir, asset.name);
  console.log(`インストーラーを取得しています: ${asset.name}`);
  const res = await fetch(asset.browser_download_url, {
    headers: {'User-Agent': `ATLAS/${current}`},
    signal: AbortSignal.timeout(300_000),
  });
  if (!res.ok) {
    console.error(`取得に失敗しました（HTTP ${res.status}）。`);
    return 1;
  }
  writeFileSync(dest, Buffer.from(await res.arrayBuffer()));
  console.log(`取得しました: ${dest}`);
  if (process.platform === 'win32') {
    spawn(dest, [], {detached: true, stdio: 'ignore'}).unref();
    console.log('インストーラーを起動しました。画面の指示に従ってください。');
  }
  return 0;
}
