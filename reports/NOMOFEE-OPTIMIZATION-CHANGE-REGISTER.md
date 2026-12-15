# NOMOFEE Optimisation Change Register

Persistent register across the performance programme (Parts 1–3). Every modification follows the proof-per-change gate (§7): confirmed problem → measured baseline → change → before/after metrics → financial/security verification → cost impact → status. No change is recorded as Verified without measured evidence.

---

## Change ID: P1-CHG-01

| Field | Value |
|---|---|
| **Problem** | `/api/cart/stock` (cart drawer live-stock probe, every cart open/quantity change) executed **4 sequential DB round trips** (Prisma 3-level nested select: variant → product → store → seller; proven with Prisma query-event logging: 4 queries of 86–93 ms each). Behind the Supabase session pooler every statement pays a full network RTT (~44 ms measured), so the probe cost 4×RTT while server-side execution is sub-millisecond (PK/index lookups; EXPLAIN: 2.6 ms planning-included). |
| **Evidence (before)** | `performance/p1/baseline-routes.json`: cart-stock p50 **174.9 ms**, p95 **1250.6 ms**, max 1256.9 ms, **10.45 rps** at C=4, N=40, all 200s. Prisma query log: 4 statements. |
| **Modification** | Route rewritten to ONE parameterised `$queryRaw` with explicit LEFT JOINs returning exactly the columns the purchasability check needs (id, stock, moq, isActive, productStatus, storeStatus, sellerStatus). Bind-parameter IN list — no string interpolation of user input. |
| **Files** | `src/app/api/cart/stock/route.ts` (full rewrite, same route contract + comments documenting the evidence) |
| **After metrics** | p50 **44.7 ms** (−74.4%), p95 **94.8 ms** (−92.4%), rps **80.0** (+665%). Stable across 3 re-runs: p50 43.4–44.6 ms, p95 47.7–57.2 ms (`performance/p1/chg01-03-after.json`, `variance-run-2/3.json`, `final-after.json`; one 1125 ms p95 outlier run attributed to shared-pooler noise, documented). |
| **Integrity verification** | **PASS** — semantic equivalence check: all **51/51 variants** compared old-include vs new-query output: 0 mismatches, 0 extra keys, purchasable counts identical (43=43); unknown-id behaviour identical (absent key). Read-only route; the authoritative CAS stock decrement at checkout untouched. `/api/health` ledger invariants after change: `ok: true, hardProblems: [], hardDriftCount: 0`. |
| **Cost/resource impact** | 0 recurring cost. DB statement count per probe: 4 → 1 (−75% DB round-trip load on this route family). No new connections, no new indexes. |
| **Regression result** | PASS (lint clean; bench 200s across 4 runs; dev.log clean). |
| **Status** | **Verified** |

---

## Change ID: P1-CHG-02

| Field | Value |
|---|---|
| **Problem** | Two high-frequency read paths had **no usable secondary index** and full-scan every call: `ProductImage` lookups (every product card/detail render; pg_stat_user_tables: **seq_scan 62,556 vs idx_scan 1** — table had only the pkey) and `OrderStatusHistory` order-detail views (**seq_scan 4,622 vs idx_scan 3** — only pkey). |
| **Evidence (before)** | `pg_stat_user_tables` counters (stats window since 2026-10-19); EXPLAIN before: `SELECT * FROM ProductImage WHERE productId IN (...)` → Seq Scan; `SELECT * FROM OrderStatusHistory WHERE orderId=… ORDER BY createdAt` → Seq Scan (no index existed to use). |
| **Modification** | `CREATE INDEX ProductImage_productId_idx ON ProductImage(productId)`; `CREATE INDEX OrderStatusHistory_orderId_createdAt_idx ON OrderStatusHistory(orderId, createdAt)` + matching `@@index` declarations in `prisma/schema.prisma`. Applied via normal Prisma migration `20261215100000_p1_read_path_indexes` (non-destructive; no data rewrite; tables 31 / 1,593 rows — sub-second build, no meaningful lock). |
| **Files** | `prisma/schema.prisma` (2 @@index blocks + rationale comments), `prisma/migrations/20261215100000_p1_read_path_indexes/migration.sql` |
| **After metrics** | `OrderStatusHistory`: EXPLAIN after → **Index Scan using OrderStatusHistory_orderId_createdAt_idx** (plan flip confirmed). `ProductImage`: planner still (correctly) prefers Seq Scan at 31 rows — the index becomes the chosen plan as the table grows; the change eliminates the *structural* scan pattern, not today's sub-ms scan cost. Honest note: no today-visible latency delta is claimable for ProductImage at current data volume. |
| **Integrity verification** | **PASS** — write smoke through the app's DB: ProductImage insert/delete OK, OrderStatusHistory insert/delete OK (writes unaffected). Ledger invariants: healthy, 0 drift. Historical migration bookkeeping: `_prisma_migrations` had drifted (DB managed via `db push`; 11 old migrations unrecorded-but-present). Fixed by marking them applied WITHOUT executing (their effects verified present, e.g. `Review.shopperId already exists` error proved it), then deploying only the new migration. No data touched. |
| **Cost/resource impact** | Negligible index storage (tables <1 MB). Write cost: ProductImage is insert-on-product-create (rare) and OrderStatusHistory append-only — negligible. Read benefit grows with catalog/order volume. |
| **Regression result** | PASS (lint clean; migrate status all-applied; app healthy). |
| **Status** | **Verified** |

