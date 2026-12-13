# Update Center — Verification Runbook

**Added:** 2026-12-13 (deployment pipeline verification pass)
**Scope:** How to verify the in-app updater end-to-end in this environment.

## Why this runbook exists

The first live update attempt (f0cf615) failed at the release type check —
a `tsc` error that CI also caught. The pre-push verification had used a
full-repo root `tsc` program (pre-existing out-of-src error baseline) instead
of the CI-scoped `tsconfig.ci.json`. That gap is now closed: the push gate is
the exact CI program, and CI is green before anything ships.

## Verified pipeline stages (observed 2026-12-13)

`fetching → preparing → dependencies → building (isolated tsc + build:preview)
→ backup → activating (atomic pointer flip) → restarting → verifying
(fingerprint + health) → completing` — with automatic rollback on any stage
failure and holds around the dev server and mini-services throughout.

## Operator checks after any update

1. Admin → Update Center: `runningSha == latestSha`, `updateAvailable: false`.
2. `GET /api/health` — green; ledger invariants ok.
3. Preview panel loads the marketplace; buyer/seller/admin logins work.
4. `CI` on GitHub: the deployed commit's run is green.

## Known constraints

- The updater only offers a target that is NEWER than the running commit. In
  a single-checkout sandbox the working tree IS the running source, so a
  deployment test needs a commit pushed from outside the checkout (clone) to
  make the remote genuinely ahead.
- Database migrations must be backward-compatible across a release swap
  (the runner does not back up Postgres; releases are code-atomic).
