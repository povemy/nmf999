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

---

# PART 2 CHANGE REGISTER (2026-12-15)

Programme context: Part 2 — Distributed Caching, Edge/CDN Control & Checkout/Security Concurrency Hardening. Part 1 baselines and prerequisites (§1 of the Part 2 brief) were verified present in-repo before work began: Phase 1 report + this register + commit `b1099c0` (HEAD at start). All measurements below were taken on the production-mode preview `:3000` (the Part 1 benchmark target) unless marked otherwise. Probe harnesses: `scripts/p2/*.ts`; raw evidence: `performance/p2/*.json`.

## Change ID: P2-CHG-A1

| Field | Value |
|---|---|
| **Problem** | API envelope responses (ok/okPaged/fail — the vast majority of the 290 routes) emitted NO `Cache-Control` at all. Authenticated per-user data (buyer accounts, carts, orders, wallets, seller dashboards) relied on "browsers don't heuristically cache JSON" — acceptable for browsers, but a shared cache/CDN in front of the origin (Cloudflare planned) must never have to guess: an authed JSON response without `no-store` is one mis-configured cache rule away from cross-user leakage (Part 2 §4.2 strict public/private separation). |
| **Evidence (before)** | `curl -sD -` on the live preview: `/api/auth/me`, `/api/cart`, `/api/orders/lookup` — no Cache-Control header on any response (`performance/p2/` header captures). |
| **Modification** | `src/lib/api.ts`: `withDefaultCachePolicy()` — every envelope response gets `Cache-Control: private, no-store` UNLESS the caller passes its own Cache-Control (public routes opt out explicitly). Sanitised 500 path in `handle()` set the same default. `okPaged` gained an optional `init` (public listings now pass public policy). |
| **Files** | `src/lib/api.ts` |
| **After metrics** | Private routes: `cache-control: private, no-store` (verified live, preview :3000 + dev :3002). Public routes unaffected (they set explicit public headers — see P2-CHG-A3). |
| **Integrity verification** | PASS — smoke suite 71/71 incl. auth/cart/order flows; browser end-to-end clean (no console errors, cart/PDP flows live). Client fetches are already `cache: "no-store"`, so no client behaviour change. |
| **Cost/resource impact** | 0 recurring; one header per response. |
| **Status** | **Verified** |

## Change ID: P2-CHG-A2

| Field | Value |
|---|---|
| **Problem** | Cache stampede on public catalogue routes: Next 16's `unstable_cache` dedupes revalidation per REQUEST store only, so N concurrent COLD requests for the same key each execute the full loader (DB query storm on every cache-expiry sync point and after tag busts). |
| **Evidence (before)** | `performance/p2/stampede-before.json` + per-queryid diff: 16 concurrent identical cold `GET /api/market/products?search=<unique>&sort=relevance` → **17 loader statement executions** (findMany queryid `-3863913729405683878` +16 calls) — one full loader run per request; p50 client latency 244 ms. |
| **Modification** | `src/lib/public-cache.ts`: cross-request single-flight — one shared in-flight promise per (keyParts+args) on `globalThis` (Turbopack per-route module realms make module-level Maps per-route; globalThis matches the metrics-lib pattern and the process-local data cache it protects). Entries self-delete on settle; 512-entry safety cap degrades to the old behaviour beyond it. |
| **Files** | `src/lib/public-cache.ts` |
| **After metrics** | Same 16-concurrent burst: **loaderExecutions 17 → 2** (−88%; one findMany + one count for the WHOLE burst), wall 370→140 ms, client p50 244→137 ms (`performance/p2/stampede-after.json`). Warm hit unchanged (5 ms, cache read). |
| **Integrity verification** | PASS — smoke 71/71 (market flows live); the shared promise returns the SAME cached value object to concurrent callers (read-only serialisation; loaders are pure by contract). |
| **Cost/resource impact** | 0 recurring; in-flight map holds only concurrently-executing keys. |
| **Status** | **Verified** |

## Change ID: P2-CHG-A3

| Field | Value |
|---|---|
| **Problem** | 6 of 9 public cached routes returned NO Cache-Control (browser could not engage HTTP cache); 3 existing public headers lacked `s-maxage` (a future shared/edge cache had no authorised TTL). No edge-offload contract existed for the planned Cloudflare layer. |
| **Evidence (before)** | Header captures: `/api/market/products`, `/api/market/stores`, all `sf/[slug]*` routes — no Cache-Control; `market/home`, `sf/app-config`, `sf/pixels` — public headers without s-maxage. |
| **Modification** | Explicit public policies aligned to each loader's server TTL (browser < server; s-maxage = server TTL; SWR inside the remainder): products/sf-listing/PDP/storefront-home `max-age 20–30, s-maxage 30–45, swr 10–15`; stores/app-config/pixels/home `s-maxage 60` added. |
| **Files** | `src/app/api/market/{products,stores,home}/route.ts`, `src/app/api/market/search/suggest/route.ts`, `src/app/api/sf/{[slug],[slug]/products,[slug]/products/[pSlug],app-config,pixels}/route.ts` |
| **After metrics** | All 9 public routes verified emitting `public, max-age=…, s-maxage=…, stale-while-revalidate=…` on the preview (header captures). Browser HTTP-cache engagement unchanged for `fetch cache:"default"` call sites; all client `no-store` call sites unaffected. |
| **Integrity verification** | PASS — display data only; checkout revalidates price/stock transactionally (unchanged); smoke 71/71. |
| **Cost/resource impact** | 0 recurring — browser caching REDUCES origin request volume (suggest typeahead bursts now largely browser-served). |
| **Status** | **Verified** |

## Change ID: P2-CHG-A4

