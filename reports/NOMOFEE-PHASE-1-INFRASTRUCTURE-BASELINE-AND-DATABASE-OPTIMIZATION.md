# NOMOFEE — Phase 1 Report: Infrastructure Audit, Baseline Profiling & Database/Query/Pool Optimisation

Date: 2026-12-15 · Programme: performance optimisation suite (Part 1 of 3) · All values below are **measured** on this date unless explicitly marked otherwise.

---

## A. Verified Architecture

### A.1 Production vs non-production — the honest boundary

**No separate production infrastructure exists today.** What exists and was verified:

1. **AI IDE sandbox** (this machine): 2 vCPU / 4 GB RAM container, Debian 13, running the whole stack.
2. **Sandbox "production preview"** — a production-mode standalone Next.js build (`.next-preview/standalone`) served on `127.0.0.1:3000` by a supervised `next-server` (restart via `scripts/preview-supervisor.sh`, 10 s probes). This is the *most production-representative* target in the environment and is the benchmark target of this report. It is **not** a real production VPS: no external domain traffic, no Cloudflare zone in front of it (platform edge terminates TLS upstream of the sandbox).
3. **Dev server** — `next dev` (Turbopack) on `127.0.0.1:3002`.
4. **Shared database** — a single Supabase PostgreSQL 17.11 project (ap-southeast-1) used by preview AND dev (both processes connect to the same database). Any "capacity" measured here is **sandbox capacity**, never production capacity.
5. A historical deployment system (Update Center) exists and works — but deploys land on this same sandbox machine. A real VPS production topology remains a documented target (`performance/production-topology.md`), not a deployed reality.

### A.2 Process and port inventory (verified with `ss -tlnp` + `ps`)

| Port | Process | Role |
|---|---|---|
| :81 | platform Caddy (root, PID 2) | Edge gateway; `XTransformPort` restricted to :3000 (web) and :3003 (chat) — repo Caddyfile F-06 |
| :3000 | `next-server` (standalone, NODE_ENV=production) | Production preview web app — benchmark target |
| :3002 | `next-server` (Turbopack dev) | Development server |
| :3003 | `bun --hot` (chat-service) | Chat Hub / Socket.IO (public via gateway) |
| :3103 | same process | Internal chat relay (server-to-server broadcast, secret-gated) |
| :3005 | `bun --hot` (expiry-scheduler) | Scheduler — **does not touch the DB directly**; POSTs the app's `/api/cron/*` routes on `:3000` |
| :5432 | (remote) Supavisor **session pooler** | Sole DB path for both app processes |

Platform-only processes (not ours): tini, zcode-driver, python driver.

**Key isolation fact (verified):** mini-services hold **zero** DB connections — chat-service authenticates sockets via the app's HTTP API (`POST /api/chat/hub-auth`), and the scheduler drives DB work through the app's cron routes. All DB load originates from the two Next.js processes.

### A.3 Database connection architecture (verified)

- DSN: `…pooler.supabase.com:5432/postgres?sslmode=require&connection_limit=6&connect_timeout=10` — **Supavisor session pooling**, 6-connection Prisma pool per process (env: `SUPABASE_DATABASE_URL`).
- Live sockets measured: **6 (preview) + 6 (dev) = 12 established** — matches config exactly; no leakage.
- `src/lib/db.ts` — single shared client per process (`globalThis` in dev); scripts/one-offs historically created their own clients (see connection churn, §C).

**Total potential connections = 2 processes × 6 = 12 app connections** (stable, verified live) + ad-hoc script/maintenance clients (bounded by usage; the churn evidence below shows why discipline matters) ≤ Supavisor session ceiling; server `max_connections=60` with 3 superuser-reserved. Headroom is adequate for the current topology; scale-out arithmetic for replicas is a Part 2 concern.

### A.4 External dependencies
Curlec (PSP, order/payment paths), EasyParcel (shipping), Resend email (sandbox dummy key — delivery fails by design), R2 object storage, GitHub (deployment pipeline). No Redis, no CDN integration present in this environment (Cloudflare evaluation belongs to Part 2).

