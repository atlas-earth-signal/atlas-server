# Publishing checklist

[English](publishing.en.md) | [日本語](publishing.md)

ATLAS is designed to be publishable (MIT code, no personal
infrastructure details, safe defaults), but making the repository
public and running a public instance are separate decisions with
separate obligations. This checklist covers both. The per-source
data terms behind the defaults are documented in the ingest package,
not in this repository.

## Before making the repository public

Code-side (done in-repo, keep them green):

- [ ] `npm run verify` passes on Node >= 22 (includes `check-public` working-tree
      scan for secrets / personal infrastructure details).
- [ ] `npm run check-public -- --history` passes (full-history
      patch scan; also a CI job). This is a lightweight pattern scan,
      not a substitute for GitHub secret scanning below.
- [ ] README disclaimer, LICENSE (MIT), SECURITY.md, and
      THIRD_PARTY_LICENSES.md are present and current.
- [ ] Opt-in source list matches the ingest package documentation:
      sources without a redistribution licence are off by default.
- [ ] No real credentials, webhook URLs, hostnames, or operator data
      in issues, PR descriptions, or release notes you are about to
      make visible.

GitHub-side (maintainer, at publish time):

- [ ] Settings → Code security: enable **secret scanning** and
      **push protection**.
- [ ] Settings → Code security: enable **Private Vulnerability
      Reporting** (SECURITY.md points reporters there).
- [ ] Enable **Dependabot alerts** and security updates
      (`.github/dependabot.yml` already schedules version updates
      for npm and github-actions).
- [ ] Repository description and topics (e.g. `disaster-information`,
      `earthquake`, `nodejs`, `typescript`); do not imply official
      status or affiliation with any data provider.
- [ ] Branch protection for `main` if contributions are expected
      (require CI `verify` + `secret-history-scan`).
- [ ] First release: tag, release notes with the unofficial /
      not-for-life-safety disclaimer, and known limitations
 (docs/known-limitations.md).
- [ ] Decide the support policy stated in SECURITY.md still matches
      reality (latest `main` only, pre-1.0).

## Before running a public instance

Publishing code does not grant rights in upstream data. A public
instance redistributes whatever it serves:

- [ ] Only enable sources whose terms allow your redistribution
      scope. Opt-in sources
      (evac-yahoo, soramame, telecom-outage, power-outage, bmkg,
      evac-portal, mlit-road, nowphas) need a deliberate decision;
      xroad is also off by default (observation only, no events).
      Enabling one alone does not publish it: opt-in sources are
      internal on the unauthenticated surfaces by default and appear
      there only when also listed in `ATLAS_PUBLIC_SOURCES`.
- [ ] Attribution is displayed and not stripped (console,
      notifications, digests, flash images, map tiles).
- [ ] `ATLAS_ADMIN_TOKEN` set (also behind a reverse proxy), TLS
      terminated at the proxy, approval gate considered for live
      delivery (`ATLAS_APPROVAL_*`; startup/ops warn while live
      delivery runs without it).
- [ ] Poll intervals left as shipped (per-source intervals, jitter,
      backoff, circuit breaker). Do not shorten them: many public
      instances polling aggressively can get a provider to block
      everyone. See the load notes in the ingest package
      documentation.
- [ ] Map tiles: browser fetches provider tiles directly; never
      bulk-download or proxy them. Custom/self-hosted layers need
      attribution (`ATLAS_MAP_TILE_ATTRIBUTION` is enforced;
      self-hosted sources warn when no attribution is known).
- [ ] The unofficial / not-for-life-safety disclaimer is visible to
      your users, not just in this repository.
