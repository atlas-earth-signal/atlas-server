# earth-signal-server

[English](README.md) | [日本語](README.ja.md)

[![CI](https://github.com/atlas-earth-signal/atlas-server/actions/workflows/ci.yml/badge.svg)](https://github.com/atlas-earth-signal/atlas-server/actions/workflows/ci.yml)

災害・インフラ情報の集約と警報配信を行うHTTPサーバーです。
公開API、互換API契約、SSE、運用ステータス、Discordボイス読み上げを
提供します。Webコンソールの静的ファイルは `ATLAS_CONSOLE_DIR` で
指定したディレクトリから配信できます（未指定時は `console-dist/`）。

既定値は安全側です: ループバックのみで待ち受け、配信は dry-run
（実送信なし。Discordライブ投稿・ボイス読み上げも dry-run では
既定で止まり、明示 opt-in でのみ実送信します）、速報画像の添付は
off、互換APIは無効、公開面の緊急地震速報は summary（表示用要約
のみ）です。

死活確認は `GET /healthz`（`{"status":"ok"}`）です。互換APIを
有効化した場合のみ、互換クライアント向けの `GET /health`
（`{ok, version}`）も応答します（無効時は404）。

## 起動

```sh
npm install @atlas-earth-signal/earth-signal-server
npx earth-signal-server
```

設定は環境変数で行います。全項目と既定値は `.env.example`、
運用手順は `docs/operations.md`、互換API契約は
`docs/compat-api.md` を参照してください。

## 開発

```sh
npm ci
npm run verify
```

Node.js 22 以上が必要です。ライセンスは MIT です。

依存関係の更新・戻し手順は [docs/dependencies.ja.md](docs/dependencies.ja.md) を参照してください。

## 注意

本ソフトウェアは非公式のもので、気象庁等の公式発表を代替する
ものではありません。生命・財産に関わる判断は公式発表に従って
ください。情報源データの再配布可否は提供元ごとに異なるため、
公開インスタンスを運用する場合は各提供元の条件を確認してください。
