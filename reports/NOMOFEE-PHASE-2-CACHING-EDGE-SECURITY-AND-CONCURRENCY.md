# NOMOFEE — Phase 2 Report: Distributed Caching, Edge/CDN Control & Checkout/Security Concurrency Hardening

Date: 2026-12-15 · Programme: performance optimisation suite (Part 2 of 3) · Measured on the production-mode preview `:3000` (Part 1's benchmark target) unless stated. Probe harnesses: `scripts/p2/*.ts`; raw evidence: `performance/p2/*.json`.

---

## A. Caching Architecture

### A.1 Existing assessment (verified in-repo before changes)

Nine public loaders behind `src/lib/public-cache.ts` (`unstable_cache`, entity tags `pub:products/stores/market/reviews/campaigns`, TTLs 30–60 s, bust-on-mutation from 20+ seller/admin routes); process-local Next data cache; bounded module-level memos (campaigns 60 s, seller-insights 45 s bounded 500, platform-fee 60 s); client-side SWR caches (me-hub 45 s, PDP LRU 12×5 min, market-home 30 s). No Redis, no CDN, no ETag, no `s-maxage` — and two defects: **stampede fan-out** (Next dedupes revalidation per request-store only) and **6 of 9 public routes with no client Cache-Control at all**.

### A.2 Redis decision: REJECTED (with evidence, not absence-of-thought)

Single app instance × 1 process is the deployed reality (Part 1 §A.1) — process-local caches ARE the deployment-wide cache at this scale. Measured DB read load: 1-RTT floor per statement, catalogue served 100% within TTLs, zero connection pressure at rest. A managed Redis adds a service, a cost line and a failure domain with zero offloadable measured workload. The dormant `RedisRateLimitStore` (behind `RATE_LIMIT_REDIS_URL`, self-degrading) is the designated multi-instance upgrade path — "unproven in staging" per its own docblock; revisit when a second instance is actually deployed. Full rationale in the Change Register (P2-CHG-F).

### A.3 Verified changes

| ID | Change | Before → After (measured) |
|---|---|---|
| P2-CHG-A1 | `Cache-Control: private, no-store` default on every envelope response (explicit opt-out for public routes) | authed/private routes: no policy → `private, no-store` (live-verified) |
| P2-CHG-A2 | Cross-request single-flight on public-cache loaders (shared in-flight promise per key on globalThis) | 16-concurrent cold burst: **17 loader executions → 2** (−88%), burst wall 370→140 ms, p50 244→137 ms |
| P2-CHG-A3 | Explicit public policies on all 9 public routes (`max-age` + `s-maxage` = server TTL + SWR) | 0/9 → 9/9 emitting edge-ready policies |
| P2-CHG-A4 | `/uploads/**` immutable (uuid-addressed objects, provably never overwritten) | `max-age=0` revalidate → `max-age=31536000, immutable` |
| P2-CHG-A5 | Four missing invalidation seams fixed (variant-add, page-publish, banners ×3 mutations) | staleness window after committed mutation: 30–60 s → immediate |

### A.4 Invalidation strategy (unchanged policy, closed gaps)

Tag-based `revalidateTag({expire: 0})` after commit, `bustPublicCacheSafe` never failing a committed mutation, TTL as the safety net — the deliberate coarse design. The four gap routes now bust (A5). Race between DB commit and bust remains bounded by TTL (30–60 s) by design; no outbox introduced — at one process and 30–60 s TTLs the added durability machinery is not justified (documented decision; revisit with multi-instance).

### A.5 Stampede protection

Single-flight (A2) collapses concurrent identical cold loads to ONE loader execution — measured 8.5× on the statement family. No distributed locks (no second process), no TTL jitter (entries expire on a 30–60 s wall clock; single-flight removes the miss-burst the jitter would soften), no controlled warming needed (public loaders are cheap, 2-statement loads).

### A.6 Public/private separation

Default `private, no-store` (A1) + explicit public opt-outs (A3) + edge-runbook rule #1 (bypass on all authed path prefixes) = belt-and-braces at both layers. Verified: cross-session/`cf-cache` separation test defined in the runbook for the day the zone exists.

---

## B. Cloudflare and Origin Security

### B.1 Status: no zone exists (user-confirmed). Everything applicable was done at the application layer; the edge configuration is delivered as a ready-to-apply, evidence-derived runbook: **`docs/ops/cloudflare-edge-runbook.md`**.

Contents: exact Cache-Control rule expressions (public catalogue eligible/respect-origin; authed prefixes bypass; uploads immutable), edge rate-limit rules per class with thresholds derived from the app's own measured limits, the origin-lockdown ORDER (Authenticated Origin Pulls → firewall allowlist of CF IPs → break-glass → only then `TRUST_CF_CONNECTING_IP=1`), WAF/bot posture (no challenges on checkout/payment), Turnstile on auth surfaces `[plan-dependent]`, Waiting Room thresholds (derived from measured safe capacity, activation criteria for campaign days only, `[plan-dependent]`), and the deploy-time purge wiring.

### B.2 Trusted proxy/IP chain (verified + hardened)

The platform Caddy gateway OVERWRITES `X-Forwarded-For`/`X-Real-IP` with the actual connecting remote host (repo Caddyfile) — client-supplied XFF can never spoof buckets through the gateway. Direct app-port access is loopback-only in this sandbox; in production it is closed by the runbook's origin lockdown. `clientIp` unified to ONE implementation (P2-CHG-B1) with env-gated CF-Connecting-IP support for the Cloudflare topology. No `s-maxage` trusting, no rate-limit spoof surface left open through the documented chain.

### B.3 Origin-side lockdown state (current topology)

`:3000` binds 127.0.0.1 (verified `ss`); gateway `:81` restricts `XTransformPort` to the two intended public services (F-06, pre-existing); internal ports (dev :3002, scheduler :3005, chat relay :3103) not publicly routable. Production VPS lockdown = runbook §5 (not applicable until the VPS exists).

---

## C. Admission Control

### C.1 Existing mechanism improved (not replaced)

The proven checkout gate's bounded-FIFO semaphore was extracted to `src/lib/admission.ts` and reused for two NEW request classes — exactly one implementation, no competing systems (per the programme's own rule).

