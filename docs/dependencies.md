# 依存関係

[English](dependencies.en.md) | [日本語](dependencies.md)

依存バージョンは `package-lock.json` で固定します。インストールは
`npm ci` を使ってください。ロックどおりの版だけが入り、
`package.json` とロックが食い違うと失敗します。通常のセットアップで
`npm install` を使うとロックが書き換わることがあります。

`@atlas-earth-signal` スコープの依存は GitHub Packages から取得します。
`npm ci` の前に `NODE_AUTH_TOKEN` を設定してください（`.npmrc` 参照）。

## 自動確認

- CI はロック内のパッケージ件数が妥当か確認したうえで
  `npm audit --audit-level=high` を実行します。ロックが空・極小の
  まま監査が空回りして成功することはありません。
- Dependabot が npm と GitHub Actions の依存を週次で確認します。
  minor/patch 更新は1つのPRにまとめ、major 更新は個別PRで
  1件ずつ確認します。

## 更新手順

1. Dependabot のPRを確認します（手動更新の場合はブランチ上で
   `npm update` または `npm install <package>@<version>`）。
2. `npm ci` のうえ検証（`npm run verify` がある場合はそれ）と
   `npm audit --audit-level=high` を実行します。
3. `CHANGELOG.md` の Unreleased に記録します。

## 戻し手順

更新コミットを revert します（`package.json` と
`package-lock.json` を必ずセットで戻します）。その後 `npm ci` で
従来のロックどおりの版へ戻ります。`package-lock.json` は手で
編集しません。
