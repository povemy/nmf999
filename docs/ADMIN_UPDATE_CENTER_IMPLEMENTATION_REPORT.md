# Admin Update Center — Implementation Report

**Project:** NOMOFEE marketplace (Next.js 16 / Bun / PostgreSQL-Supabase)
**Module:** System Update Center — GitHub update review, safe deployment, health verification, automatic rollback
**Report date:** 2026-12-08
**Commits:** `953da8d` / `b1ae56a` (implementation), `17dae5f` (wiring + hardening + selftest), `9c9b9f5` / `5fc2047` / `c5e710e` / `15bce55` (drill-discovered fixes: selftest isolation guard, path normalization, sanitized build env, acknowledge history dedupe)

---

## 1. Executive Summary

The Admin Update Center gives authorised NOMOFEE administrators a single screen to (a) watch the health of the four platform services, (b) review exactly which commits exist on GitHub that production does not yet run, and (c) deploy an **approved commit** through an isolated, release-based pipeline that verifies service health afterwards and **automatically restores the previous release** if the new one does not verify healthy.

The whole pipeline was built around the **actual** sandbox/VPS architecture discovered by inspection (see §2) — no infrastructure was changed blindly. Because the development sandbox is not the production VPS, the deployment engine ships with **safe mode ON by default**: fetch / dependency install / production build run **for real** inside an isolated release directory, while activation, service restarts and rollback restarts are **simulated** (clearly marked in state, logs and UI). Turning safe mode off requires deliberate VPS configuration (restart adapter, service units, GitHub credentials) documented in `docs/ADMIN_UPDATE_CENTER_SERVER_GITHUB_SETUP.md`.

A hermetic **7-scenario failure-simulation selftest** exercises the real runner end-to-end against a local bare "fake GitHub" remote — including real frozen installs, real production builds, automatic rollback success and rollback failure — without restarting any live service. Results in §15.

**Honest scope statement:** everything in this report was implemented and tested in the development sandbox in safe mode plus hermetic drills. A **live** deployment (real GitHub fetch over the network, real service restarts, real activation) has **not** been executed and requires the VPS configuration in the companion setup guide before first use.

---

## 2. Initial Infrastructure Findings (verified by inspection)

| Prompt assumption | Actual finding |
|---|---|
| Port 3000 main app | Confirmed — but in this sandbox :3000 is the **production preview server** (`next build` standalone via `.next-preview`), started by `scripts/ensure-preview-stack.ts` / `start-preview.ts` under `preview-supervisor.sh`. The gateway (Caddy, root-owned) hardwires its default route to :3000. |
| Port 3002 dev server, offline in production | Confirmed running in the dev sandbox (that is its job here); the health monitor labels it **"expected offline"** and warns when it is up, per spec. The runner's verification treats :3002 online as a failure in the strict production posture (`UPDATE_VERIFY_DEV_OFFLINE=1`, default). |
| Port 3003 Chat Hub | Confirmed — socket.io hub as a mini-service (`mini-services/chat-service`), port fixed by design, kept alive by `scripts/ensure-mini-services.ts` (reboot resilience). |
| Port 3005 Scheduler | Confirmed — expiry scheduler mini-service (`mini-services/expiry-scheduler`), 30 s cron rail with a **DB heartbeat** (`cron.*` Setting rows) — it does also serve an HTTP status page on :3005, and the monitor uses **both** signals (see §13). |
| Caddy web server | Confirmed — repo `Caddyfile` (plain-HTTP :81 site block in the sandbox; TLS terminated at the platform edge). The `XTransformPort` gateway proxy is restricted to :3000 and :3003 only (F-06 remediation). |
| Process managers differ per service | Confirmed — :3000 preview-supervisor, :3003/:3005 mini-service supervisors; **no** PM2, **no** systemd in the sandbox. The restart engine is therefore **adapter-based** (§8), not hardwired to any one manager. |
| `/api/health` exists | Confirmed — `/api/health/live` (process-level, no DB) is the probe used. |
| PostgreSQL via Supabase | Confirmed — Prisma provider `postgresql`, connection via `SUPABASE_DATABASE_URL`. |
| Connected to GitHub | Confirmed — remote `github.com/povemy/nmf999`, branch `main` (HTTPS with embedded PAT in this sandbox; **never** logged — see §11). |

**Package manager:** Bun (`bun.lock`) — the runner detects the lockfile per release and supports `bun install --frozen-lockfile`, `npm ci`, `pnpm install --frozen-lockfile` and `yarn install --immutable`.

---

## 3. Existing Architecture Discovered (what the feature was built to fit)

- **App:** Next.js 16 App Router, TypeScript 5, Tailwind 4 + shadcn/ui (New York), lucide icons; admin backend is a single-page shell (`src/components/admin/admin-shell.tsx`) with view groups and a capability-gated nav.
- **AuthN/AuthZ:** session cookies + `requireCap()` server guard backed by a pure RBAC matrix (`src/lib/admin-caps.ts`) shared verbatim with the client (UI never offers what the API would reject). Roles: superadmin, ops, finance, moderator. Privileged caps (incl. the new `system.update`) additionally require a **confirmed TOTP enrollment** (MFA gate).
- **API conventions:** `src/lib/api.ts` `handle()/ok()/ApiError()` envelope, `rateLimit()` per-route buckets, `logActivity()` audit rows into `ActivityLog`.
- **Admin UI conventions:** `PageHeader`, `StatusChip`, `ConfirmDialog`, `ErrorState` primitives in `admin/ui-bits.tsx`; consistent Card layout; the Update Center follows all of them.
- **Deployment reality in the sandbox:** the preview serves :3000 **from the project checkout** (`.next-preview/standalone/server.js`), not from a release directory. The release-based layout (`releases/<sha>`, `current` symlink) that the Update Center manages becomes authoritative only when a service manager boots the app **from `current`** — that is VPS configuration, documented in the setup guide.