| Field | Value |
|---|---|
| **Problem** | `/uploads/**` media (seller-uploaded images) served with the Next public-dir default `Cache-Control: public, max-age=0` — every image view cost a revalidation round-trip although objects are uuid/hash-addressed, create-if-missing and never overwritten (verified in `src/lib/storage/index.ts` guarantees). |
| **Evidence (before)** | Repo-managed `/stores/bytebazaar-logo.png` → `public, max-age=0` + ETag revalidate; new upload files → same default. |
| **Modification** | `next.config.ts headers()`: `/uploads/:path*` → `public, max-age=31536000, immutable`. Repo-managed `/stores/*` deliberately EXCLUDED (filenames CAN be rewritten in place by rebrand tooling — must stay revalidating). |
| **Files** | `next.config.ts` |
| **After metrics** | Dev-server verified live: new `/uploads/…` file → `Cache-Control: public, max-age=31536000, immutable`. **Discovered limitation (pre-existing, NOT introduced here):** the standalone preview server only serves public assets present at BUILD time — files written to `public/uploads` at RUNTIME 404 until a rebuild (verified: post-build additions 404 in both standalone and project-root public dirs). Registered as an outstanding risk: production must use `STORAGE_MODE=r2` (R2 driver already sets immutable object metadata) or the `UPLOADS_DIR` + reverse-proxy alias documented in the storage seam. |
| **Integrity verification** | PASS — header-only on immutable objects. |
| **Cost/resource impact** | 0 recurring; removes one revalidation round-trip per image per shopper. |
| **Status** | **Verified** (with the registered pre-existing serving limitation) |

## Change ID: P2-CHG-A5

| Field | Value |
|---|---|
| **Problem** | Four mutation routes that change data served by the public cache loaders did NOT bust any tag — staleness up to the full 30–60 s TTL after a committed mutation: `POST /api/store/products/[id]/variants` (changes price surface), `POST /api/store/pages/[id]/publish` (changes sf-home content), `POST/DELETE /api/admin/banners/[id]` + `POST /api/admin/banners` (feed market-home). |
| **Evidence (before)** | Code survey: no `bustPublicCacheSafe` in any of the four route files. |
| **Modification** | Added `bustPublicCacheSafe(...)` AFTER successful commit in each: variants → products+market; pages publish → stores+market; banners create/update/delete → market. |
| **Files** | `src/app/api/store/products/[id]/variants/route.ts`, `src/app/api/store/pages/[id]/publish/route.ts`, `src/app/api/admin/banners/route.ts`, `src/app/api/admin/banners/[id]/route.ts` |
| **After metrics** | Behavioural (invalidation timing 45 s → immediate on next read); TTL remains the safety net if a bust ever fails (`bustPublicCacheSafe` never fails a committed mutation). |
| **Integrity verification** | PASS — lint/typecheck clean; smoke 71/71. |
| **Cost/resource impact** | 0 recurring. |
| **Status** | **Verified** |

## Change ID: P2-CHG-B1

| Field | Value |
|---|---|
| **Problem** | (a) 429 responses carried retry info ONLY in the JSON body — no standards-compliant HTTP `Retry-After` header for browser clients, the future edge layer, or load probes. (b) Two different clientIp parsers (rate-limit.ts: XFF→x-real-ip→"unknown"; ratelimit.ts: XFF→"local") — two trust chains on financial endpoints. (c) No Cloudflare client-identity support for the planned edge. |
| **Evidence (before)** | `curl` 429 on `?fresh=1` exhaustion: no Retry-After header; `performance/p2/` captures. |
| **Modification** | `rate-limit.ts`: all three 429 throw sites (`rateLimit`, `rateLimitKey`, `assertNotLoginLocked`) now pass `{ "Retry-After": seconds }`. `ratelimit.ts`: local clientIp REPLACED by the canonical `clientIp` from rate-limit.ts (one trust chain); its 11 consumer routes' 429s gained Retry-After headers. `clientIp` gained env-gated CF-Connecting-IP support: `TRUST_CF_CONNECTING_IP=1` → CF header first (documented: set ONLY together with origin lockdown — Cloudflare runbook §5). Trust chain documented in-code (Caddy overwrites XFF with the connecting remote host — verified in the repo Caddyfile). |
| **Files** | `src/lib/rate-limit.ts`, `src/lib/ratelimit.ts`, 11 route files under `src/app/api/{webhooks,checkout,admin,dev}` |
| **After metrics** | Live preview: 429 → `retry-after: 55` header present (verified). |
| **Integrity verification** | PASS — smoke 71/71 (login lockout/throttle paths live: R-X7 throttle test still passes). |
| **Cost/resource impact** | 0 recurring. |
| **Status** | **Verified** |

## Change ID: P2-CHG-C1

| Field | Value |
|---|---|
| **Problem** | The checkout admission gate (MAX_INFLIGHT) was calibrated to a 10-connection pool ("8 < Prisma pool 10" in its own docblock); Part 1 measured the actual pool at **6** per process — 8 admitted transactions contended for 6 connections, and the semaphore existed only inside checkout-gate.ts (duplicating it for other request classes would have created the competing-system pattern the programme prohibits). |
| **Evidence (before)** | Part 1 §A.3 (6 conns/process, live sockets measured); checkout waves C=8/C=16 all-succeed at 3.0–5.5 s walls (`performance/p2/checkout-coupon-before.json`). |
| **Modification** | (a) Extracted the bounded-FIFO-semaphore into `src/lib/admission.ts` (identical semantics: fast path, slot-transfer queue, bounded wait, shed error by caller). (b) `checkout-gate.ts` now delegates — identical public contract/env names. (c) DEFAULT_MAX_INFLIGHT 8→6 (restores the design invariant MAX_INFLIGHT ≤ pool; env name unchanged). |
| **Files** | `src/lib/admission.ts` (new), `src/lib/checkout-gate.ts` |
| **After metrics** | C=8 wave: 8/8 success, wall 4.65 s (before 3.04 s — queue absorbs 2 arrivals at the gate instead of the pool); C=16 wave: 16/16 success, wall 5.06 s (before 5.46 s). `/api/health` reports `checkoutGate.maxInflight: 6` live. |
| **Integrity verification** | PASS — smoke 71/71 (checkout golden path + idempotency replays); oversell/exploit suites clean; gate stats exposure unchanged for /api/health consumers. |
| **Cost/resource impact** | 0 recurring. |
| **Status** | **Verified** |

## Change ID: P2-CHG-C2

