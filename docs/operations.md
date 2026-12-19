# ATLAS 運用手順

実運用（起動・設定・監視・バックアップ・障害対応・更新）の手順書。
設計の背景は [DESIGN.md](../DESIGN.md)、設定項目の全リストは
[.env.example](../.env.example) を参照。

## 1. 起動と停止

前提: [Node.js](https://nodejs.org) 22 以上（本番・CI想定は Node 22）と
npm がインストールされていること。SQLite は Node 標準の
`node:sqlite` を使うため、別途 DB サーバーは不要。

```sh
npm ci                  # package-lock.json どおりに依存を入れる（npm workspaces）
npm run build           # tsc ビルド + Webコンソールビルド
npm start               # node で起動: サーバー + 取得 + 配信（既定は dry-run）
# npm run dev           # 開発用起動
```

- 既定では `127.0.0.1:8787` で待ち受け、配信は dry-run（送信しない）。
- 死活確認: `curl http://127.0.0.1:8787/healthz` → `{"status":"ok"}`
- 停止は SIGINT / SIGTERM（Ctrl-C、`systemctl stop` 等）。進行中の
  取得・配信を最大10秒待ってから終了する。配信待ちジョブは SQLite に
  残り、次回起動時に再開される。
- サーバー配置は `npm run build` の成果物（tsc 出力と
  `console-dist`）をリポジトリ／`node_modules` ごと配置し、
  Node で起動する。Windows デスクトップ向けには単体実行ファイル版
  （[windows-exe.md](windows-exe.md)）もある。PNG 速報画像の
  任意依存 `@resvg/resvg-js` が無い場合は SVG にフォールバックする。

systemd で常駐させる場合の例（パスとユーザーは環境に合わせる）:

```ini
[Unit]
Description=ATLAS
After=network-online.target

[Service]
WorkingDirectory=/srv/atlas
EnvironmentFile=/srv/atlas/.env
# npm start はビルド済みサーバーを node で起動する
ExecStart=/usr/bin/npm start
Restart=on-failure
RestartSec=5
# 終了処理（進行中ジョブの待機）に最大10秒かかる
TimeoutStopSec=30

[Install]
WantedBy=multi-user.target
```

未処理例外・未処理のPromise拒否では、状態が不定なまま動き続けるより
プロセスを終了してスーパーバイザーに再起動させる方針。

## 2. 設定

設定はすべて環境変数。`.env.example` を `.env` にコピーして編集する
（実値入りの `.env` はコミットしない）。

### 起動時検証

起動時に、設定値そのもの（core の検証）に加えて、組み合わせ・
ファイルパス・タイプミスを検証する。問題は日本語で「原因と直し方」を
表示して起動を中止する（エラー）か、警告ログを出して起動する（警告）。
取得・配信・HTTP待ち受けは検証が通るまで一切始まらない。ポート競合や
DBオープン失敗も、取得・配信を始める前に検出して終了する。

エラーになる例:

- `ATLAS_SOURCES` に未知の情報源ID（タイプミスで全停止する事故防止。
  指定可能IDの一覧が表示される）
- `ATLAS_SOURCES` に `cwa` / `dmdss` を指定したがAPIキーが未設定
- 非ループバックbindで管理者トークン未設定、トークン16文字未満・重複
- `ATLAS_DELIVERY_MODE=live` で配信先が1つも無い
- Discord Webhook URL が `http://`（URL自体が秘密情報のため平文禁止）
- カスタム地図タイルで帰属表示（`ATLAS_MAP_TILE_ATTRIBUTION`）未設定
- `ATLAS_DB_PATH` の親ディレクトリが無い／ディレクトリを指定した
- `ATLAS_FLASH_FONT_PATH` が存在しない、`ATLAS_PORT=0`

警告になる例（起動はする）:

- 未知の `ATLAS_*` 変数（タイプミスの可能性。値は無視される）
- トークン未設定（ループバック全員が管理者扱い。下記「公開方法」参照）
- 再配布条件のため既定無効の情報源（evac-yahoo / soramame /
  telecom-outage / power-outage / bmkg / evac-portal / mlit-road /
  nowphas の8経路）を
  明示的に有効化した（既定では公開面に出ず管理面のみ。
  `ATLAS_PUBLIC_SOURCES` で公開した場合も警告。docs/data-sources.md、
  docs/source-coverage.md 参照）
- `ATLAS_PUBLIC_EEW=full`（EEWを公開面にそのまま再配信）、
  `ATLAS_CORS_ORIGINS` 設定（許可オリジンの列挙）
- 実配信（live）で承認ゲートが無効（通知が自動送信される）
- 保持期間0（削除無効＝DB肥大）、承認TTL無期限、集約ウィンドウ0
- コンソール未ビルド、自前ホストタイルの帰属表示未設定

### 公開方法と認証

- 既定はループバックのみ。外部公開する場合は
  `ATLAS_HOST=0.0.0.0` 等＋管理者トークン（16文字以上）が必須で、
  無いと起動しない。TLS終端はリバースプロキシ側で行う想定。
- **リバースプロキシ経由で公開する場合も管理者トークンは必須**。
  トークン未設定だと「ループバック接続＝管理者」の互換モードになり、
  プロキシ経由の全利用者が管理者として扱われてしまう。
- 権限: admin（全操作）/ operator（承認・配信監査・運用状態・
  再処理ドライラン）/ viewer（管理DTO閲覧）。トークンは
  `Authorization: Bearer <token>` または `x-atlas-token` ヘッダー。
- 公開DTOには内部情報源ID・外部ID・メタデータ・エラー詳細・
  資格情報の有無を含めない。面ごと公開ポリシー: opt-in情報源は
  有効化しても既定では公開面に出ず、`ATLAS_PUBLIC_SOURCES` で
  明示公開する。`ATLAS_INTERNAL_SOURCES` で通常公開の情報源も
  隠せる。EEWは `ATLAS_PUBLIC_EEW`（既定summary=表示用要約のみ）。
  詳細は docs/source-coverage.md。
- 公開APIは別ドメインのサイトからも使える: CORS許可オリジン
  （`ATLAS_CORS_ORIGINS`、既定無効）、ETag/Cache-Control＋304、
  IP単位レート制限（429＋Retry-After、認証済みは対象外。
  プロキシ配下では `ATLAS_TRUST_PROXY` の注意を .env.example で
  確認）、SSEの Last-Event-ID リプレイ、カーソルページング、
  複数kind・最低重要度・期間・since フィルタ。
  なお `GET /api/v1/sources` の公開応答には情報源ID・稼働状態・
  最終成功時刻が含まれる（コンソールの表示に使うため）。
- 地図タイル（自前ホスト分）とコンソールは無認証で配信される。
  公開してよいタイルだけを置くこと。

### 実配信を有効にする前に

1. dry-run のまま起動し、コンソールの配信判定タブ /
   `GET /api/v1/delivery-decisions`（operator）で、想定どおりの
   件数・集約になっているか確認する。特に初回同期（既存イベントの
   一括取得）は既定で情報源ごとに1件のダイジェストになる。
2. 配信先URLを設定し、`ATLAS_DELIVERY_MODE=live` にして再起動する。
3. 速報画像添付（`ATLAS_FLASH_IMAGE_ATTACH=on`）を使う場合は
   PNG生成に任意依存 `@resvg/resvg-js` とCJKフォントが必要。
   無ければSVG添付にフォールバックする（配信自体は失敗しない）。

## 3. 監視

| 手段 | 用途 |
|---|---|
| `GET /healthz` | 死活確認のみ（内部状態は一切返さない）。LB/監視のヘルスチェック用 |
| `GET /api/v1/ops/status`（operator） | 運用状態サマリ: 情報源の障害・陳腐化、集約/承認の滞留、直近配信失敗、配信時間の実測（`deliveryLatency`、直近7日・種別ごと）、DBサイズ、時計/TZ。`status: ok/degraded` と日本語 `warnings[]` |
| `GET /api/v1/sources`（管理DTO） | 情報源ごとの最終成功・連続失敗・エラー分類・次回実行・サーキットブレーカー |
| `GET /api/v1/deliveries`（operator） | 配信ジョブ一覧（payloadは既定で省略、`?includePayload=1` で取得） |
| `GET /api/v1/delivery-decisions`（operator） | 集約・繰り越し・抑制等の判定監査 |
| ログ（JSON lines） | `ingest failed` / `delivery failed permanently` / 10分ごとの劣化サマリ警告など |

- 配信時間の実測: 遷移ごとに情報源時刻（発生／発表）・検知時刻・
  配信判定時刻・互換APIのSSE送出時刻を `delivery_latency_samples`
  へ記録する。`ops/status` の `deliveryLatency.kinds[]` が種別ごとに
  件数と各段階の中央値・95パーセンタイル・最大（秒、情報源時刻起点）
  を返す。情報源時刻が無い・検知より未来（予報の対象時刻等）・
  7日を超えるサンプルは `excluded` として集計から除く。起動直後の
  初期同期（遡及取得）の遷移は記録自体をしない。互換APIへ
  送出されなかった遷移（リスナー不在・重複抑制等）は送出段階の
  件数に入らない。サンプルの保持期間はイベント保持期間と共有する。
- 情報源の取得失敗は「イベント無し」ではなく障害として記録される
  （既存イベントを解決・失効させたり復旧通知を出したりしない）。
  連続5回失敗でサーキットブレーカーが15分開く。
- ログの `ts` はUTC（ISO 8601）。APIの時刻もUTCで、コンソールと
  通知・速報画像ではJST表示する。ホストのTZは運用に影響しない
  （内部処理はUTC/JST固定換算）が、ログを目視するなら
  `Asia/Tokyo` か UTC のどちらかに統一しておくと混乱が少ない。
  サーバーの時計ずれは、取得間隔・失効・Discord署名検証（±5分）に
  影響するので NTP 同期を維持すること。
- アーカイブ検索の `from`/`to` は、日付のみなら日本時間の0時、
  日時はタイムゾーン付き（`+09:00` / `Z`）が必須。TZ無し日時は
  サーバーのTZで解釈が変わるため受け付けない。

## 4. バックアップと復元

DBは SQLite（WAL）1ファイル。**稼働中に `atlas.db` だけをコピー
しないこと**（WAL内の未反映分が欠ける）。専用スクリプトを使う。

```sh
# オンラインバックアップ（稼働中でも安全。VACUUM INTO 方式）
npm run backup                    # ./backups/ に日時付きで作成
npm run backup -- --db /srv/atlas/atlas.db --out /backup/

# 復元ドリル（バックアップ→検証→復元→起動相当オープンまで通し確認）
npm run restore-drill

# 復元（サーバー停止後に実行）
npm run restore -- ./backups/atlas-backup-YYYYMMDD-HHMMSS.db --force
```

- バックアップには `.manifest.json`（sha256・スキーマ版・テーブル
  件数）が付き、復元前に整合性チェックとハッシュ照合を行う。
  壊れたバックアップでは復元しない。
- 復元先に既存DBがある場合は `--force` が必要で、上書き前に
  安全コピー（`atlas.db.pre-restore-<日時>.db`）を自動作成する。
  旧DBの `-wal`/`-shm` は復元ファイルに再生されないよう除去する。
- 推奨頻度: 日次バックアップ＋世代管理（保持数は外部の仕組みで）、
  復元ドリルは月次とアップグレード前後。**ドリルしていない
  バックアップは無いものとして扱う。**
- 復元後は、復元時点以降に送信済みだった通知が再送される場合が
  ある（配信キューも巻き戻るため）。重複通知があり得ることを
  運用者間で共有しておく。逆に、復元時点以降のイベント・承認・
  購読は失われる。
- バックアップファイルには生ペイロードや承認履歴も含まれる。
  アクセス制御した場所に置くこと。

## 5. DB肥大と保持

- 保持期間の既定: 解決済み/失効イベント・配信判定・承認履歴 90日
  （`ATLAS_RETENTION_EVENT_DAYS`）、生ペイロード 30日
  （`ATLAS_RETENTION_RAW_DAYS`）。毎分のメンテナンスで削除する。
  `0` は削除無効（警告が出る）。配信キューの完了ジョブもイベント
  保持期間で削除される（保留中は削除しない）。
- 生ペイロードは同一本文の再取得では行を増やさない（取得時刻だけ
  進む）。それでも大きな一覧（河川・避難・道路等、1件最大1MB）を
  高頻度で取得する経路では日数保持の内側でDBが膨らむため、
  `ATLAS_RETENTION_RAW_PER_SOURCE`（ソースごとの最新件数上限、
  既定0=無制限。例: 24）を併用して直近分だけに絞ること。
  `ops/status` のDBサイズを監視し、大きくなったら次を行う:
  1. バックアップを取る
  2. サーバーを停止する
  3. 古い完了ジョブを削除する（例: 90日より前の sent/dry-run/failed）
  4. `VACUUM` でファイルサイズを回収する（削除だけでは縮まない）
  5. 起動して `ops/status` を確認する
- WALファイルが本体より大きく育つ場合は、長時間の読み取りや
  チェックポイント未実施を疑う。再起動で概ね解消する。

## 6. 障害対応

### 情報源が取得できていない

1. `GET /api/v1/ops/status` の `sources.problems` で対象と理由を見る。
2. `GET /api/v1/sources`（管理DTO）で `lastErrorClass` を確認:
   network（到達性/DNS）/ rate-limit（相手側制限。間隔を空ける）/
   auth-config（APIキー）/ format（提供元の形式変更。パーサ修正が
   必要）/ internal（ATLAS側の不具合）。
3. サーキットブレーカー開放中は最大15分再試行しない。設定を直した
   直後に確認したい場合は再起動する（起動直後に取得を試みる）。

### 配信が滞留している

1. `ops/status` の `delivery`（集約待ち件数・最古・繰り越し回数）と
   `warnings` を見る。レート制限の繰り越しは正常動作の場合がある
   （既定: 情報源ごとに10分5件、超過分は次ウィンドウへ繰り越し、
   最長1時間で強制送信）。
2. `GET /api/v1/deliveries` で `failed` の `lastError` を見る
   （HTTPステータス、到達性、Webhook URL失効など）。
3. 配信は at-least-once: 送信直後にプロセスが落ちると、再起動後に
   同じ通知が再送されることがある（重複防止はクールダウンと
   判定監査で緩和するが完全ではない）。

### 承認待ちが溜まっている

コンソールの承認タブ / `GET /api/v1/approvals`（operator）で
承認・却下する。TTL（既定24時間）で自動失効し、その通知は
配信されない。承認の記録後に配信解放が失敗した場合は500と承認IDが
返り、再承認はできない（ログを確認して手動再送を検討する）。

### 起動しない

起動エラーメッセージが原因と直し方を示す。代表例:

| 症状 | 対処 |
|---|---|
| ポート使用中 | 既存プロセスを確認するか `ATLAS_PORT` を変更 |
| DBを開けない | 親ディレクトリ・権限・破損を確認。破損時はバックアップから復元 |
| 設定の組み合わせエラー | 表示された変数を修正（2章） |
| タイルソース不正 | `ATLAS_MAP_TILE_SOURCE` のパスと形式（XYZディレクトリ / MBTiles）を確認 |

### DBが壊れた疑い

サーバーを停止し、`npm run restore-drill -- --db <対象>` で
整合性を確認する。失敗したら最新バックアップから復元する（4章）。
壊れたファイルは上書き前に安全コピーされるので、後から調査できる。

## 7. 更新（アップグレード）

1. バックアップを取り、復元ドリルを通す。
2. 新しいコードを取得し `npm ci`、`npm run verify`
   （公開前チェック・境界・型・テスト・コンソールビルド）。
3. `npm run build` で tsc 出力とコンソールを再ビルドする。
4. サーバーを再起動する。DBマイグレーションは起動時に自動適用
される（**後方互換は保証しない**。以前のバージョンに戻す場合は手順1の
   バックアップからDBも復元する）。
5. `/healthz`、`ops/status`、コンソール、配信判定を確認する。
   実配信中は、再起動直後に滞留ジョブがまとめて送られる場合がある。

依存関係の脆弱性・更新:

```sh
npm audit      # 既知の脆弱性（レジストリの advisory API を参照）
npm outdated   # 更新可能な依存
npm update     # package-lock.json の範囲で更新（更新後は npm run verify）
```

- 実行時依存は最小限（React/ReactDOM はコンソールのみ、
  `@resvg/resvg-js` は任意依存）。Node.js 本体の更新も定期的に行う。
- 月次程度で `npm audit` / `npm outdated` を確認し、更新は
  バックアップ取得後に行う。CIで `npm run verify` を回すこと。

## 8. APIの上限（大量データ対策）

| 項目 | 上限 |
|---|---|
| 一覧系 `limit` / `offset` | limit 1〜500（既定100）、offset 0〜1,000,000。不正値は400（黙って丸めない） |
| アーカイブ検索 | キーワード200文字以内、期間10年以内 |
| POSTボディ | 承認・再処理 64KB、Discord interactions 256KB（超過は413） |
| SSE接続 | 同時200（超過は503）。未読ライブフレームの滞留は30秒の猶予で判定し、排出が進まない接続だけを切断（取り込みの同期バースト数百件では切断しない。ソフト上限100件／256KiB超の滞留では同量以上の排出進捗を要求し、上限以下の無排出滞留は約5分で切断）。絶対上限は1接続10,000件／16MiB。ハートビートは滞留中は送らない |
| 生ペイロード保存 | 1件1MBで打ち切り、APIでは本文を返さない |
| 集約待ち | バケットごとに既定5,000件（超過は破棄して判定に記録） |

エラーレスポンスは `{ "error": { "code": ..., "message": "日本語の説明" } }`
形式。`code` は機械判定用で安定、`message` は人間向け。

## 9. トラブルシュート表

| 症状 | 確認すること |
|---|---|
| コンソールが表示されない | `npm run build:console` 済みか。起動ログの警告を見る |
| 地図が模式図になる | タイル取得失敗（オフライン/提供元障害）か `ATLAS_MAP_TILES=off`。帰属表示とあわせて確認 |
| 通知が来ない | dry-runでないか、重要度閾値、集約待ち、承認待ち、購読設定。`delivery-decisions` で判定を見る |
| 通知が多すぎる | 集約がoffでないか、即時閾値（tile系は high でも個別配信）。`ATLAS_DELIVERY_IMMEDIATE_SEVERITY=critical` 等 |
| 同じ通知が2回来る | 再起動・復元直後の再送（at-least-once）。頻発するなら配信先の応答遅延を疑う |
| 情報源が unknown のまま | 資格情報必須の情報源はキー未設定だと待機状態。明示指定した場合は起動エラーになる |
| PNG画像が501 | `@resvg/resvg-js` とCJKフォントの有無。SVGは使える |
| Discordコマンドが401 | 公開鍵の誤りか、サーバー時計ずれ（±5分） |
| DBファイルが大きい | 5章（保持期間、配信キュー手動削除、VACUUM） |
| 起動直後に警告が多い | 2章の警告一覧と照合。未知の `ATLAS_*` はタイプミス |
