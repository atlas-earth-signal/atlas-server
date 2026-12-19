# earth-signal-server

[![CI](https://github.com/atlas-earth-signal/atlas-server/actions/workflows/ci.yml/badge.svg)](https://github.com/atlas-earth-signal/atlas-server/actions/workflows/ci.yml)

災害・インフラ情報の集約と警報配信を行うHTTPサーバーです。
公開API、互換API契約、SSE、運用ステータス、Discordボイス読み上げを
提供します。Webコンソールの静的ファイルは `ATLAS_CONSOLE_DIR` で
指定したディレクトリから配信できます（未指定時は `console-dist/`）。

## 起動

```sh
npm install @atlas-earth-signal/earth-signal-server
npx earth-signal-server
```

設定は環境変数で行います。運用手順は `docs/operations.md`、
互換API契約は `docs/compat-api.md` を参照してください。

## 開発

```sh
npm ci
npm run verify
```

Node.js 22 以上が必要です。ライセンスは MIT です。