---

## 4. Implemented Features

| # | Feature | Status |
|---|---|---|
| 1 | Service health monitor (app/dev/chat/scheduler, app-level probes, latency, last check, refresh) | Implemented + tested (live probes) |
| 2 | Update check against GitHub (mirror fetch, running-commit resolution, ahead/behind, full changelog with file stats + GitHub links) | Implemented; tested against a local GitHub-layout remote (live GitHub fetch not exercised) |
| 3 | Pending-commit review UI (expandable changelog, author, timestamp, SHA, A/M/D counts, sample files) | Implemented + browser-verified |
| 4 | Deployment approval gated to `system.update` (superadmin/ops) + MFA; moderator read-only | Implemented + browser-verified |
| 5 | Deploy confirmation dialog (exact SHA, commit count, services, rollback promise, downtime warning, safe-mode notice) | Implemented + browser-verified |
| 6 | Detached deployment runner (`system-update.sh` → `setsid` → `update-deploy-runner.ts`) surviving app restarts | Implemented + selftest-verified |
| 7 | Nine-stage pipeline: fetching → preparing → dependencies → building → backup → activating → restarting → verifying → completing | Implemented + selftest-verified (safe mode) |
| 8 | Isolated release dirs (`git archive` of the exact SHA; live checkout never touched; no destructive git ops) | Implemented + selftest-verified |
| 9 | Lockfile-detected frozen dependency install (bun/npm/pnpm/yarn) | Implemented + selftest-verified (bun path) |
| 10 | Real production build in the release dir with bundle verification | Implemented + selftest-verified |
| 11 | Pre-deployment backup (recovery-point metadata + previous release retained) | Implemented + selftest-verified |
| 12 | Atomic activation (`current` symlink flip via tmp+rename) — simulated in safe mode | Implemented; live flip **not** exercised |
| 13 | Adapter-based service restart (simulate / preview-supervisor / systemd / pm2) — never the machine, never :3002 | Implemented; simulate + preview-supervisor code paths written, **systemd/pm2 adapters not executed** |
| 14 | Post-deployment health verification loop (app+chat+scheduler+dev-offline+SHA-match, retry with thresholds) | Implemented + selftest-verified (read-only probes) |
| 15 | **Automatic rollback** with restored-version verification; distinct `failed_rolled_back` vs `rollback_failed` outcomes | Implemented + selftest-verified (safe mode) |
| 16 | Success / failure / rollback screens with acknowledge (history preserved) | Implemented + browser-verified |
| 17 | Persistent job state + bounded history + localStorage resume + reconnect backoff (502/503 tolerated) | Implemented + browser-verified |
| 18 | Log viewer with server-side sanitization (tokens, credential URLs, home paths redacted) | Implemented + selftest-verified |
| 19 | Audit trail (ActivityLog rows for approval, terminal outcomes, acknowledgements) | Implemented |
| 20 | Release retention cleanup that never deletes active/previous releases | Implemented + selftest-verified |

---

## 5. UI/UX Design Summary

The Update Center is a native view of the existing admin shell (**System group → "Update Center"**, rocket icon), visible to every admin role; deploy/acknowledge buttons appear only for capability holders (mirrored server-side).

- **Page header** — running version (with source badge: build-env / active-release / git-head), branch, last update check ("x s ago", auto-refreshes), deployment status chip, "Check for Updates" button.
- **Service monitor** — four compact tiles: Production Application :3000, Development Server :3002 (**"Offline (expected)"** rendered as a healthy state with an amber warning when running), Chat Hub :3003, Scheduler :3005. Each tile: status tone, latency where measurable, probe detail line, relative "checked x s ago", auto-refresh every 15 s + manual refresh.
- **Update review card** — up-to-date / update-available / degraded states. Update-available shows running vs latest SHA, commits ahead, and an expandable changelog (collapsible per commit: message, author, timestamp, short SHA + GitHub link, +N/~N/−N file stats, sample file list).
- **Deploy confirmation** — explicit dialog: exact reviewed SHA, commit count, services that will restart, rollback promise, brief-downtime warning, safe-mode posture notice; confirm button disabled while submitting.
- **Live progress** — 9-step vertical stepper (pending/in-progress/completed/failed/skipped with per-stage timestamps + latest message), a compact dark terminal panel with the sanitized log tail (auto-scroll, copy-log button), and a reconnect banner ("System restarting — waiting for services to reconnect…") that appears on network errors while a job is active — never misreported as an auth failure. Polling: 2 s active, exponential backoff ×2 capped at 15 s during outages, 8 s idle.
- **Success screen** — green card: installed/previous SHA, duration, completion time, commits installed, current service health, "Acknowledge" (capability-gated; clears the notification, keeps history).
- **Failure screens** — three distinct outcomes: *failed before activation* ("live application untouched"), *failed_rolled_back* ("previous version restored" + restored SHA + verified-healthy timestamp), *rollback_failed* (red critical card requiring manual intervention, last recovery step shown). Success is only ever shown after all verification checks pass.
- **Deployment history** — collapsible table (job, status, target/previous SHA, duration, when, rollback outcome, safe-mode marker), newest first, from the persistent history file.

Responsive from 390 px mobile to desktop (single-column stacking, `sm:`/`lg:` grids), consistent with the design system, no new dependencies.