| Class | Budget (env-overridable) | Overload behaviour | Measured proof |
|---|---|---|---|
| Checkout create | 6 in-flight / queue 32 / wait 5 s (recalibrated 8→6 to the Part-1-measured pool of 6) | `503 CHECKOUT_BUSY` + `Retry-After: 2` | C=8: 8/8 in 4.7 s; C=16: 16/16 in 5.1 s |
| Payment-webhook processing | **4 / 32 / 15 s** (calibrated live: 2 collapsed throughput to 0.5/s) | `503 WEBHOOK_BUSY` + `Retry-After: 5` | N=10: 10/10, 0 shed (pool never monopolised); N=20: 19×200 + 1 clean retryable 503 vs before's 2 hard + 1 raw-500 |
| EasyParcel booking | 2 / 16 / 10 s | `503 BOOKING_BUSY` + Retry-After, shed BEFORE any claim/provider call | Functional verification (no natural booking QPS to measure) |

Webhook budget arithmetic: 4 of 6 pool connections at worst for the longest transactions in the system — ≥2 connections always remain for reads/checkout during a capture burst (the measured before-path consumed all 6 for ~10 s).

### C.2 Retry behaviour

All 429s now carry HTTP `Retry-After` (P2-CHG-B1, 11 routes + 3 throw sites); 503 busy responses always did. Queues are bounded FIFO with slot transfer; no unbounded in-process queues anywhere; no silent drops — every shed is a truthful retryable response (§6.3 requirement).

---

## D. Checkout and Financial Security

### D.1 Cart/pricing validation (verified unchanged, not weakened)

Server-side `computeGroupPricing` remains the only price source (no client totals read); CAS stock decrement per line untouched; idempotency keys + unique constraints untouched; snapshot persistence untouched. All three regression suites pass (71/71, 27/27, 22/22).

### D.2 Two races CLOSED (measured/logic-verified)

| Race | Before | Fix | After |
|---|---|---|---|
| Coupon limit oversubscription | 8 concurrent redemptions of a max=3 coupon → 8/8 landed, timesUsed=8 | conditional raw CAS `timesUsed<maxRedemptions OR unlimited` as row-lock + global enforcement inside the checkout tx; per-customer COUNT re-verified AFTER the lock | **3×201 + 5×409 COUPON_EXHAUSTED; timesUsed=3; oversold=false** |
| Shipping-webhook duplicate DELIVERED | read-then-skip window: double ShipmentEvent/deliveredAt writes + duplicated delivered transition/side-effects | terminal claim = the conditional updateMany itself; order transition = CAS with side-effects on the winner only | Smoke Phase 4 duplicate-delivery + deliveredAt-not-reset checks PASS |