### A.5 Shared-resource contention (verified)
All processes share 2 vCPU / 4 GB / one disk. Preview + dev both render Next apps and both talk to the same DB through the same pooler (observed interference: benchmark p95 spikes when the dev server/scheduler is active — e.g. one cart-stock run p95 1125 ms vs steady-state 48–95 ms). The benchmark conditions note this.

### A.6 Traffic flow (actual)

```
Browser → platform edge (TLS, :81) → Caddy → preview app :3000 ─┬─ Prisma → Supavisor :5432 → Supabase PG 17.11
                                                                   ├─ HTTP → chat hub :3003 (via XTransformPort)
Scheduler :3005 ──POST /api/cron/*──> preview app :3000 ──────────┘
Dev server :3002 → same DB (parallel consumer)
```

---

## B. Infrastructure Inventory

| Item | Measured value |
|---|---|
| CPU | 2 × Intel Xeon (container vCPU; model string truncated by hypervisor) |
| RAM | 4,041 MB total; 1,502 used at rest; no swap |
| Disk | 9.9 GB rootfs, 55% used; **IOPS: NOT MEASURED** (no tooling/permission in container) |
| Network | RTT sandbox→Supavisor pooler: **43.9 ms p50** (measured via SELECT-1 loop) — *the defining latency constraint of this environment*; bandwidth cap NOT MEASURED |
| OS | Debian 13 (trixie), kernel 5.10.134 |
| Node / Bun | v24.23.0 / v1.3.14 |
| Next.js | 16.4.6 (App Router) |
| PostgreSQL | 17.11 aarch64 (Supabase, ap-southeast-1); DB size 56 MB |
| PG settings | max_connections **60** (3 superuser-reserved); shared_buffers 224 MB; work_mem ~2.1 MB; effective_cache_size 384 MB; random_page_cost 1.1; statement_timeout 120 s; **idle_in_transaction_session_timeout 0** (unbounded — production recommendation recorded); maintenance_work_mem 32 MB |
| Pool | Supavisor session mode, 6 conn/process × 2 processes |
| Autovacuum | Stock config; active on all hot tables (recent last_autovacuum dates verified) |
| Cache hit ratio | **100%** (pg_stat_database, current window) |
| Temp files | 141,380 files / 551 GB cumulative since stats reset (2026-10-02) — historical drill-era spills, not current-state |
| txid age | max 432,269 (healthy; wraparound far away) |
| Cloudflare | **Not present in this environment** — nothing to inspect; Part 2 scope |

---

## C. Baseline Performance

**Conditions:** preview server `:3000` (production-mode build, pool warm), same-host generator `scripts/p1-bench.ts`, warmup 1 req then N=40 requests per route at concurrency C=4, 2026-12-15 08:5x–09:2x UTC. Same-host generation is a documented limitation (safety rule 14 applies to *large* tests — this is a small-scale baseline calibration; Part 3 moves to k6 on separate generators). Raw JSON: `performance/p1/*.json`.

| Route | p50 | p95 | p99 | rps | notes |
|---|---|---|---|---|---|
| `GET /` (home SSR) | 13.99 ms | 27.4 ms | 28.1 ms | 270 | unstable_cache warm |
| `GET /api/market/home` | 19.59 ms | 68.6 ms | 68.6 ms | 146 | 45 s public cache warm |
| `GET /api/market/products` | 17.11 ms | 67.7 ms | 67.7 ms | 187 | listing, warm |
| `GET /api/sf/{store}/products/{slug}` (PDP) | 14.40 ms | 27.3 ms | 29.4 ms | 241 | |
| `GET /api/cart/stock` | **174.94 ms** | **1250.6 ms** | 1256.9 ms | 10.5 | **4 sequential RTTs** (root cause fixed, see E) |
| `GET /api/health/ready` | 43.97 ms | 87.0 ms | 87.3 ms | 78 | exactly 1 RTT — the floor |
| `GET /api/health/live` | 8.49 ms | 12.1 ms | 12.7 ms | 465 | no DB |

