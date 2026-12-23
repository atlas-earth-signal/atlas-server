# a2s互換API（/v1/*）

既存クライアント（Webサイト、ボット群）が使う a2s 契約の互換層。
**既定では無効**で、`ATLAS_COMPAT_API=on` の明示 opt-in でのみ有効になる。
無効時は `/v1/*` と `/health` は通常の 404 になる。実装は
`src/compat.ts`（DTO 変換は `compat-dto.ts`、
マスター定義は `compat-master-data.ts`）。なお、クライアント名に
`aegis` を含む場合のスナップショット例外と、データセット名
`aegis-boundaries` は既存クライアント契約上の識別子であり、
互換のためそのまま保持している。

## エンドポイント

| 経路 | 内容 |
|---|---|
| `GET /health` | 死活確認（無認証）。`{ok, version}` のみ |
| `GET /v1/events` | 現在集合。`kind` / `source` / `since`（ISO または epoch ms、`updatedAt >= since`）/ `limit`（既定50、上限20000へクランプ）/ `cursor`。応答 `{events, nextCursor, truncated}`、新しい順。kind 未指定の一般取得はスナップショット種別（river/dam/tide/road-closure）を含まない（名前に `aegis` を含むボットクライアントは、シード・回収のため例外として含める）。スナップショットの現在値は kind 指定で取得する |
| `GET /v1/events/<id>/image.png` / `image.svg` | ATLAS速報カード画像。idは互換DTOのid（系列id優先）またはイベントid。面ポリシーはDTOと同じ（見えないソース・EEW offは404、EEW summaryはマスク描画）。PNG生成不可（任意依存・フォント無し）は501 `png_unavailable` で、クライアントは自前描画へフォールバックする |
| `GET /v1/status` | `{ok, version, eewDelivery, eewMode, counts, sources}`。counts は全34種別＋total。スナップショット種別はSQL件数、それ以外は現在集合（上限25,000件）の集計 |
| `GET /v1/stream` | SSE。接続時に現在集合をリプレイ（river/dam/tide/road-closure は除外。現在値は REST が正）して `event: ready`、以後は遷移を `event: <kind>` で配信。ハートビートはコメントフレーム |
| `GET /v1/master` | マスター索引（そのクライアントに見えるデータセットのみ） |
| `GET /v1/master/<name>` | マスター本文。未知名・不可視は 404 `unknown_master_dataset`、未用意は 503 `master_unavailable` |

メソッドは GET のみ（他は 405）。エラーは `{error: "<code>"}` 形
（`unauthorized` / `rate_limited` / `invalid_parameter` /
`unknown_master_dataset` / `master_unavailable` / `not_found` /
`method_not_allowed` / `too_many_connections`）。

イベント封筒は `kind / id / key / source / sources[] / receivedAt /
updatedAt` ＋種別別フィールド。ただしスナップショット種別
（river/dam/tide）の REST・再生 DTO は痩身形で、封筒は
`kind / key / updatedAt` のみ、本文・タイトル等の未消費
フィールドと null の量・全 null の thresholds は省略する
（河川全量シードをプロキシの応答上限に収めるため）。ライブ
SSE フレームは従来の封筒と全フィールドを保つ。JSON 応答は
`Accept-Encoding: gzip` に対して gzip 圧縮で返す
（SSE・304・HEAD は除く）。河川・ダムの `observedAt` は
秒なし JST テキスト形式（`YYYY/MM/DD HH:MM`）。`key` は経路＋外部ID由来の安定同一性で、
続報では key が同じまま `updatedAt`（内容変更時刻。無変更の再取得では
進まない）が進む。保持モデル: リスト型は解決済みも72時間保持、
有効集合・スナップショット型は有効分のみを REST/リプレイに出し、
解除は SSE の配信専用フレーム（warning/sediment/heat/lightning の
`released: true`、evacuation/road-closure の `status: "lifted"`、
power-outage/telecom-outage の `status: "recovered"`）で伝える。
EEW・津波は最新1件のみ。ATLAS が細かく保持する種別は契約単位に畳む
（停電は事業者×都道府県、雷は都道府県、タイル由来の土砂・洪水は
都道府県単位）。タイル中心が海上で中心判定では都道府県が決まらない
タイルは、タイル範囲内にある陸地（市区町村ポリゴン、国土数値情報
N03由来）が最も広い都道府県へ帰属させる。範囲内に陸地が無いタイルは
「不明」のままにする。

## 有効化とクライアントトークン

```sh
ATLAS_COMPAT_API=on
ATLAS_COMPAT_CLIENTS=web-client,bot-client
# クライアント名のハイフンはアンダースコア、大文字化して接尾辞になる
ATLAS_COMPAT_TOKEN_WEB_CLIENT=<16文字以上のランダム値>
ATLAS_COMPAT_TOKEN_BOT_CLIENT=<別のランダム値>
```

