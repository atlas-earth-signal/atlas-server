# Dependencies

[English](dependencies.en.md) | [日本語](dependencies.md)

Dependency versions are pinned by `package-lock.json`. Install with
`npm ci`, which installs exactly the locked versions and fails when
`package.json` and the lockfile disagree. Do not use `npm install`
for routine setup; it may rewrite the lockfile.

Dependencies under the `@atlas-earth-signal` scope are fetched from
GitHub Packages; set `NODE_AUTH_TOKEN` before `npm ci` (see `.npmrc`).

## Automated checks

- CI runs `npm audit --audit-level=high` after checking that the
  lockfile contains a plausible number of packages, so an empty or
  truncated lockfile cannot make the audit pass vacuously.
- Dependabot checks npm and GitHub Actions dependencies weekly.
  Minor and patch updates are grouped into one pull request; major
  updates arrive as separate pull requests for individual review.

## Updating

1. Review the Dependabot pull request (or run `npm update` /
   `npm install <package>@<version>` on a branch for a manual update).
2. Run `npm ci` and the project's verification (`npm run verify`
   where available), plus `npm audit --audit-level=high`.
3. Record the change under Unreleased in `CHANGELOG.md`.

## Rolling back

Revert the update commit (both `package.json` and
`package-lock.json` together), then run `npm ci` to restore the
previously locked versions. Never edit `package-lock.json` by hand.