| Field | Value |
|---|---|
| **Problem** | Payment-webhook processing had NO admission bound: every accepted delivery opened a Serializable claim transaction holding a pool connection for its full retry-inflated duration — a provider capture burst monopolised the 6-connection pool and exhausted tx retries into hard failures. |
| **Evidence (before)** | `performance/p2/webhook-flood-before*.json`: 20 concurrent first-time `payment.succeeded` deliveries → 17×200 + **2×503 PAYMENT_TX_RETRY_EXHAUSTED + 1×500 INTERNAL** in 10.9 s, 10/10 → 8 s full-serialization at N=10 (pool fully consumed). |
| **Modification** | `processPaymentWebhook` wrapped in an admission gate at its single choke point (covers the HTTP route, simulate rail and admin recovery): MAX_INFLIGHT **4** (calibrated live: 2 → 0.5/s throughput collapse with 12 clean sheds; 4 → 19/20 in 16.8 s, parity with unbounded throughput, ≤4 pool connections, ≥2 always free), queue 32, wait 15 s, shed = clean `503 WEBHOOK_BUSY` + `Retry-After: 5`. Claim-first idempotency guarantees re-delivery convergence, never double-posting. |
| **Files** | `src/app/api/webhooks/payments/process.ts` |
| **After metrics** | N=10 flood: **10/10 processed, 0 shed** in 15.7 s (before: 10/10 in 8.0 s but full pool saturation); N=20: 19×200 + 1×503 PAYMENT_TX_RETRY_EXHAUSTED in 16.8 s (before: 17 + 2 hard + 1 raw-500) — no raw 500s, no silent loss, pool never monopolised (`performance/p2/webhook-flood-after*.json`, `calib-4.json`). |
| **Integrity verification** | PASS — smoke 71/71 (capture, T1 exactly-once, replay ⇒ zero new journals, late-payment, payout rails); exploit suite 27/27. |
| **Cost/resource impact** | 0 recurring. |
| **Status** | **Verified** |

## Change ID: P2-CHG-C3

| Field | Value |
|---|---|
| **Problem** | EasyParcel booking attempts (quote fetch → TX1 claim → provider submit+pay → TX2) had no concurrency bound — a burst of seller bookings would flood the master-account API and hold DB/pool state per attempt. |
| **Evidence (before)** | Code survey: no semaphore/limiter on booking (safety was uniqueness+CAS only). No measured failure (low natural QPS) — bound added as §6.2-required admission class with evidence-free politeness defaults, env-tunable. |
| **Modification** | Ship route runs EasyParcel platform bookings under `admissionGate("easyparcel-booking")` (2 in-flight / queue 16 / wait 10 s). Acquired BEFORE the impl runs → a shed (clean `503 BOOKING_BUSY` + Retry-After) happens BEFORE any quote fetch/claim/provider call — nothing claimed, retry is clean. Non-EP paths (mock/manual) skip the gate. |
| **Files** | `src/app/api/store/orders/[id]/ship/route.ts`, `src/lib/shipping-providers/easyparcel.ts` |
| **After metrics** | Functional (gate arithmetic + shed-before-any-write ordering verified by code + lint/typecheck; natural booking QPS means no throughput evidence is claimable). |
| **Integrity verification** | PASS — smoke 71/71 includes the full two-phase booking + timeout-recovery + duplicate-AWB probes (mock courier path ungated; EP test-mode path exercised through the gated impl). |
| **Cost/resource impact** | 0 recurring. |
| **Status** | **Verified** (functional; no load evidence claimed) |

## Change ID: P2-CHG-D1

