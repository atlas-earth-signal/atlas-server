# Known limitations

[English](known-limitations.en.md) | [日本語](known-limitations.md)

Areas that are implemented but not yet verified against live
upstreams, or deliberately left incomplete. Per-source coverage and
terms are documented in the ingest package, not in this repository.

- dmdss live connection (no credential in the development
  environment) and its structured detail extraction.
- power-outage TEPCO / Chubu / Okiden reachability from some
  networks (403 from the development environment; parsers are
  fixture-verified).
- fdma damage tables extract only when validation passes (one live
  report did, one safely fell back). telecom-outage SoftBank/Rakuten
  list formats need live-network verification (403 from the
  verification egress); Docomo non-normal `data-status` values are
  unobserved. traffic-anomaly remains unimplemented (no baseline /
  false-alarm evaluation; xroad redistribution unconfirmed).
  soramame PM2.5 thresholds are an hourly marker, not the official
  advisory judgement.
- wbgt live CSV format (off-season at verification time).
- Detector/intelligence rules (severity thresholds, grouping) —
  severity is explicit per adapter where the upstream provides a
  level, otherwise a conservative default.
- Delivery volume: mlit-road (~1.3k active closures) and tile
  sources (up to 245/735 tile events per frame) are handled by
  digest aggregation (default on): below-high severities aggregate
  per source × kind over 60s, non-immediate deliveries are
  rate-limited per source (5/10min, excess carried), and the
  first-sync backlog is one digest per source. Tile level 4 (high)
  still delivers individually under the default immediate
  threshold; set `ATLAS_DELIVERY_IMMEDIATE_SEVERITY=critical` to
  aggregate it.