### D.3 Webhook authentication & replay (audited, unchanged)

Curlec: raw-body HMAC (constant-time), fail-closed secret, Stage-B evidence, claim-first Serializable idempotency; the documented honest gap (events without `created_at` → vacuous window) remains covered by claim-first + dedupKeys. EasyParcel: HMAC over derived fields + ±10 min window + additive provider token; delivery re-verified against provider tracking (Stage B). Resend: proper event-id dedup table. No invented schemes; nothing weakened.

### D.4 Financial regression results

`smoke-payment-flow` 71/71 (incl. T1 exactly-once, replay ⇒ zero new journals, amounts exact, ledger invariants 0 drift, anti-double-pay, withdrawal guards); `exploit-payment-routing` 27/27 rejected; `rrc-exploit-regression` 22/22. RRC protections all intact — the change set deliberately did not touch any financial authority path except to ADD database-enforced serialisation points.

---

## E. Infrastructure Readiness

### E.1 Multi-instance readiness (honest status: NOT READY — by design, documented everywhere)

Single-process scope is explicit in every gate/limiter; the prerequisites list for horizontal scaling is unchanged: shared admission control, shared rate-limit store (`RedisRateLimitStore` exists, needs staging proof), Socket.IO adapter, connection-budget arithmetic (2 instances × 6 = 12 < server 60 ✓, but pooler session ceiling then binds). No load balancer placed in front of one server (§10.2 honoured).

### E.2 Worker/scheduler/Socket.IO

Verified unchanged in role: scheduler drives the app's cron routes (zero DB connections of its own); chat hub authenticates via app HTTP and holds no DB connections; outbound webhook delivery bounded (8 attempts, 60 s claim spacing, 10 s per-hop timeout). Email: inline send with 8 s timeout + typed rate-limit errors — queue-worthy only when measured volume exists (deferred with evidence).

### E.3 Autoscaling / IaC / campaign plan

No multi-server IaC justified yet (one webhost). Campaign procedure = runbook §7 (Waiting Room thresholds from measured capacity, activation criteria) + the existing gates' shed paths; the ten-step campaign playbook arrives with Part 3's capacity measurements on the real host. No instances to terminate mid-financial-operation (single host; deploys wait for quiescence per the Update Center's existing discipline).

---

## F. Proof and Change Register

Thirteen verified changes (P2-CHG-A1…E1) + one evidence-based rejection (P2-CHG-F: Redis) — full per-change evidence, before/after metrics, integrity results, cost impact and rollback notes in `reports/NOMOFEE-OPTIMIZATION-CHANGE-REGISTER.md` (Part 2 section). Raw JSON evidence in `performance/p2/`. Lint clean; `tsc` (CI scope) clean; browser end-to-end on the rebuilt preview: homepage + catalogue + PDP render with real data, zero console errors, responsive layout verified, sticky-footer pattern intact (`flex-1 flex flex-col min-h-screen` root; long pages push the footer naturally).

**Regressions/reversions: none.** Deferred (with evidence + trigger): checkout-tx P2034 retry loop; AnalyticsEvent index; search strategy; staging-schema drop; `idle_in_transaction_session_timeout` recommendation — all Part 1 carry-overs, untouched.

**Outstanding risks discovered (registered, not introduced here):** (1) standalone preview serves only build-time public assets — runtime `/uploads` writes 404 until rebuild (production answer: R2 mode / UPLOADS_DIR + proxy alias, both already designed in the storage seam); (2) stale-prisma-client anomaly (node_modules client lagged schema; regenerated — fresh builds are the standing prevention).

**Safe operating envelope (this environment, measured):** ≤16 concurrent checkout creates (100% success, ≤5.5 s); ≤10 concurrent first-time webhook deliveries (100% processed, ≤16 s, pool protected); public catalogue bursts fully collapsed by single-flight; provider calls bounded at 10/15 s. Everything beyond: clean retryable sheds. Production capacity numbers await Part 3 on real infrastructure.