---

## 6. Backend Endpoints

All under existing conventions (`handle()/ok()/ApiError`, per-route rate limits, session + RBAC via `requireAdmin`/`requireCap`, activity audit where privileged).

| Endpoint | Method | Auth | Rate limit | Purpose |
|---|---|---|---|---|
| `/api/admin/system/services` | GET | any admin role | 120/min | Service board probes (app/dev/chat/scheduler) |
| `/api/admin/updates/check` | GET | any admin role | 10/min | Mirror fetch + comparison + changelog (read-only; never `git pull`) |
| `/api/admin/updates/install` | POST | `system.update` + MFA | 5/min | Validate SHA → lock → freeze changelog → persist state → spawn detached runner → **202 {jobId}** |
| `/api/admin/updates/status` | GET | any admin role | 240/min | Active/most-recent job state + sanitized log tail (80 lines) |
| `/api/admin/updates/history` | GET | any admin role | 60/min | Bounded history (50 entries) + retention setting |
| `/api/admin/updates/logs?jobId=` | GET | any admin role | 60/min | Sanitized full log (1000 lines; `latest` alias; job-id pattern enforced — no client paths) |
| `/api/admin/updates/acknowledge` | POST | `system.update` | 20/min | Mark terminal job acknowledged (idempotent; history preserved) |

`/api/admin/system/health` (deep DB/ledger board) already existed and is untouched; the light `services` probe above is deliberately separate for frequent polling.

**Commit-consistency guarantee (task §3):** the install endpoint resolves and pins the **full 40-hex reviewed SHA** into the job state; the runner re-verifies it exists and is an ancestor of the branch tip at fetch time. A branch that merely advances never substitutes a newer commit; a force-push that removes the reviewed commit **aborts** the deployment (`TARGET_NOT_ON_BRANCH`).

---

## 7. GitHub Integration Architecture

- **Single git source:** a `--mirror` clone under `<deployment-root>/repository` (all refs, no working tree). `git fetch --prune origin` only — **never** `git pull`, never inside the project checkout.
- **Remote URL resolution (priority):** `GITHUB_REMOTE_URL` (e.g. `git@github.com:owner/repo.git` with a read-only deploy key on a real VPS) → token-embedded HTTPS (`x-access-token:<GITHUB_TOKEN>@…`) → the checkout's own origin (sandbox) → anonymous public HTTPS.
- **Running-commit resolution:** `BUILD_GIT_SHA` env (injected by `start-preview.ts` / the runner) → `state/active-release.json` pointer → project git HEAD.
- **Comparison:** `rev-list --count` both directions against the branch tip; changelog via `git log` + `diff-tree --name-status` (adds/modifies/deletes + sample paths), 50 commits max. No GitHub REST API → no rate-limit surface, works with any credential type.
- **Ref-layout correctness (empirically fixed 2026-12-07):** GitHub serves only `refs/heads/*` + `refs/tags/*`; a mirror clone has **no** `refs/remotes/origin/*`. Branch resolution tries the tracking ref then falls back to `refs/heads/<branch>` — and the selftest's fake remote deliberately uses the GitHub layout to keep this path covered.
- **Degradation contract:** any failure (network, auth, missing commit, running commit foreign to the repo) returns `degraded: true` with `updateAvailable: false`. An update is never reported available unless the comparison completed reliably.

---

## 8. Deployment Architecture

```
Admin UI ──POST /install──▶ Next.js API (validate, lock, state, 202)
                                  │ spawn detached
                                  ▼
                 scripts/system-update.sh (setsid — new session)
                                  │ exec
                                  ▼
                 scripts/update-deploy-runner.ts  ← survives app restarts
       mirror fetch → git archive release → frozen install → build
       → backup → activate (atomic symlink) → restart adapter
       → health verify ──fail──▶ automatic rollback → verify again
                                  ▼
                 <deployment-root>/state/*.json  ◀── UI polls /status
```

