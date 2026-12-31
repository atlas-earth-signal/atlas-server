# Changelog

## [Unreleased]

- ドキュメントを日本語正本へ統一した: `docs/dependencies.md`・`docs/known-limitations.md`・`docs/publishing.md` は日本語版を正本ファイル名、英語版を `.en.md` とし、言語切替・参照リンクを更新した（旧 `.ja.md` は廃止）。英語のみだった `docs/known-limitations.md`・`docs/publishing.md` は日本語訳を新規作成した

### Changed

- 📌 READMEを日本語正本に統一した（日本語を `README.md`、英語を `README.en.md` とし、相互リンクと参照を更新）。

- Pin dependencies with `package-lock.json`, switch CI/publish and
  setup docs to `npm ci`, add Dependabot (weekly, minor/patch
  grouped) and a CI dependency audit guarded by a lockfile-size
  check, plus dependency update/rollback docs. Override `tmp` to `^0.2.7` so the audit
  passes at the high severity level.
- Persist the Discord live-post message ID in the database
  (`discord_live_messages`) so restarts keep editing the existing
  message instead of posting a new one. A deleted message (404) is
  reposted once; transient edit failures keep the ID and retry.
- Stop Discord live posting and voice announcements in dry-run mode
  by default. They bypass the delivery queue, so they previously sent
  for real even in dry-run. Set `ATLAS_DISCORD_ALLOW_IN_DRY_RUN=on`
  to explicitly opt in while staying in dry-run; startup warns either
  way when a destination is configured.
- Document and test the compat API EEW summary contract (target
  prefectures, estimated maximum intensity, hypocenter name, origin
  time, warn/cancel/final flags) and how it differs from the public
  summary, including cancel reports and detail-value non-leakage.
- Fix public DTO field gating so console-read kinds (flood, tide-info,
  heat, sediment, lightning, warning family) receive their display
  fields, and validate `sourceUpdatedAt` as a timestamp.
- Keep EEW cancel/final/warn flags in the summary mask so summary
  flash cards render cancelled reports as cancelled.
- Return 404 for `/health` and `/v1/*` when the compat API is
  disabled, instead of serving the console SPA fallback.
- Recognize Discord live/voice environment variables at startup and
  warn on incomplete combinations; voice announcements no longer
  require a live-post channel.
- Align README, operations/compat docs, and `.env.example` with the
  implementation (default source count, health endpoints, safe
  defaults).

## 0.1.0

- Initial release.