**The RTT law of this sandbox: every DB statement costs ~44 ms network** (SELECT-1 p50 43.9 ms) while server-side execution is sub-millisecond for all hot queries. Route latency = statement count × 44 ms + render. This reframes all app-level costs — and is a *sandbox artifact*: a production deployment placing the app near its database (~1–3 ms) changes absolute numbers entirely (relative structure — statement counts, lock queues — carries over).

### C.2 Database baseline (pg_stat_statements, window 2026-10-19 → 2026-12-15)

Top offenders (calls, mean, min/max/stddev where decisive):

| Statement family | calls | mean | min/max (ms) | verdict |
|---|---|---|---|---|
| `UPDATE ProductVariant SET stock = stock - $1 WHERE …` (checkout CAS decrement) | 3,730 | **447.9** | 0 / **12,296** / σ910 | **lock-queue waits** under concurrent checkout drills; plan is trivial (min 0 ms) — contention, not I/O |
| `UPDATE Wallet SET pendingMinor…` (webhook financial posting) | 6,073 | **186.7** | 0 / **19,011** / σ1348 | same — wallet-row serialisation (5 rows) during drills |
| `UPDATE Order SET status…` (cancel/expiry paths) | 81+141 | 5,414 / 1,926 | max **67,552** | long lock waits behind drill transactions |
| `DISCARD ALL` | 27,776 | 24.8 | — | connection churn through the pooler (historical scripts each spinning fresh pools) |
| `SELECT name FROM pg_timezone_names` | 416 | 138.5 | — | per-new-connection catalog warm-up: **57.7 s cumulative DB time** for 416 connections |
| `INSERT Setting … ON CONFLICT` (cron heartbeat writes) | 227,428 | 0.4 | — | durable-tick pattern (by design); 91 s cumulative; negligible rate |
| Tokenized-search COUNT family | 1,330 | 29.3 | — | search count with OR-across-columns; scale trigger (Part 2) |
| AnalyticsEvent tick family | ~38k each | 0.26–0.99 | — | retention-tick scans (fixed structurally, see E) |

Connection state at rest: 13 idle + 1 active (this probe); **zero lock waits, zero long transactions, zero idle-in-transaction** sessions; cache hit 100%.

### C.3 Worker / scheduler / Socket.IO baseline
- Scheduler (:3005) polls 13 cron routes on :3000 (verified in route registry; each tick = a handful of statements per route, e.g. analytics-tick 5 → now 4).
- Chat hub: no DB connections; relays via app HTTP (verified); idle during baseline (metrics show no beacon/chat load during bench windows).
- Queue depth / job metrics: **NOT MEASURED** — no queue instrumentation exists beyond cron `cron.*.last` Setting heartbeats; deeper worker metrics are Part 2/3 observability scope.

---

## D. Database Health

- **Autovacuum**: keeping up on hot tables (live-schema tables show recent last_autovacuum/autoanalyze; older dates observed belong to `nomofee_staging` schema copies and dormant tables). Dead tuples: moderate percentages on small tables (9–27%) but absolute counts tiny (≤162) — no action required at this write volume.
- **Bloat**: immaterial at 56 MB DB size; no VACUUM FULL indicated (and prohibited without approval).
- **Indexes vs workload**: verified missing-FK-index patterns fixed (see E); AnalyticsEvent carries 5 indexes on the insert-heaviest table (a write-cost consideration — no more added in Part 1); `Seller` 838k seq scans are the planner correctly choosing seq scan for a 5-row table (not a defect).
- **Locks/waits at rest**: none (verified `pg_locks WHERE NOT granted` = 0). The lock-wait pathology only appears under concurrent checkout drills (by design — row-lock correctness).
- **work_mem** 2.1 MB: appropriate at current scale; historical temp-file spill volume (551 GB cumulative) indicates drills exceeded it repeatedly — do not raise blindly (managed platform anyway).
- **Long transactions / idle-in-transaction**: none at rest; `idle_in_transaction_session_timeout=0` is an unbounded exposure recorded as a production recommendation.