- 認証は `Authorization: Bearer <token>`。定数時間比較で、トークン値は
  ログ・DBに出ない。クライアントごとに失効できるよう、トークンは
  クライアント間および admin/operator/viewer と重複不可（起動時エラー）。
- レート制限はクライアントごと既定60リクエスト/分
  （`ATLAS_COMPAT_RATE_LIMIT_PER_MIN`、個別は
  `ATLAS_COMPAT_RATE_LIMIT_<名前>`、0で無制限）。超過は 429＋Retry-After。
  SSE 接続も1リクエストとして数える。
- bind は既存サーバー（`ATLAS_HOST` / `ATLAS_PORT`）に従う。外部公開は
  リバースプロキシで TLS 終端し、互換APIだけを公開する場合はプロキシ側で
  `/v1/*` と `/health` のみに絞ること。

## 面ポリシー（経路とEEW）

- 既定で見えるのは公開面ポリシーで公開の経路のみ。再配布条件のため
  opt-in の8経路（evac-portal / evac-yahoo / power-outage /
  telecom-outage / bmkg / soramame / mlit-road / nowphas）と、
  観測のみでイベントを生成せず再配布条件が未確認のため
  internal_only の xroad は、有効化していても既定では互換APIには
  出ない（`/v1/status` の sources にも出ない）。出す場合は
  クライアントごとに明示許可する（起動時に警告が出る。
  提供元条件の確認が前提）:

  ```sh
  ATLAS_COMPAT_SOURCES_BOT_CLIENT=power-outage,telecom-outage,mlit-road
  ```

  `ATLAS_PUBLIC_SOURCES` で公開面に出した経路は互換APIにも出る
  （公開判断は共通）。`dummy` はどのクライアントにも出ない。
- EEW はクライアントごとに `ATLAS_COMPAT_EEW_<名前>=off|summary|full`
  （既定 summary）。summary の範囲は下記「EEW summary 契約」で
  固定する（無認証アクセス有効時も同じ）。full は詳細再配信であり、
  有効な EEW 経路すべての再配布許可がある場合のみ使うこと
  （起動時に警告）。
  `eewDelivery` は off のときだけ false。

### EEW summary 契約

互換APIの EEW summary は、既存クライアントの表示に必要な範囲を
契約として出す。範囲を変える場合は契約変更として扱い、
`src/compat.test.ts` の契約テスト（キー集合・取消報・詳細値の
非漏洩）と本書を同時に更新すること。

出すもの（表示用）:

| フィールド | 内容 |
|---|---|
| `prefs` | 対象都道府県。警報対象（warnAreas）を優先し、空の予報級では予想震度分布の都道府県名だけを重複排除して出す |
| `estScale` | 予想最大震度コード（10〜70、不明は -1） |
| `hypocenter` / `region` / `title` | 震源地名（title は「緊急地震速報 <震源地名>」に合成） |
| `originTime` / `time` | 発生時刻／発表時刻（JST テキスト形式） |
| `isWarn` / `cancel` / `isFinal` / `isAssumption` | 警報／取消／最終報／仮定震源の区分 |
| 封筒 | `kind` / `id` / `key`（ハッシュ化）/ `source` / `sources` / `receivedAt` / `updatedAt` / `severity` / `status` |

出さないもの（キーは互換形のまま残し、値は null／空にする。
元の値は DTO のどこにも含めない）:
`body`・`magnitude`・`estMagnitude`（推定規模）・`depthKm`・
`lat`・`lon`・`serial`（報数）・`eventId`（上流イベントID）・
`areaScales`（区域別震度）・`areaArrivals`（到達予想）・
`lgForecast`（長周期予報）。`key` はハッシュ化し、上流
イベントIDを含めない。

取消報は解決済みになるため REST 現在集合（`GET /v1/events`）には
残らず、SSE ライブフレーム（同じ summary DTO、`cancel: true`）で
届く。最終報・警報・予報の区分も同じ DTO で伝える。

公開面（無認証の公開API・SSE・速報画像、`ATLAS_PUBLIC_EEW=summary`）
の summary とは範囲が違う。公開面は対象都道府県・予想最大震度を
出さない（`warnAreas` は空、`prefs` / `estScale` / `hypocenter` /
`originTime` のキー自体が無く、区分は `eewState` で表す）。
互換 summary の `prefs`・`estScale` は互換クライアント契約として
のみ出すもので、公開面へ広げないこと。
- 無認証アクセスは既定無効。公開リスナーと認証リスナーをプロキシで
  分離する構成でのみ `ATLAS_COMPAT_ALLOW_ANONYMOUS=on` を使う
  （公開経路のみ・EEW summary・IP単位レート制限
  `ATLAS_COMPAT_ANONYMOUS_RATE_LIMIT_PER_MIN` 既定60/分）。
  トークンが提示された場合は無認証に倒れず 401 になる。

## マスター配置