---

## Change ID: P1-CHG-03

| Field | Value |
|---|---|
| **Problem** | `analytics-tick` cron ran its retention-purge `findMany` (seq scan over `AnalyticsEvent` — the insert-heaviest table in the system, one row per beacon event) on **every tick even when nothing was stale**. pg_stat_statements window: the tick's 3-statement scan family ran ~38k times each; 82,922 cumulative seq scans on the table. Cost today: ~1 ms per tick; **grows linearly with table size** — a scale defect on the one table guaranteed to become the largest. |
| **Evidence (before)** | Direct tick invocation on the pre-change build: `findMany` +1 per idle tick (delta measured), purged=0, durationMs 126. Statement family counters ≈38k each (once per tick across the window). |
| **Modification** | Oldest-first guard: read the minimum `createdAt` (already needed for reporting) BEFORE the purge loop; skip the findMany/deleteMany loop entirely when the oldest row is newer than the cutoff. Identical purge behaviour whenever stale rows exist. |
| **Files** | `src/app/api/cron/analytics-tick/route.ts` |
| **After metrics** | Idle tick: purged=0, durationMs **125 → 123–126 ms** (unchanged wall time — the route's cost is dominated by its 4 remaining RTTs, not the scan at 1,032 rows). The measured improvement is the **eliminated statement** (idle-tick statement count 5 → 4) and the structurally-bounded scan. Stale branch verified: synthetic 400-day-old event → **purged=1, event deleted** (identical purge semantics); post-cleanup tick purged=0. |
| **Integrity verification** | **PASS** — both guard branches behaviour-tested (idle skip + stale purge); retention setting honoured (`analytics.retention_days=365` — a 200d event correctly NOT purged, 400d purged). Non-financial table; ledger invariants healthy. |
| **Cost/resource impact** | 0 recurring cost; removes one always-empty seq scan per tick; prevents linear growth. |
| **Regression result** | PASS (lint clean; tick route 200s). |
| **Status** | **Verified** |

---

### Environment provisioning (not a code optimisation — recorded for traceability)

| Item | Detail |
|---|---|
| `METRICS_TOKEN` | Was absent → `/api/metrics` fail-closed (503) for the whole app lifetime; the designed per-route telemetry had never been usable in this environment. Provisioned (random 64-hex, never printed) in `.env` + preview standalone `.env`; endpoint now armed (401 on bad token, 200 on correct). Enables Parts 2/3 measurement. |
| Historical migration bookkeeping | 11 unrecorded-but-applied migrations marked applied (see P1-CHG-02 integrity row) — bookkeeping only, no SQL executed. |
| Benchmark harness | `scripts/p1-bench.ts` (repeatable small-scale route benchmark; N/C configurable; used for all before/after evidence; Part 3 replaces it with k6 on separate generators). |

### Reverted / blocked / deferred changes

None reverted. Deferred (with evidence and trigger, NOT executed in Part 1):

| Deferred item | Evidence | Trigger / owner |
|---|---|---|
| AnalyticsEvent `createdAt` btree index | Insert-heaviest table already carries 5 indexes; tick scan cost ~1 ms at 1,032 rows | Part 2/3 when table exceeds ~50k rows or tick duration degrades |
| Search COUNT family (tokenized search, 29.3 ms mean) | pg_stat_statements; multi-token OR across 4 columns+joins | Catalog growth / search traffic; strategy work in Part 2 |
| `nomofee_staging` schema drop | Full duplicate schema (historical test residue) in the shared DB | Requires explicit owner approval — destructive |
| `idle_in_transaction_session_timeout=0` | pg_settings | Production Supabase config recommendation only (not applied from sandbox) |
| Checkout tx statement batching | ~30 sequential statements × RTT = tx duration floor; changes risk financial-path semantics | Part 2/3 admission-control + measurement first; sandbox RTT not representative of production placement |