---

## E. Verified Optimisations

Three changes, each individually gated and measured. Full detail in `reports/NOMOFEE-OPTIMIZATION-CHANGE-REGISTER.md` (P1-CHG-01/02/03).

| ID | Change | Before → After (measured) | Integrity |
|---|---|---|---|
| P1-CHG-01 | `/api/cart/stock`: 4 sequential RTTs → 1 statement (LEFT JOIN chain, parameterised) | **p50 174.9 → 44.7 ms (−74%), p95 1250.6 → 94.8 ms, rps 10.45 → 80.0**; stable across 3 re-runs | 51/51 variants semantic-equivalence (0 mismatches); ledger invariants healthy, 0 drift |
| P1-CHG-02 | Indexes `ProductImage(productId)` + `OrderStatusHistory(orderId, createdAt)` via migration | OrderStatusHistory EXPLAIN: Seq Scan → **Index Scan**; ProductImage: planner correctly still seq-scans 31 rows today (index adopted as table grows); eliminates the 62,556 / 4,622 full-scan patterns structurally | write smoke pass; migration non-destructive; ledger healthy |
| P1-CHG-03 | `analytics-tick` oldest-first guard (skip idle purge scan) | Idle-tick statements 5 → 4; idle wall 126→123 ms (scan cost ~1 ms at 1,032 rows today — the win is the eliminated *growing* scan); stale branch proven: 400-day-old synthetic event purged exactly | both branches behaviour-tested; retention (365 d) honoured |

Also provisioned: `METRICS_TOKEN` (endpoint was fail-closed 503 its whole life — now armed for Parts 2/3), migration-history bookkeeping repair (11 records marked applied without executing — effects verified present), and the reusable benchmark harness `scripts/p1-bench.ts`.

---

## F. Remaining Bottlenecks (ranked)

1. **Checkout/webhook transaction throughput ceiling (row-lock serialisation + statement-count × RTT floor).** Evidence: stock-CAS UPDATE mean 448 ms (max 12.3 s), wallet UPDATE mean 187 ms (max 19 s), order status max 67.5 s under drills. Root cause: deliberate correctness design (conditional CAS decrements, row locks, few wallet rows) *plus* sandbox RTT inflating transaction duration (~30 sequential statements × 44 ms ≈ 1.3 s per checkout tx). Not addressable by indexes; Part 2 admission control + Part 3 measured checkout throughput will quantify the honest ceiling. **Do not** weaken locks to speed this up (safety rule 7).
2. **Connection churn discipline.** 27,776 DISCARD ALL + 416 connection setups × 138 ms catalog warm-up (57.7 s DB time) from historical ad-hoc script pools. Pattern fix: persistent shared pools for load generators (Part 3 requirement, recorded).
3. **Search COUNT family (29.3 ms mean)** — tokenized OR-filter count; scale trigger at catalog growth; Part 2 search strategy.
4. **AnalyticsEvent scale items** — remaining per-tick `count()` + `oldest` reporting scans; insert-path index load (5 indexes). Triggers documented; deferred.
5. **`nomofee_staging` duplicate schema** in the shared DB (historical test residue) — drop candidate, needs owner approval (destructive; out of Part 1 scope).
6. **`idle_in_transaction_session_timeout=0`** — production config recommendation only.
7. **Supavisor internals (SHOW POOLS/SERVERS)** — tenant-level not exposed: **NOT MEASURED** (limitation recorded; session-pool utilization inferred indirectly from app-side evidence only).

---

*Report generated as Part 1 of 3. Change Register: `reports/NOMOFEE-OPTIMIZATION-CHANGE-REGISTER.md`. Handoff block delivered with the completion message per §11.*