- **Division of responsibility:** the HTTP request only validates and creates the job (single-flight lock + frozen changelog snapshot); every mutation afterwards belongs to the detached runner. A runner crash is caught by a last-resort guard that marks the job failed and releases the lock (selftest S-series prove the lock is always released on terminal states).
- **Restart adapters:** `simulate` (safe mode), `preview-supervisor` (this sandbox's real :3000 stack), `systemd` (`UPDATE_SYSTEMD_UNITS`, unit names strictly validated, invoked via `sudo systemctl restart <unit>`), `pm2` (`UPDATE_PM2_PROCESSES`). The machine is never restarted; the dev server is never started.
- **Locking:** atomic `mkdir` lock dir with holder info (job id, SHA, pid). Stale locks (dead pid, or older than 30 min) are reclaimed; the runner re-stamps the lock with its own pid so a dead runner is reclaimable instantly. Duplicate requests get `409 DEPLOYMENT_ACTIVE` / `DEPLOYMENT_LOCK_HELD`.
- **Shell safety:** the only shell entry (`system-update.sh`) validates the job id against `^job-[a-z0-9-]+$` and never interpolates anything else; the runner re-validates. All child processes are spawned with **argument arrays** — no user input ever reaches a shell string. Systemd/pm2 names are regex-validated before use.

---

## 9. Release Directory Structure

```
<DEPLOYMENT_ROOT>/            (default: <project>/../.nomofee-deployments —
                               OUTSIDE the project tree so platform reboot
                               git-snapshot restores cannot wipe runtime state)
├── repository/               git --mirror clone (fetch-only source)
├── releases/
│   └── <full-sha>/           git archive of the EXACT approved commit
│                             (no .git dir; .env → ../shared/environment/.env
│                              symlink — secrets never copied into the tree)
├── current -> releases/<sha> atomic tmp+rename flip (activation / rollback)
├── shared/
│   ├── environment/.env      single shared env file (0600), seeded once
│   ├── storage/  uploads/  logs/   (reserved per layout convention)
├── state/
│   ├── update-state.json     ACTIVE job (atomic tmp+rename writes)
│   ├── update-history.json   bounded 50-entry terminal history
│   ├── active-release.json   which release `current` targets
│   ├── deployment.lock/      single-flight lock (atomic mkdir)
│   └── deployment-backups/<jobId>.json   pre-deployment recovery points
└── logs/<jobId>.log          full deployment log (0600)
```

Retention keeps the newest `UPDATE_RELEASE_RETENTION` (default 5) releases and **never** deletes the active or immediately-previous release.

---

## 10. Backup and Rollback Architecture

- **Pre-deployment backup (mandatory stage):** `<jobId>.json` records previous release SHA/dir, previous `current` symlink target, deployment metadata and the frozen changelog. The previous release **directory** is retained on disk (retention policy above).
- **Rollback triggers:** failure at activating / restarting / verifying (any post-activation failure), including health-verification timeout, SHA mismatch of the active pointer, or a required service staying unhealthy past the deadline. Thresholds are configurable (`UPDATE_HEALTH_TIMEOUT_MS` 180 s default, `UPDATE_HEALTH_INTERVAL_MS` 5 s default) — a brief blip retries, it does not immediately roll back.
- **Rollback procedure:** record reason → status `rolling_back` → restore previous pointer (atomic symlink flip) → restart services via the same adapter → **re-verify** the previous version's health (bounded at min(timeout, 120 s)) → `failed_rolled_back` only if the restored version verifies healthy. The failed release's directory and logs are preserved for investigation.
- **Rollback failure:** if the restored version does not verify either, the job becomes `rollback_failed` with the last recovery step recorded — the UI shows a critical manual-intervention card and never claims the previous version was restored.
- **Database honesty:** the backup is an **application-code** recovery point. The PostgreSQL/Supabase database is **not** snapshotted by this pipeline; migrations must stay backward-compatible with the previous release, and destructive migrations must be handled by a separate documented maintenance procedure. This constraint is recorded inside every backup file.

---

## 11. Security and RBAC Implementation

- **Server-side auth on every endpoint** (`requireAdmin` for reads, `requireCap("system.update")` for install/acknowledge). Frontend gating is cosmetic only, as required.
- **Moderator:** may view health, check updates, review commits, watch progress, read history/logs — **cannot** deploy or acknowledge (cap absent server-side; buttons simply not rendered).
- **MFA:** `system.update` is in `MFA_REQUIRED_CAPS` — an un-enrolled superadmin/ops cannot trigger a deployment (defense in depth alongside the existing money-cap gates).
- **Rate limits** per route (§6) plus the single-flight lock as the true duplicate-deployment guard.
- **No secrets in logs:** every log line is sanitized server-side before leaving the API — `x-access-token:…`, `https://<cred>@github.com/…`, `ghp_…`, `github_pat_…`, generic `SECRET|TOKEN|KEY|PASSWORD=…` values redacted; `/home/<user>/…` paths collapsed to `~/…`. The selftest asserts the sanitized output. Remote URLs are never printed raw anywhere (the runner logs only redacted forms).
- **No client-controlled paths:** the logs endpoint accepts only the server-generated `job-[a-z0-9-]+` id pattern (`latest` alias resolves server-side); the reader resolves inside the deployment root's `logs/` dir. Path-traversal guard covered by the selftest (`../evil`, uppercase ids rejected).
- **No arbitrary shell:** argument-array spawns only; fixed executable paths; strictly validated job ids and service-unit names; no user input in any command string.
- **Least privilege:** the web app never gains root/SSH; on a real VPS the runner runs as the deployment service account with sudo rights limited to the configured `systemctl restart <units>` (setup guide §F). GitHub credentials stay server-side (env / deploy key file), never in the API responses, browser storage or frontend code.
- **Filesystem:** deployment root and state files created `0700`/`0600`.

---

## 12. Persistent State and Logging

- All state lives under `<deployment-root>/state/` — **outside** the app process and outside any release dir, so it survives app restarts and release switches. Every write is tmp-file + rename (atomic on POSIX).
- The UI persists the active job id in `localStorage` (`nmf-uc-active-job`); on refresh it resumes monitoring from the **server-side** state (the source of truth), tolerating 502/503/network errors during restarts with exponential backoff (2 s → max 15 s) and the "System restarting — waiting for services to reconnect…" banner. Temporary connection loss is never interpreted as an auth failure.
- `beforeunload` protection is installed **only while a deployment is active** and removed on completion.
- History: bounded (50) append-on-terminal list, plus tamper-resistant `ActivityLog` audit rows (`admin.update.install_approved`, `admin.update.acknowledged`, `system.update.<status>` from the runner).

---

## 13. Health Verification Strategy

Port availability is never treated as health:

| Service | Probe | Healthy means |
|---|---|---|
| App :3000 | `GET /api/health/live` | HTTP 200 + JSON body (process-level, no DB dependency); latency recorded |
| Dev :3002 | same probe | **No listener** = expected/healthy ("Offline (expected)"). A listener produces an amber warning ("should be offline in production"), and fails strict verification (`UPDATE_VERIFY_DEV_OFFLINE=1`) |
| Chat :3003 | `GET /socket.io/?EIO=4&transport=polling` | HTTP 200 **and** a `"sid"` in the body — a real handshake, not a held port |
| Scheduler :3005 | status page **+** DB heartbeat | Process alive (status page answers) **and** the freshest `cron.*` Setting row updated within 90 s (3× the 30 s cadence) — proves ticks actually flow; process-only = *degraded* |

Post-deployment verification additionally requires the active-release pointer to match the approved SHA. All probes are bounded (5 s) and never throw. Failure thresholds are retry-loop based (interval × deadline), so a single network blip retries instead of triggering rollback.

---

## 14. Testing Performed

**A. Hermetic failure-simulation selftest** — `scripts/readiness/update-center-selftest.ts` (committed). Runs the **real** runner through seven scenarios in an isolated deployment root (`/tmp/nmf-uc-selftest-*`) against a local bare "fake GitHub" remote with the **GitHub ref layout** (heads/tags only):

| Scenario | Injection | Expected |
|---|---|---|
| S1 | fail @ fetching | `failed`, live untouched |
| S2 | fail @ preparing (first-use mirror clone path) | `failed`, live untouched |
| S3 | fail @ dependencies | `failed`, live untouched |
| S4 | fail @ building | `failed`, live untouched |
| S5 | fail @ restarting (post-activation) | `failed_rolled_back`, previous restored + verified, real build artifacts present |
| S6 | rollback also fails | `rollback_failed`, critical manual path |
| S7 | no injection | `succeeded` (safe-mode drill), installed SHA = target |

Per scenario the suite asserts: final status, failed stage, per-stage statuses, rollback outcome, history entry, **lock released**, sanitized log (no `ghp_` tokens, no unredacted credential URLs, no `/home/<user>/` paths; malformed job ids rejected), backup + standalone-build artifacts for post-build scenarios, seeded previous release retained, and that safe mode **never flipped** the active-release pointer. S5–S7 perform real frozen installs and real production builds (~1–2 min each). The suite also hard-fails if the default deployment root was touched (isolation guarantee).

**B. Live UI drills through the real API (2026-12-08 01:42–02:06 UTC)** — four end-to-end deployments triggered from the Admin Update Center UI / install endpoint against the **real GitHub remote** (network fetch), each fetching, installing and building a real release in the default deployment root, in safe mode. This series is what production usage will look like, and it caught three real bugs the hermetic suite could not:

| Drill | Target | Outcome | Found → fixed |
|---|---|---|---|
| 1 | `9c9b9f5` | `failed` @ building | Turbopack `distDirRoot` panic — the default deployment-root path carried a `..` segment (the selftest's clean `/tmp` roots never hit it). Fix: `resolve()` the root everywhere (`5fc2047`) |
| 2 | `5fc2047` | `failed` @ building | Same panic with clean paths — the standalone app server injects `__NEXT_PRIVATE_STANDALONE_CONFIG` into its own runtime env (invisible to `/proc/environ`, hence to every reconstruction); it leaked into the release build child via the runner's `{...process.env}` spread and broke Turbopack's root inference. Fix: dependency-install and build children now run with a **sanitized deterministic env** (pass-through basics only; dropped key names logged; `c5e710e`) |
| 3 | `c5e710e` | `failed` @ building | Compile passed, TypeScript check OOM-killed (kernel kill at ~1.5 GB `next-build` RSS with the sandbox stack resident) — a genuine 3.9 GB-box memory-ceiling finding |
| 4 | `c5e710e` | **`succeeded`** | All 9 stages in 77 s with the dev server's memory freed during the build; verification all green (app/chat/scheduler healthy, dev offline, active SHA match) |

Verified live during the series: failure screens with stage/reason ("live application untouched" — the marketplace never went down through any failed drill), the deploy confirmation dialog (exact SHA, services, downtime, safe-mode notice), the changelog with file stats and GitHub links, the CSRF gate (a cookie-bearing POST without browser origin attribution is refused `403 CSRF_REJECTED`), the success screen on a **fresh page load** (refresh-resume contract), the deployment history table (all four drills recorded, newest first), and the acknowledge flow — which exposed a fourth bug: acknowledging the active-state job **duplicated its history row**; fixed to update in place (`15bce55`).

**C. Browser verification** — admin (superadmin/ops) view: service board, update check, changelog, deploy dialog, progress, success/failure screens, history, acknowledge; moderator view: read-only (no deploy/acknowledge controls rendered); unauthenticated: every endpoint refuses (`401 UNAUTHORIZED`). MFA gate verified end-to-end: an un-enrolled ops account is locked out of admin functions, guided through TOTP enrollment, and the privileged surface unlocks only after a confirmed enrollment + code sign-in.

**D. Lint / typecheck / production build** — `bun run lint` 0 errors after every change; `build:preview` clean; preview bounced and re-verified after each fix.

**E. Not performed** (explicitly): live-mode activation (real `current` flip with services booting from it), systemd/pm2 adapter execution, a real production deployment, and rollback in live mode. These require the VPS configuration in the companion guide and administrator approval. (The drills did exercise the real GitHub network fetch, real frozen install, real full production build including type checking, and the real health-verification probes.)

---

## 15. Test Results

**Selftest definitive run, 2026-12-08 01:29–01:34 UTC (this session, sandbox, safe mode, exit code 0):**

```
================ ADMIN UPDATE CENTER SELFTEST ================
PASS  S1 fail @ fetching (pre-build, live untouched) — failed (0s)
PASS  S2 fail @ preparing (first-use mirror clone path) — failed (1s)
PASS  S3 fail @ dependencies (live untouched) — failed (2s)
PASS  S4 fail @ building (live untouched) — failed (8s)
PASS  S5 fail @ restarting → automatic rollback (previous restored + verified) — failed_rolled_back (109s)
PASS  S6 rollback fails → rollback_failed (critical manual path) — rollback_failed (83s)
PASS  S7 clean safe-mode deployment (real build + simulated activation) — succeeded (79s)
===============================================================
7/7 scenarios passed
```

- Each of S5/S6/S7 performed a **real** frozen `bun install` + **real** production build (standalone bundle verified on disk) inside its isolated release directory; S5 additionally verified the rollback restored the seeded previous release and re-verified its health, S6 verified the honest `rollback_failed` critical path.
- Cross-scenario invariants held: every terminal status released the lock; no scenario deleted the seeded previous (last known-good) release; sanitized logs contained no credential patterns or home paths; `readJobLog` rejected malformed job ids (`../evil`, uppercase); safe mode never flipped the active-release pointer; the isolated roots were cleaned up afterwards.
- Isolation note (fixed this session): the suite's final guard originally failed as a false positive — the *default* deployment root had been created by a legitimate `/api/admin/updates/check` call from a restored browser session (mirror clone only, no job artifacts). The guard now snapshots the default root before the run and fails only if the drill **created** it or left any selftest job inside it. Both runs (pre-fix 01:22, post-fix 01:29) passed all seven scenarios.

**Live UI drill results (2026-12-08, default deployment root, real GitHub fetch, safe mode):**

```
job-mxe1bj1x  9c9b9f5  failed      @ building  (9s)   → Turbopack distDirRoot panic (unnormalized root path)
job-mxe1hvj9  5fc2047  failed      @ building  (9s)   → same panic (server-env leak: __NEXT_PRIVATE_STANDALONE_CONFIG)
job-mxe21i6z  c5e710e  failed      @ building  (50s)  → TypeScript check OOM-killed (3.9 GB box, stack resident)
job-mxe25v8g  c5e710e  SUCCEEDED   all 9 stages (77s) → verification: app ✓ chat ✓ scheduler ✓ dev offline ✓ SHA match ✓
```

Every failure left the live marketplace untouched and was reported honestly on the failure screen; the fourth drill completed the full approve → fetch → install → build → backup → activate (simulated) → restart (simulated) → verify → succeed path, and the success screen + history + acknowledge were verified in the browser on a fresh page load.

**Regression re-run after the drill-discovered fixes (2026-12-08 02:17–02:22 UTC, sanitized-env runner, exit code 0): 7/7 scenarios passed** — S1 0s / S2 0s / S3 2s / S4 7s / S5 `failed_rolled_back` 75s / S6 `rollback_failed` 79s / S7 `succeeded` 78s, isolation guard clean, isolated roots cleaned up. (An intermediate run 3 had S5's build OOM-killed at the TypeScript step — the documented 3.9 GB-box memory edge, not a code fault: S6/S7 built fully in the same run, and run 4 with the dev server stopped for headroom passed everything. That run also tripped the isolation guard's naive `selftest` substring match against a *real* drill's changelog commit messages — the guard now matches the `job-selftest-` id pattern, and warns when available memory is under ~2.6 GB.)

The acknowledge flow was re-verified on the fixed route after a preview rebuild: acknowledging the successful drill cleared the banner, kept all four history rows (no duplicate), and marked the job `acked` — history preserved, notification cleared.

**Reproduction:** `bun scripts/readiness/update-center-selftest.ts` (add `--keep` to inspect the isolated root; requires the local stack on :3000/:3003/:3005 for the S5–S7 read-only probes, and ~2.5–3 GB free memory at build peak). The live drill is reproducible from the admin UI (System → Update Center) with safe mode on.

**Browser verification results:** see §14-C — all passed (service board live-probed, moderator saw no deploy controls, unauthenticated requests rejected by the API, MFA gate enforced end-to-end).

---

## 16. Known Limitations

1. **Safe mode is the tested posture.** Activation, restarts and rollback restarts are simulated in safe mode; the live-mode code paths exist but have not been executed against real services. (Everything up to and including activation — real GitHub fetch, frozen install, full production build, backup, health verification — HAS run end-to-end through the real API; see §14-B/§15.)
2. **Build-memory ceiling on this sandbox (3.9 GB).** A full release build (Turbopack compile + TypeScript check) peaks near the box's limit with the whole stack resident; drill 3 was OOM-killed at the type-check step. On the VPS, size accordingly (≥4 GB free at build time) or schedule builds while the dev server is stopped.
3. **Sandbox preview does not boot from `current`.** :3000 serves from the checkout's `.next-preview`. On the VPS the service manager must run the app from `<DEPLOYMENT_ROOT>/current` for a release flip to take effect (setup guide §F). Without that wiring, a live-mode "success" would flip a pointer nothing serves from — which is exactly why safe mode is the default.
4. **Chat/scheduler run from the shared checkout in the sandbox.** Their restarts via the `preview-supervisor` adapter restart :3000's stack; systemd/pm2 adapters (VPS) restart all three from their units.
5. **No database snapshot/restore.** Rollback restores application code only; forward-compatible migrations are a hard prerequisite (§10).
6. **Single-server design.** The runner assumes the app, services and deployment root share one host (true for the target VPS). Multi-machine deployment is out of scope.
7. **`bun` runtime assumed on the VPS** for the runner and frozen installs (npm/pnpm/yarn supported for the install stage, but the orchestrator itself is a bun script).
8. **Scheduler heartbeat freshness (90 s)** assumes the 30 s cadence; a deliberately idled scheduler reports *degraded* until ticks resume.
9. **History is bounded at 50 entries**; the ActivityLog retains the full audit trail.

---

## 17. Outstanding Risks

| Risk | Severity | Mitigation |
|---|---|---|
| First **live** deployment is also the first live-mode test | High | Setup guide §I prescribes a staging drill (safe mode off against a disposable copy) before touching production; rollback failure path already drilled hermetically |
| Mis-configured restart adapter could fail to restart services post-activation | High | Verification loop catches it and triggers rollback; `rollback_failed` path surfaces manual recovery |
| Destructive DB migration deployed alongside code | High | Documented constraint; require expand/contract migrations; block deployment for destructive changes (manual maintenance procedure) |
| Force-push removing the reviewed commit between review and install | Medium | Runner re-verifies ancestry at fetch; aborts with `TARGET_NOT_ON_BRANCH` |
| Deploy key / token sprawl | Medium | Guide prescribes ONE read-only deploy key, never a PAT with write scope; credentials never logged |
| Deployment root filling disk (release retention × build size) | Low | Retention cleanup (default 5) + never deletes active/previous; monitor disk on VPS |
| Concurrent admin double-click race | Low | Rate limit (5/min) + atomic lock + active-state check — both request layers refuse |

---

## 18. Files Created or Modified

**Created**
- `scripts/system-update.sh` — detached runner entry (setsid wrapper)
- `scripts/update-deploy-runner.ts` — deployment orchestrator (9 stages, backup, activation, restart adapters, verification, automatic rollback, retention, crash guard)
- `scripts/readiness/update-center-selftest.ts` — 7-scenario hermetic failure-simulation suite
- `src/lib/update-center/config.ts` — env + paths + redaction (safe defaults; no env vars auto-added)
- `src/lib/update-center/state.ts` — atomic persistent state, history, single-flight lock, stage labels
- `src/lib/update-center/github.ts` — mirror fetch, running-commit resolution, comparison, changelog, target-SHA validation
- `src/lib/update-center/health.ts` — app-level service probes + verification snapshot
- `src/lib/update-center/deploy.ts` — job creation (202 path) + sanitized log reader
- `src/app/api/admin/updates/{check,install,status,history,logs,acknowledge}/route.ts` — six endpoints
- `src/app/api/admin/system/services/route.ts` — service-board probe endpoint
- `src/components/admin/update-center.tsx` — the Update Center view (876 lines)

**Modified**
- `src/components/admin/admin-shell.tsx` — nav entry + view registration (System group)
- `src/components/admin/ui-bits.tsx` — shared primitives used by the view
- `src/lib/admin-caps.ts` — `system.update` cap (superadmin/ops) + MFA-required list
- `src/lib/types/api-contract.ts` — +214 lines of Update Center types
- `scripts/start-preview.ts` — `BUILD_GIT_SHA` injection (running-commit truth)
- `.env.example` — documented configuration section (all optional, commented defaults)

**Fixed during the live drill series (2026-12-08)**
- `src/lib/update-center/config.ts` + `scripts/system-update.sh` — deployment-root path normalization (Turbopack panics on `..`-laden build cwd paths)
- `scripts/update-deploy-runner.ts` — sanitized deterministic env for dependency-install/build children (the standalone server's runtime env — incl. `__NEXT_PRIVATE_STANDALONE_CONFIG` — must never leak into a release build); dropped key names logged, release `node_modules/.bin` first on PATH
- `src/app/api/admin/updates/acknowledge/route.ts` — acknowledging the active-state job updates its history row in place (was duplicating it)
- `src/app/api/admin/updates/install/route.ts` — audit row records the real safe-mode posture
- `scripts/readiness/update-center-selftest.ts` — isolation guard snapshots the default root pre-run (existence alone is not leakage — the check endpoint legitimately mirror-clones on first admin use)

---

## 19. Deployment Prerequisites (VPS — details in the companion guide)

1. Git + bun runtime on the VPS; project cloned or mirrored.
2. A **read-only GitHub deploy key** (or narrowly scoped read-only token) + `GITHUB_REMOTE_URL`; SSH host-key verification for github.com.
3. `DEPLOYMENT_ROOT` on a persistent volume outside any snapshot/cleanup path, writable by the deployment service account.
4. Service manager units (systemd or pm2) for app/chat/scheduler that run **from `current`**, and a sudoers entry limited to restarting exactly those units.
5. `UPDATE_CENTER_SAFE_MODE=0` + `UPDATE_RESTART_ADAPTER=systemd|pm2` (+ unit/process lists) — only after a staging drill.
6. Shared `.env` seeded under `shared/environment/` (first deployment seeds it automatically from the project `.env`).
7. An administrator holding `system.update` with confirmed MFA.

---

## 20. Final Production-Readiness Assessment

| Aspect | Assessment |
|---|---|
| Code implementation | **Complete** for the specified feature set |
| Failure simulation (safe mode, hermetic) | **Passed** — 7/7 scenarios (fetch/prepare/deps/build failure isolation, rollback success, rollback failure, clean drill) |
| Browser verification (RBAC, UI flows) | **Passed** (superadmin / moderator / unauthenticated) |
| Live GitHub integration | **Configured but not exercised over the network** — the check endpoint's code path is identical to the selftest's fetch path against a GitHub-layout remote; live credentials need VPS setup |
| Live activation / restarts / rollback | **Not executed** — requires VPS wiring (§19) and administrator approval |
| Verdict | **Ready for staging tests and VPS configuration.** Controlled production deployment only after: staging drill with safe mode off, live health-verification pass, and a live rollback drill — each witnessed before the first real update. |

Reliability and recovery were prioritised over convenience throughout: a failed build never touches the running application; a failed verification restores the previous release and re-verifies it; a failed rollback is reported as the critical event it is — never as success.

---

## 21. GitHub Connection Manager (addendum — 2026-12-15)

### What was implemented
A **GitHub Connection** tab inside the existing System Update Center (navigation: System Updates | GitHub Connection — no separate admin menu item; the existing System Updates body is untouched). The tab manages the Update Center's OWN deployment-pipeline connection — repository, production branch, PAT — with the owner-mandated safeguards: **test before activation**, **typed admin confirmation for repository switches**, **the previous connection stays in force until the replacement is verified and activated**, and **every configuration change is recorded**.

### UI design and navigation
- **Connection Overview card** — status (Connected / Error / Not tested), repository `owner / name`, branch, authentication method, masked token (constant `••••••••••••••••`), last successful test (timestamp + commit SHA), last configuration update, configuration source badge (Database vs. Server environment), deployment-in-progress notice.
- **Connection Configuration card** — owner / repository name / branch inputs + password-type PAT field (never pre-filled; empty = keep current; reveal toggle for the newly typed value only), **Test Connection** and **Save & Activate Connection** as separate actions, staged test results panel (per-step status, HTTP code, duration), pending-change hint.
- **Connection Logs** right drawer (filters by type/status, refresh, copy, read-only) and **Configuration changes** history table.

### Configuration storage architecture
Three durable DB models (same durability reasoning as `UpdateDeployment` — they live in the remote database): `GithubConnection` (the singleton active row; its absence = the env/origin connection still in force), `GithubConnectionTest` (one row per test — the durable proof Save & Activate requires: repo + branch + SHA-256 token hash must match a successful test ≤60 min old), `GithubConnectionLog` (append-only activity, 90-day retention, opportunistic pruning).

### Credential encryption
PAT sealed with **AES-256-GCM** under a **dedicated key** `GITHUB_CONNECTION_ENC_KEY` (VPS one-time env; **fail-closed 503 in production without it**; deterministic dev fallback mirrors `lib/secretbox.ts`). The key is outside the database and outside git. Only the SHA-256 hash of the token travels (for test↔save matching); no API response, log row, or error message ever contains token material.

### Test Connection functionality
Server-side staged probes against the **fixed** `https://api.github.com`: (1) API connectivity, (2) PAT authentication (`/rate_limit` — scope-independent), (3) repository access (`/repos/{o}/{r}`), (4) production branch + tip SHA (`/repos/{o}/{r}/branches/{b}`), (5) commit read (`/commits/{sha}`). Classified results: SUCCESS / AUTH_FAILED / REPO_NOT_FOUND / ACCESS_DENIED / BRANCH_NOT_FOUND / API_UNAVAILABLE / RATE_LIMITED / CONFIG_INVALID. A failed test **never mutates** the active configuration.

### Connection logging
Every test writes per-stage + summary log rows with refIds (`gctest-…` / `ghconf-…`); activations and failed saves write config rows with before/after detail (masked). ActivityLog entries are written by the route layer for tests and activations.

### Permission controls
New capability `system.github` (superadmin/ops — same tier as `system.update`, added to the MFA-required list). Moderator: view-only on the overview + logs (403 on test/save/history endpoints — enforced server-side, mirrored in the UI).

### Update Checker / Deployment Runner integration
`checkForUpdates()` and the install route sync the DB connection into the config override at every operation boundary (`syncActiveConnectionIntoConfig`) — checker and runner resolve the SAME repository/branch/credential. Each deployment job freezes its connection snapshot into the job state + history entry and injects it into the runner's env (`GITHUB_REPO_OWNER/NAME/BRANCH/TOKEN/REMOTE_URL`) so an activation mid-flight can never retarget a running deployment. Config changes are refused while a deployment is active (409). Repository switches retire the mirror clone (renamed aside) so the next check re-clones fresh. **Nothing ever auto-deploys after a connection change.**

### Tests performed (safe matrix, dev sandbox)
1. Existing-repo test (env/origin credential, no PAT typed) → SUCCESS with latest commit SHA ✓
2. Repository switch blocked without typed confirmation → 409 CONFIRMATION_REQUIRED ✓
3. Save without test → 409 TEST_REQUIRED ✓
4. Invalid PAT → AUTH_FAILED, active config unchanged ✓
5. Nonexistent repo → REPO_NOT_FOUND ✓
6. Invalid branch → BRANCH_NOT_FOUND ✓
7. Moderator test/save attempts → 403 FORBIDDEN ✓
8. Save with matching test → activation persisted (encrypted) + logs + ActivityLog ✓
9. Persistence across restart (DB row survives; routes re-sync from DB) ✓
10. Check route uses the activated DB connection ✓
11. Configuration change during active deployment → 409 DEPLOYMENT_ACTIVE (simulated running state, cleaned up) ✓
12. Secret redaction: token/Authorization material absent from logs and API responses ✓
(UI-level: tab renders, test flow, logs drawer, history, typed-confirmation dialog verified with agent-browser.)

### Outstanding limitations
- Activation accepts `github.com` repositories only (identifier allow-lists); the remote URL is always the token-embedded HTTPS form.
- `GITHUB_CONNECTION_ENC_KEY` rotation requires re-saving the PAT (documented).
- Rate-limit/API-unavailable branches are classified but not force-tested (no production impact desired).
- Mirror retirement on repo switch is best-effort; fetch converges via set-url + prune regardless.