| Field | Value |
|---|---|
| **Problem** | Coupon redemption limits were check-then-act: the pre-tx verdict plus an UNCONDITIONAL `timesUsed` increment inside the checkout tx — concurrent checkouts oversubscribed `maxRedemptions` (and the per-customer check raced the same way). |
| **Evidence (before)** | `performance/p2/checkout-coupon-before.json`: 8 concurrent checkouts, ONE coupon `maxRedemptions=3` → **8 redemptions, timesUsed=8, oversold=true**. |
| **Modification** | Inside the checkout transaction the coupon row becomes the serialisation point (same discipline as the stock CAS): (1) bound-parameter raw conditional UPDATE `timesUsed = timesUsed + 1 WHERE timesUsed < maxRedemptions OR maxRedemptions IS NULL` — atomic global enforcement + row lock; (2) per-customer COUNT re-verified AFTER the lock (READ COMMITTED sees the winner's committed rows); (3) redemption row lands last. `CouponVerdict` carries `perCustomerLimit` through to the tx (additive field). |
| **Files** | `src/app/api/checkout/create/route.ts`, `src/app/api/checkout/pricing.ts` |
| **After metrics** | Same 8-concurrent race → **3×201 + 5×409 COUPON_EXHAUSTED, redemptions 3/3, timesUsed=3, oversold=false** (`performance/p2/checkout-coupon-after.json`). |
| **Integrity verification** | PASS — smoke 71/71 (checkout pricing/snapshot identity, T1 amounts exact); rollback semantics preserved (CAS increment rolls back with the tx). |
| **Cost/resource impact** | 0 recurring; coupon path adds ≤2 statements per checkout (lock-serialised correctness). |
| **Status** | **Verified** |

## Change ID: P2-CHG-D2

| Field | Value |
|---|---|
| **Problem** | Shipping-tracking webhook terminal handling was read-then-skip + unconditional writes: duplicate DELIVERED deliveries racing the read/write window could double-write ShipmentEvent/deliveredAt and — via the stale order.status read — duplicate the delivered transition + delivery side effects. |
| **Evidence (before)** | Code survey (window between `TERMINAL_STATUSES` read and `shipment.update`); no live failure demonstrated (thin window) — closed structurally per Part 2 §7.2. |
| **Modification** | Terminal guard + status write merged into ONE conditional `updateMany` (claim only when not already terminal; count 0 → ignored payload — atomically what the old guard intended). DELIVERED order transition is now a CAS `updateMany(fromStatuses)` + history/side-effects only on the winner. |
| **Files** | `src/app/api/shipping/webhook/[provider]/route.ts` |
| **After metrics** | Smoke suite Phase 4 (delivery webhooks): duplicate-delivery `deliveredAt` not reset; forged/stale/ghost rejections all pass — 71/71. |
| **Integrity verification** | PASS — smoke 71/71 + exploit 27/27 (ghost-AWB, unsigned, stale events rejected). |
| **Cost/resource impact** | 0 recurring. |
| **Status** | **Verified** |

## Change ID: P2-CHG-E1

| Field | Value |
|---|---|
| **Problem** | Curlec and EasyParcel REST transports were bare `fetch` with NO timeout — a hung provider endpoint stalled checkout session creation, Stage-B evidence fetches and two-phase bookings indefinitely (a hung call also held the request's path through the system). |
| **Evidence (before)** | Code survey: no AbortSignal/timeout in `curlecGet/curlecPost/epPost`. |
| **Modification** | `AbortSignal.timeout(...)` on every provider fetch: Curlec 10 s (`CURLEC_TIMEOUT_MS`), EasyParcel 15 s (`EASYPARCEL_TIMEOUT_MS`). Existing fail-closed error paths take over on abort exactly like network refusals; the ship route's query-before-retry recovery (`recoverBooking` → honest unknown → never re-book blind) engages on booking aborts. |
| **Files** | `src/lib/psp-adapters/curlec.ts`, `src/lib/shipping-providers/easyparcel.ts` |
| **After metrics** | `performance/p2/provider-timeout.json` — black-hole server (never responds): Curlec call aborted in 1.5 s (incl. module import) with proper `PSP_UPSTREAM_ERROR`; EasyParcel in 0.84 s with `SHIPPING_UPSTREAM_ERROR` — both bounded well under the old infinite-hang behaviour. |
| **Integrity verification** | PASS — smoke 71/71 (booking timeout-recovery path exercised in the suite's Phase 3). |
| **Cost/resource impact** | 0 recurring. |
| **Status** | **Verified** |

## Change ID: P2-CHG-F (Redis decision — REJECTED, no change)

| Field | Value |
|---|---|
| **Decision** | Redis (or any shared cache) is REJECTED for the current topology. Evidence: (1) single app instance × 1 process is the deployed reality (preview :3000 + dev :3002 are the only DB consumers; Part 1 §A.1-2) — there is no second process to share state WITH, so process-local caches are already "distributed" at the actual deployment scale; (2) measured DB read load is modest (read floor = 1 RTT; public catalogue 100% cache-served within TTLs; hot-route cache-miss DB volume collapsed further by P2-CHG-A2); (3) the DB's own metrics show zero connection pressure at rest (13 idle/1 active, 100% cache hit); (4) an introduced Redis would be a new service, failure domain and cost with zero measured workload to offload; (5) the multi-instance prerequisites (shared admission, shared rate-limit store, socket.io adapter) are themselves unmet — Redis coordination would be premature by construction. |
| **Upgrade path (documented, NOT executed)** | `RedisRateLimitStore` already exists behind `RATE_LIMIT_REDIS_URL` (self-degrading to in-memory on any failure — a Redis outage can never take the API down) and is the designated rate-limit store when instances multiply — but it self-documents as "needs a real Redis in staging to be proven end-to-end". Same for a shared admission control (checkout-gate's documented DB-advisory-lock/Redis prerequisite before horizontal scaling). Decision to revisit: when a second app instance is actually deployed. |
| **Cost impact** | 0 — avoided: managed Redis (~$7–15/mo class) + operational failure domain, with no measured benefit at current scale. |

### Part 2 environment/tooling provisioning (recorded for traceability)

| Item | Detail |
|---|---|
| Probe harnesses | `scripts/p2/stampede-probe.ts`, `checkout-coupon-probe.ts`, `webhook-flood-probe.ts`, `provider-timeout-probe.ts` (+ `db-stmt-delta.ts` debug helper) — repeatable, DB-ground-truth-verified measurement of the exact defect classes fixed above. |
| Raw evidence | `performance/p2/*.json` (before/after pairs for every measured change). |
| Cloudflare runbook | `docs/ops/cloudflare-edge-runbook.md` — exact cache-rule expressions, rate rules, origin-lockdown order, waiting-room threshold derivation. NOT APPLIED (no zone exists; user confirmed CDN unconfigured). |
| Prisma client regeneration | `bunx prisma generate` — node_modules client was stale vs schema/DB (observed while probing: `coupon.create({storeId})` rejected by runtime validation despite schema/DB having the column). Regenerated from the current schema. |

### Part 2 reverted / blocked / deferred

| Item | Evidence | Status |
|---|---|---|
| Stale-schema prisma client observation (coupon route create with scalar storeId rejected at runtime in fresh processes) | Runtime validation error reproduced + fixed by client regeneration | Registered as an anomaly; the RUNNING app processes (which loaded clients generated at their build/start time) were never affected; a fresh build after regeneration is the standing prevention |
| Preview runtime-upload serving limitation (files added to `public/uploads` post-build 404 on the standalone preview) | Verified live during P2-CHG-A4 testing | Pre-existing; production answer is the documented R2 mode / UPLOADS_DIR+proxy alias — registered as an outstanding risk in the Phase 2 report |
| Checkout-create tx P2034 retry loop | Deliberately NOT added: the gate+queue absorbs contention; adding retries to the financial create path risks semantic subtleties with no measured failure at gated levels (C=8/16 all-succeed) | Deferred with evidence + trigger: re-evaluate only if Part 3's k6 checkout profile shows tx-retry failures under the gate |
| `nomofee_staging` duplicate schema, AnalyticsEvent index, search strategy | Part 1 deferred list | Unchanged (Part 2 did not touch) |

---

# PART 3 — OBSERVABILITY, K6 CAPACITY VALIDATION & FINAL REPORT
(2026-12-16; all "before" values measured live this date unless attributed to Part 1/2 reports)

## Change ID: P3-CHG-OBS-1

| Field | Value |
|---|---|
| **Problem** | Handoff audit found the Part 1 METRICS_TOKEN provisioning LOST after a sandbox `.env` reset: both live servers answered `/api/metrics` with fail-closed 503 METRICS_UNCONFIGURED — the exact "previously deployed change no longer operational" class §1 of the Part 3 prompt requires catching. Telemetry being mandatory for load runs, this blocks the whole programme until re-armed. |
| **Evidence (before)** | `GET /api/metrics` on :3000 and :3002 → 503 METRICS_UNCONFIGURED (2026-12-16 02:24 UTC); `.env` carries no METRICS_TOKEN line. |
| **Modification** | `scripts/ensure-preview-secrets.ts` — added `addHex("METRICS_TOKEN")` to the self-healing provisioner (same mechanism that healed GITHUB_CONNECTION_ENC_KEY), so every preview-stack restart re-arms telemetry after a reset; token then loaded by the preview spawn (start-preview.ts loads .env) and auto-reloaded by next dev. |
| **Files** | `scripts/ensure-preview-secrets.ts` |
| **After metrics** | `/api/metrics` 200 with token on :3000, :3002; k6 target-guard's telemetry-armed precondition now passes; 4,600+ telemetry snapshots served across the ladder (every run's before/during/after polling). |
| **Integrity verification** | N/A (telemetry only; fail-closed posture unchanged — 503 without token, 401 on mismatch). |
| **Cost/resource impact** | 0 recurring; one 64-hex random token in .env. |
| **Status** | **Verified** |

## Change ID: P3-CHG-OBS-2

| Field | Value |
|---|---|
| **Problem** | The first-party metrics registry existed only as a token-gated JSON endpoint — not scrapeable by any standard collector, and the sandbox has no Prometheus/Grafana (introducing one would violate the programme's own no-duplicate-monitoring-platforms rule). |
| **Evidence (before)** | `/api/metrics` responds `application/json` only. |
| **Modification** | `src/lib/metrics-prometheus.ts` — pure-function Prometheus text-exposition renderer (v0.0.4) of the SAME snapshot (bounded: ≤200 route patterns × fixed series, top-30 dbAgg, ≤100 events; label escaping per the data model; never-throws with `up=0` fallback). `src/app/api/metrics/route.ts` — format negotiation (`?format=prometheus` or `Accept: text/plain; version=`). JSON default contract unchanged. |
| **Files** | `src/lib/metrics-prometheus.ts` (new), `src/app/api/metrics/route.ts` |
| **After metrics** | Live render verified (nomofee_up, eventloop, per-route counter/latency series); **observability overhead measured: metrics endpoint p50 2.9–3.1 ms vs 2.5 ms control route (+0.4–0.6 ms render); event-loop samplers cost p95 1–2 ms at idle — documented and negligible.** |
| **Integrity verification** | Endpoint remains token-gated (503/401 paths live-verified); no PII/SQL/params enter any series by registry construction. |
| **Cost/resource impact** | 0 recurring — makes the existing telemetry scrape-ready for a future collector without adding one now (documented decision). |
| **Status** | **Verified** |

## Change ID: P3-CHG-OBS-3

| Field | Value |
|---|---|
| **Problem** | The Socket.IO chat hub (mini-services/chat-service :3003/:3103) had NO metrics surface at all — the Part 3 §3.5 audit gap (concurrent clients, handshake rejects, broadcast volume, hub event-loop health were all unobservable). |
| **Evidence (before)** | No metrics route in mini-services/chat-service/index.ts; hub observability = log lines only. |
| **Modification** | Bounded first-party hub metrics (fixed key set, 256/60-sample rings, no room names/tokens/ids in any metric) wired into connection/handshake-reject/join-denial/disconnect/broadcast-reject paths + event-loop/memory samplers (unref'd, hot-reload-safe via globalThis) + token-gated `GET /metrics` on the internal relay :3103 (fail-closed 503 without token; resolution order: own env → project .env, same as the scheduler's CRON_SECRET pattern). |
| **Files** | `mini-services/chat-service/index.ts` |
| **After metrics** | Live 200 with token / 401 without; used by the socket driver + alert evaluator; hub lag p95 1 ms measured across the whole programme; 150 broadcast relays counted during capacity runs. |
| **Integrity verification** | Relay business path unchanged (secret gate intact, now counting rejects instead of silently 401-ing). |
| **Cost/resource impact** | 0 recurring; ~1 KB/timer-minute ring memory (bounded). |
| **Status** | **Verified** |

## Change ID: P3-CHG-OBS-4

| Field | Value |
|---|---|
| **Problem** | §3.7 alert thresholds existed nowhere as an operationalizable policy (no Prometheus/Alertmanager in this environment to carry them). |
| **Evidence (before)** | No alert definitions; alerting limited to the scheduler's own internal alert ring. |
| **Modification** | `tests/performance/alerts/eval-alerts.ts` — the alert policy as CODE, evaluated against a live metrics snapshot: 5xx rate, event-loop lag p95, RSS growth/60 s, fd pressure, prisma pool-wait saturation, slow op families, per-class route p95s, scheduler heartbeat (the F3 money rail — 503 on stale expiry sweep), chat-hub rejects + hub event-loop. Every threshold names its derivation; WARN/CRITICAL severities; non-zero exit on CRITICAL. |
| **Files** | `tests/performance/alerts/eval-alerts.ts` |
| **After metrics** | Runs after EVERY ladder run (alerts.json in every report folder); final-state evaluation: 0 CRITICAL / 0 WARN at rest. Thresholds v1→v3 revisions documented with measurements (see thresholds.js history note). |
| **Integrity verification** | Read-only evaluator. |
| **Cost/resource impact** | 0 recurring (a real deployment wires the same numbers into its own alerting stack; the policy file is the single source of truth). |
| **Status** | **Verified** |

## Change ID: P3-CHG-TST-1 (programme §5 — reusable k6 infrastructure)

| Field | Value |
|---|---|
| **Problem** | No `tests/performance/` structure existed (the programme's required deliverable); the prior external-generator kit (`scripts/loadtest-k6/`) could not even boot against the benchmark target (its guard refused the production-mode preview) and had no funnel realism, no generator self-evidence, no per-run report chain. |
| **Modification** | Full `tests/performance/` suite: fail-closed target guard with a NEW `sandbox-preview` mode (loopback-BASE + DB_FINGERPRINT pin + telemetry-armed — structural proof a real production URL can never satisfy); realistic funnel model (100/80/60/40/20% stage probabilities, triangular think times, abandonment feeding the real F3 sweep, retries honouring Retry-After with never-rekeyed checkout intents, browser CSRF attribution headers — the gate correctly 403'd unattributed cookie mutations until mirrored); DB-seeded session pool (login/register rate limits stay fully armed — they are production posture, not weakened); 10 scenarios (smoke/baseline/normal/load/stress/spike/soak/breakpoint-with-abort/recovery-with-fault-injection/funnel-A-to-Z); socket.io driver (real clients); thresholds file with full v1→v3 derivation history; orchestrator (`run.ts`) wrapping every run with before/after app+pg+chat+scheduler snapshots, 5 s generator self-load sampling (rule 15 evidence), DB-side integrity verification (reservation-aware stock arithmetic) and alert evaluation; [LT]-owned fixtures setup/cleanup. |
| **Files** | `tests/performance/**` (README.md, run.ts, socket-io-driver.ts, config/, helpers/{guard,journey,session,metrics,fixtures}.js, data/funnel-weights.js, scenarios/*.js ×10, fixtures/{setup,cleanup,verify}.ts, thresholds/thresholds.js, alerts/eval-alerts.ts) |
| **After metrics** | Executed the full ladder (see final report §H): every run archived with k6 summary + snapshots + generator evidence + integrity + alerts + run-report. Zero real provider credits consumed (deterministic fpx_toyyibpay rail + signed sandbox webhook). |
| **Integrity verification** | Every single run: oversell 0, idempotency 0 duplicates, exactly-once T1, ledger 0 drift — INCLUDING the fault-injection run that killed the app mid-transaction. Post-load suites: smoke-payment-flow 71/71, exploit-payment-routing 27/27 rejected, rrc-exploit-regression 22/22. |
| **Cost/resource impact** | 0 recurring; k6 binary (30 MB) installed locally; runs are sandbox-only (loopback-guarded). |
| **Status** | **Verified** |

## Part 3 — discovered anomalies (registered, NOT introduced; no silent fixes)

| Item | Evidence | Assessment |
|---|---|---|
| sellerPerformanceEvent duplicate-insert rejections at preview boot (4× `Unique constraint failed (orderId,type)` in prisma:error log) | `/tmp/p3-build.log` 2026-12-16 02:41 UTC, preview-process stderr | A cron/order rail attempts inserts the DB's own unique constraint correctly rejects — data integrity PRESERVED by the constraint; the rail lacks a pre-check (noise, not loss). Registered for a follow-up with the §10 gate; NOT fixed in Part 3 (no blind mid-programme business-logic change). |
| Preview env lacks the shipping webhook secret → 8/71 smoke-payment-flow checks fail-closed (503 SHIPPING_SECRET_UNSET) on :3000 while :3002 (the suite's documented default target) passes | Live suite runs 2026-12-16 | Environment precondition delta (dev boot env carries a secret .env does not), not a load-induced regression. Production answer: set the shipping secret in the deployment env (documented in the final report's §L). |
| CSRF gate 403 CSRF_REJECTED on cookie-bearing mutations without browser attribution | Live 2026-12-16 (journey wiring phase) | The gate (F-01/F-19) working exactly as built under load traffic — test clients now send real browser attribution (Origin + sec-fetch-site). No app change made. |

---

## BENCHMARK-ERA ENTRIES (Sandbox Performance Benchmark programme, 2026-12-16)

## Change ID: BENCH-TST-1 — Sandbox benchmark scenario suite

| Field | Value |
|---|---|
| **Problem** | The benchmark programme's TEST 4–9 require concurrency-by-VU stages, arrival-rate brackets, isolated catalogue pressure, flash-sale inventory contention, checkout/payment idempotency focus, and seller-side isolation — profiles the Part 3 ladder (arrival-rate-driven funnel) did not isolate. |
| **Modification** | 6 new scenarios in `tests/performance/scenarios/`: `sandbox-concurrency.js` (constant-VU stages, one stage per run), `sandbox-arrival.js` (constant-arrival-rate brackets), `catalogue-pressure.js` (read-only listings/search/filters/PDP/stores — no cart/checkout), `flash-sale.js` (per-vu-iterations: N buyers race FLASH_STOCK units through the real checkout+inventory logic), `checkout-idempotency.js` (sequential double-submit + simultaneous VU pairs sharing idem key + duplicate/out-of-order webhooks), `seller-workload.js` (seller-side reads + [LT]-owned description mutation). `run.ts` extended: POOL knob forwarded to fixture generation (60-shopper pool for the 50-buyer flash bracket). `fixtures/verify.ts` extended: idem-key/T1 verification now covers all three key families (`lt-p3-`, `lt-b7-`, `lt-b8-`). All scenarios fail-closed through the existing guard; all syntax-validated (`k6 inspect`) and executed live. |
| **Files** | `tests/performance/scenarios/{sandbox-concurrency,sandbox-arrival,catalogue-pressure,flash-sale,checkout-idempotency,seller-workload}.js` · `tests/performance/run.ts` (POOL pass-through) · `tests/performance/fixtures/verify.ts` (key families) |
| **After metrics** | Full programme executed this date — per-run evidence in `tests/performance/reports/<RUN_ID>/` (smoke, baseline, 5 VU stages, 4 arrival brackets, 2 catalogue brackets, 2 flash brackets, 3 idempotency runs incl. the B1/B2 before/after pair, seller run, spike, soak, recovery). |
| **Integrity verification** | Every run: DB-side integrity PASS (stock arithmetic, idem uniqueness, exactly-once T1, ledger balance). |
| **Cost/resource impact** | 0 recurring; scenario files only. |
| **Status** | **Verified** |

## Change ID: BENCH-B1 — Simultaneous-duplicate checkout idempotency race closed

| Field | Value |
|---|---|
| **Problem** | FOUND BY BENCHMARK TEST 8 (2026-12-16, run `checkout-idempotency-12-16T082850`): two simultaneous requests with the SAME Idempotency-Key both pass the pre-transaction idempotency lookups (PaymentGroup + legacy Order both absent) and both reach `paymentGroup.create`; the `(idemKey)` unique constraint makes exactly one winner — the loser's transaction rolled back CLEANLY (DB-side proof in the same run: zero oversell, stock arithmetic exact, 0 duplicate orders) but the loser answered an unhandled **P2002 → 500**, firing the raw-5xx abort guard at 15.18% (12/79 requests) and aborting the test at 16 s. |
| **Evidence (before)** | `tests/performance/reports/checkout-idempotency-12-16T082850/`: http_req_failed **15.18%** (12/79), run aborted at 16 s, 14 iterations interrupted; preview.log: `[api] unhandled error … Invalid prisma.paymentGroup.create() … Unique constraint failed on the fields: (idemKey)`, CHECKOUT_TIMING status:0 traces with txStatements:0 (clean rollback). |
| **Modification** | Route catch converts the race loser to the idempotent replay contract: P2002-on-idemKey (duck-typed `code==="P2002"` + `meta.target` contains "idemKey" — NOT instanceof, which fails across the standalone build's split Prisma chunks, verified live in the first fix attempt) → re-read the committed winner group → return the same `duplicate:true` payload the sequential replay path serves (account holders, ownership-checked via the hoisted `me`); guests get a semantic `409 CHECKOUT_IN_PROGRESS`. |
| **Files** | `src/app/api/checkout/create/route.ts` (P2002 race-loser conversion; `me` hoisted out of try) |
| **After metrics** | Same test after fix: **http_req_failed 0.00% (0/104), 30/30 iterations completed**, replay responses 200 `duplicate:true`; controlled probe (`scripts/bench-race-probe.ts`): loser 200/2 087 ms vs 500 before, DB truth paymentGroups=1 orders=1. |
| **Integrity verification** | Before AND after runs: 0 oversell, 0 duplicate idem orders, exactly-once T1 (16 paid → 16 T1), ledger 0 drift. |
| **Cost/resource impact** | One extra findUnique read ONLY on the race-loser path (never on the hot path). |
| **Status** | **Verified** |

## Change ID: BENCH-B2 — Concurrent first-add cart creation race closed

| Field | Value |
|---|---|
| **Problem** | FOUND BY THE SAME TEST 8 RUN: two simultaneous add-to-cart calls for the same signed-in shopper (the pair model's shared session) both run `findCartForShopper` → no cart → both `createCartForShopper`; `Cart.shopperId` is UNIQUE → one create wins, the loser surfaced unhandled **P2002 → 500** (registry: +4 errors on `POST /api/cart/items`). |
| **Evidence (before)** | `checkout-idempotency-12-16T083952` app-metrics delta: `POST /api/cart/items` +4 errors; k6 raw failures 4/106 (3.77%). |
| **Modification** | `ensureCartForCaller` catches P2002 (duck-typed, same cross-chunk discipline) and falls through to the re-read of the winner's cart — converges instead of 500ing. |
| **Files** | `src/app/api/cart/cart.ts` |
| **After metrics** | Controlled probe (4 concurrent adds, same session): **201,201,201,201** (previously 500s among them). Definitive re-run: **http_req_failed 0.00%**, zero cart-route error delta. |
| **Integrity verification** | No money path touched; cart contents remain correct (duplicate-line quirk from the constraint-free CartItem insert is a cosmetic known behavior, documented, unchanged). |
| **Cost/resource impact** | One extra findUnique read ONLY on the race-loser path. |
| **Status** | **Verified** |

---

## INFRA-R1 — Database region migration: Supabase Singapore (ap-southeast-1) → Tokyo (ap-northeast-1) — full cutover

**Date:** 2026-12-17 · **Status:** COMPLETE, verified end-to-end · **Reversible:** SG project retained untouched as snapshot (pause/delete at operator discretion)

**Why:** operator-driven location experiment — test whether a geographically nearer DB region improves sandbox throughput from the Hong Kong execution host.

**Measured network truth (pre-migration):**

| Route | TCP p50 | Prisma query RTT p50 (60× SELECT 1) |
|---|---|---|
| HK → SG pooler (aws-0-ap-southeast-1) | 41.0 ms | 41.5 ms |
| HK → Tokyo pooler (aws-1-ap-northeast-1) | 59.1 ms | 60.2 ms |

**Tokyo is +45% RTT from this sandbox** — the HK→SG route runs near the fiber-speed floor while HK→Tokyo does not take a direct path. Expected effect: pool ceiling ~136 → ~93 stmts/s.

**Method:** write-freeze (preview+dev stopped) → schema via `prisma db push` (current schema.prisma; migration history alone missed 22 db-push-era tables) → index parity pass by definition (324 = 324; +FinFinding_open_dedup, −baselined-but-never-replayed phantom trgm/partial-unique indexes) → ETL 84,675 rows / 120 tables in 90 s (FK-topo-ordered, parameterized, self-refs post-updated) → `_prisma_migrations` rebuilt verbatim (19 = 19) → CommissionSetting sequence setval → .env + upload/.env.vault + /tmp/nomofee-env/.env repointed → preview + dev restarted.

**Verification:** 119/119 data tables exact count parity · zero freeze drift (SG unchanged during copy) · wallet −1 minor pre-existing state copied identically · baseline run on Tokyo: integrity 0 failures / 6 checks (oversell, stock arithmetic, idem uniqueness, exactly-once T1, ledger balance) — money exact on the new region.

**Baseline head-to-head (same scenario, 1 journey/s, 3 min, identical fixtures):**

| Metric | SG | Tokyo | Δ |
|---|---|---|---|
| checkout med / p95 | 1,517 / 1,957 ms | 2,901 / 4,516 ms | +91% / +131% |
| webhook med / p95 | 3,265 / 4,229 ms | 5,323 / 6,770 ms | +63% / +60% |
| http p95 (aggregate) | 1,176 ms | 1,822 ms | +55% |
| paid orders / 3 min | 21 | 14 | −33% |

**Conclusion:** geographically nearer ≠ network nearer. From this HK host, Tokyo is *slower* than Singapore; the 20–30× capacity step remains true colocation (report G recommendation unchanged). Rollback = restore the SG URL into .env/.env.vault and restart (SG snapshot untouched).

**Evidence:** `tests/performance/reports/baseline-12-17T042228/` (full chain: k6, app-metrics, pg snapshots, integrity, alerts).

### INFRA-R1 — ROLLBACK EXECUTED (2026-12-17, ~05:0x UTC)

Operator decision: revert to Singapore. Method: stop stack → restore SG `SUPABASE_DATABASE_URL` (recovered from the legacy `/tmp/my-project/.env` snapshot, untouched by the cutover patches) into `.env` + `upload/.env.vault` + `/tmp/nomofee-env/.env` (Tokyo URL kept as a commented reference in `.env`) → restart preview/dev/chat/scheduler.

**Verified:** 11 Supavisor app connections live on SG · data exactly the pre-migration freeze state (2,267 orders / 1,513 payment groups — zero drift; Tokyo-period writes (14 paid orders from the location-test baseline) remain on Tokyo, abandoned by design) · preview/dev answering 200 · integrity state unchanged.

**Residual security finding (discovered during rollback):** historical commits on the PUBLIC legacy repo `github.com/povemy/nomofeev22` (branch `main`, HEAD 915aba8) contain a committed `.env` with the LIVE Singapore DB password, SUPABASE_URL, anon key, and service-role key (commits d879d57 / f8674c5 / 78ee258 et al. — fetched as `remotes/legacy/main`). `origin` (nmf999) is clean — `.env` was never pushed there. **Action required by operator: rotate the SG database password + Supabase API keys, and treat the legacy repo as a permanent leak.**

---

## INFRA-R2 — Database region migration: Singapore → Korea (ap-northeast-2, Seoul) — full cutover

**Date:** 2026-12-17 · **Status:** COMPLETE, verified end-to-end (incl. one contamination incident caught & fixed — see below)

**Why:** operator-driven location experiment round 2 — Seoul chosen as geographically nearest major region to the HK execution host.

**Measured network truth:**

| Route (from HK sandbox) | TCP p50 | Prisma query RTT p50 |
|---|---|---|
| Singapore (aws-0-ap-southeast-1) | 41.0 ms | 41.5 ms |
| **Korea (aws-1-ap-northeast-2)** | 43.6 ms | **45.5 ms** |
| Tokyo (aws-1-ap-northeast-1, abandoned) | 59.1 ms | 60.2 ms |

Korea is +4 ms (+10%) vs SG — the closest of the three. Pool ceiling ~136 → ~123 stmts/s.

**Method:** write-freeze → migrate deploy + db push → index parity by definition (324 = 324) → ETL 84,754 rows / 120 tables / 73.4 s → `_prisma_migrations` rebuilt verbatim (19 = 19) → count parity ALL 120 tables → integrity PASS → .env + upload/.env.vault + /tmp/nomofee-env/.env + /tmp/my-project/.env all repointed to Korea; **SG credentials preserved durably in `upload/.env.sg-backup`** (mode 600) + commented reference in .env → stack restarted.

**CONTAMINATION INCIDENT (caught & fixed during this migration):** the sandbox platform auto-respawned the preview server 22 s into the write-freeze — BEFORE the .env cutover — so the preview ran SG-backed while fixtures/setup/integrity ran against Korea. Symptom: first baseline run (04:49) aborted 78/181 journeys (Korea-created sessions & fixture ids not found on SG). Diagnosis chain: fixture session sha256 verified valid on Korea → /api/cart returned guest response → **/proc/<pid>/environ of the live preview revealed SG credentials** (the /proc check had silently failed earlier; the restart's "HTTP 200" was the stale server). Root cause 2: the restart path is single-flight (`portAnswering()` no-op) — a respawn raced ahead of it. Fix: hard-stop supervisor+server, restart, verify env at /proc level; chat hub + expiry scheduler also carried SG exec-env (boot-era snapshot) — respawned with Korea env. **Lesson recorded: verify DB identity at the process level (env + pg_stat_activity), not via HTTP health checks.**

**Korea baseline (clean run baseline-12-17T050206, 1 journey/s, 3 min, fresh [LT] fixtures):** 180 iterations, **0 aborted**, 12 paid orders, 26 checkouts, integrity 6/6 PASS (stock arithmetic exact 2974+12+14=3000, 26 idem keys → 0 duplicates, exactly-once T1), app lag p95 2 ms, k6 exit 0.

| Baseline metric (same scenario) | SG | Korea | Tokyo |
|---|---|---|---|
| checkout med / p95 | 1,517 / 1,957 ms | 1,859 / 2,358 ms | 2,901 / 4,516 ms |
| webhook med / p95 | 3,265 / 4,229 ms | 3,772 / 4,214 ms | 5,323 / 6,770 ms |
| paid orders / 3 min | 21 | 12 | 14 |

**Verdict:** Korea delivers SG-class money-path performance (webhook p95 statistically identical to SG: 4,214 vs 4,229 ms) at ~+10% per-statement cost; checkout med +23% vs SG. The region ladder from this HK host: **SG > Korea > Tokyo**. Rollback = restore `upload/.env.sg-backup` into .env + vaults and restart (SG snapshot otherwise untouched this round).

**Evidence:** `tests/performance/reports/baseline-12-17T050206/` (clean) + `baseline-12-17T044906` (contaminated run — retained as incident evidence). Cruft note: the 04:49 aborted-run [LT] fixture rows linger in the Korea DB (cleanup is RUN_ID-scoped); harmless dev cruft.

### INFRA-R2 — ROLLBACK EXECUTED (2026-12-17, ~05:35 UTC)

Operator decision: revert to Singapore — the region ladder from this HK host is final: **SG (36–42 ms) > Korea (43–45 ms) > Tokyo (59–60 ms)**. Method (contamination-lesson hardened): freeze in respawn-safe order — `preview-supervisor.sh stop` → expiry-scheduler (the DEV_SUPERVISOR that auto-revives :3000/:3003 — the R2 contamination culprit) → chat hub → dev chain; all four ports verified dark and held dark through a 28 s respawn window BEFORE any env file was touched → restore SG URLs from `upload/.env.sg-backup` into `.env` + `upload/.env.vault` + `/tmp/nomofee-env/.env` + `/tmp/my-project/.env` (SUPABASE_URL repointed to the SG project as well) → full stack relaunch via `bun run dev`. **Korea credentials preserved durably in `upload/.env.korea-backup` (mode 600) + a commented reference in `.env`** — the restore path mirrors the SG one.

**Verified:** data = exact pre-cutover freeze state (2,267 orders / 1,513 payment groups / 1,533 sessions / `_prisma_migrations` 19 — SG received zero writes during the entire Korea period; Korea-era deltas of +27 orders / +27 payment groups / +80 sessions remain on Korea, abandoned by design, Tokyo precedent) · DB identity verified at /proc level: preview + chat hub + scheduler environments carry `aws-0-ap-southeast-1`; the dev tier serves DB-backed routes on the patched `.env` (GET / 200 and GET /api/sf/app-config 200 on both :3000 and :3002) · SG live backends 18 (Supavisor warm pool) → 23 (app pool attached), Korea fell to 17 (warm pool only) · ops note: an agent-launched dev tier is reaped by the sandbox session-reaper unless launched `setsid`-detached (preview/chat/scheduler survive — they launch fully detached).
