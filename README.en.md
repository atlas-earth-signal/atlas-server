# earth-signal-server

[日本語](README.md) | [English](README.en.md)

[![CI](https://github.com/atlas-earth-signal/atlas-server/actions/workflows/ci.yml/badge.svg)](https://github.com/atlas-earth-signal/atlas-server/actions/workflows/ci.yml)

An HTTP server that aggregates disaster and infrastructure information
and delivers alerts. It provides a public API, a compatibility API
contract, SSE, operational status, and Discord voice readout. Web
console static files can be served from the directory specified by
`ATLAS_CONSOLE_DIR` (`console-dist/` when unset).

Defaults are on the safe side: it listens on loopback only, delivery is
dry-run (no real sending; Discord live posts and voice readout also
stop in dry-run by default and only send with explicit opt-in), alert
image attachment is off, the compatibility API is disabled, and
earthquake early warnings on the public surface are summary-only
(display summary only).

The health check is `GET /healthz` (`{"status":"ok"}`). Only when the
compatibility API is enabled does `GET /health` (`{ok, version}`) for
compatibility clients also respond (404 when disabled).

## Running

```sh
npm install @atlas-earth-signal/earth-signal-server
npx earth-signal-server
```

Configuration is via environment variables. See `.env.example` for all
items and defaults, `docs/operations.md` for operating procedures, and
`docs/compat-api.md` for the compatibility API contract (in Japanese).

## Development

```sh
npm ci
npm run verify
```

Node.js 22 or later is required.

Dependency updates and rollback: see [docs/dependencies.md](docs/dependencies.en.md).

## License

MIT License (see `LICENSE`).

## Disclaimer

This software is unofficial and does not replace official announcements
from the Japan Meteorological Agency or other authorities. Follow
official announcements for decisions affecting life and property.
Redistribution terms for source data differ per provider; if you run a
public instance, check each provider's terms.