データ自体はリポジトリに入れない。`ATLAS_MASTER_DIR` のディレクトリに
`<name>.json` を置くと配信される（索引生成、ETag/304、
`Cache-Control: private, max-age=3600, stale-while-revalidate=86400`）。
対応名: stations / station-prefs / tsunami-stations / tsunami-zones /
coastline / eew-polygons / volcanoes / rivers / amedas /
forecast-compare / municipalities / primary-areas /
municipality-polygons / prefectures / world-countries / world-regions /
taiwan-admin / marine-areas / aegis-boundaries。
形状はクライアント契約どおり（座標は `[lon, lat]`、stations は
`{"stations":[{addr,lat,lon}]}`、coastline は `{"zones":{...}}` 等）。
壊れた JSON は配信せず 503 になる。

- 内部専用データセット（既定は aegis-boundaries。追加は
  `ATLAS_COMPAT_MASTER_INTERNAL=name,...`）は、クライアントの
  マスター許可リスト `ATLAS_COMPAT_MASTERS_<名前>=...` に明示された
  場合のみ配信され、それ以外には索引にも出ず 404 になる
  （本文はもちろん存在も漏らさない）。許可リスト未設定のクライアントは
  内部専用を除く全データセットを読める。許可リストを設定した場合は
  列挙したものだけが読める。
- `amedas` は気象庁の観測所表を実行時取得し日次更新する。
  `forecast-compare` は気象庁府県予報＋Open-Meteo 3モデル
  （ecmwf_ifs025 / gfs_seamless / jma_seamless）を47県庁所在地で
  30分周期に集約し version 1 形状で返す。どちらも取得失敗時は
  直近成功分を保持し、`X-Atlas-Stale: true` と
  `X-Atlas-Fetched-At` で鮮度を明示する（forecast-compare は
  `sources.<id>.stale` も付く）。一度も成功していない場合は
  503 `master_unavailable`。静的ファイル `<name>.json` があれば
  実行時取得に失敗したときのフォールバックとして使う。
- forecast-compare の47地点表は組み込み（県庁所在地名＋気象庁官署
  コード順序固定）。クライアント側の表と食い違う場合は
  `ATLAS_MASTER_DIR/forecast-capitals.json`（47件の
  `{city, office, lat, lon}`）で上書きできる。
- 取得元の規約確認は取得側パッケージのドキュメントに記録してある。

## 切替時の注意

- SSE は接続のたびにフルリプレイ＋ready を返す前提のクライアント
  （60秒で切断→再接続）でも問題ないよう、リプレイはスナップショット
  種別を除き最大5000件に抑えてある。river 全量は
  `GET /v1/events?kind=river&limit=20000` で取得する。
- ライブフレームの未読滞留は、取り込みの同期バースト（1ポーリングで
  数百件）では切断しない。滞留がある状態で30秒経っても排出が
  進まない接続だけを切断する（滞留が100件／256KiBを超える場合は
  同量以上の排出進捗を要求し、上限以下の無排出滞留は約5分で切断。
  絶対上限は1接続10,000件／16MiB）。
  切断されたクライアントは再接続＋REST回収で復旧する前提で、
  通常の読み手はバーストでも接続を維持できる。
  ハートビートは滞留がある間は送らない。
- 集約単位（停電の電力会社×都道府県、雷の都道府県等）のライブ
  フレームは約1.5秒束ねて最終状態の1フレームで送る。同一
  ポーリングで複数市区町村が同時に遷移しても、ほぼ同一内容の
  フレームが連続して重複投稿になることはない。
- 停電の `municipalities[]` には市区町村ごとの差分が付く:
  `status`（`ongoing` / `recovered`）、`change`（`new` 新たに /
  `ongoing` 継続 / `increased` 増加 / `decreased` 減少 /
  `recovered` 復旧 / `unknown` 前回値なし）、`previousHouseholds`、
  `deltaHouseholds`。部分復旧のライブフレームでは復旧した市区町村も
  `households: 0`・`change: "recovered"` で残り、集約合計には
  0戸として寄与する。REST／リプレイの現在集合には復旧済み
  市区町村は含まれない。
- 河川・ダムの名称は上流の現在値ファイルに含まれない（コードのみ）。
  運用者が `ATLAS_MASTER_DIR/kawabou-names.json` に
  `{stations:{<観測所コード>:{stationName,riverName,systemName}},
  dams:{<ダムコード>:{name,riverName,systemName}},
  rivers:{<河川コード>:{riverName,systemName}},
  systems:{<水系コード>:{systemName}}}` を置くと補完される
  （このファイル自体は配信されない）。マスタに無い観測所・ダムは
  都道府県名＋コードを暫定名として出す。
- counts の river / road-closure はそのクライアントに見える現在件数。
  mlit-road を許可していないクライアントでは road-closure は0になる。
- 出典表記はクライアント側の表示判断。`source` / `sources[]` は
  ATLAS の経路ID（p2p / dmdss / usgs / emsc / cwa / bmkg 等）で返すため、
  国外地震の出典表示はクライアント側で従来どおり解決できる。
