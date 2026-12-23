# Changelog

## Unreleased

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
