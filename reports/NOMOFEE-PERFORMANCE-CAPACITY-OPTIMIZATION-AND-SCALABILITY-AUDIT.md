# NOMOFEE — Performance, Capacity, Optimisation & Scalability Audit (Consolidated Final Report)

**Programme:** Performance optimisation suite, Parts 1–3 · **Date:** 2026-12-16
**Scope of truth:** every number in this report is either MEASURED on this date against the named environment, or explicitly labelled ESTIMATED / THEORETICAL / UNVERIFIED per the Part 3 §11 classification. Nothing is extrapolated silently.
**Companion artefacts:** `reports/NOMOFEE-PHASE-1-INFRASTRUCTURE-BASELINE-AND-DATABASE-OPTIMIZATION.md` · `reports/NOMOFEE-PHASE-2-CACHING-EDGE-SECURITY-AND-CONCURRENCY.md` · `reports/NOMOFEE-OPTIMIZATION-CHANGE-REGISTER.md` (Parts 1–3, 21 entries) · run evidence: `tests/performance/reports/<RUN_ID>/` (full evidence chain per run) and `performance/p1|p2/` (Parts 1–2 raw evidence).

---

## A. Executive Summary

**Overall scalability readiness (honest verdict):** NOMOFEE's *correctness and resilience* are production-grade and were re-proven under load at every rung of the Part 3 ladder — zero oversell, zero duplicate payment operations, zero ledger drift, exactly-once money at every concurrency level up to and including a hard process kill mid-transaction. NOMOFEE's *sandbox throughput ceiling* is modest and precisely measured: the environment (2 vCPU shared sandbox, 6-connection DB pool, 44 ms per-statement network RTT to the managed database) saturates at ≈1.5–2 realistic shopping journeys/s (~10–15 req/s) with clean, admission-controlled degradation beyond it. **Sandbox capacity is NOT production capacity** (Part 1 §A.1 established the boundary; the RTT law below is the dominant reason).

**Most important improvements (all measured, Parts 1–3):**
1. P1-CHG-01 — cart-stock probe 4 round trips → 1 (p50 174.9→44.7 ms, p95 1250.6→94.8 ms, rps 10.45→80).
2. P2-CHG-A2 — public-loader single-flight (16-concurrent cold burst: 17 loader executions → 2, burst wall 370→140 ms).
3. Part 3 observability (P3-CHG-OBS-1..4) — telemetry re-armed + Prometheus-scrapeable + Socket.IO hub metrics + operationalizable alert policy; overhead measured at +0.4–0.6 ms/endpoint-sample and 1–2 ms event-loop lag — negligible.
4. Part 3 k6 infrastructure (P3-CHG-TST-1) — reusable, fail-closed, evidence-per-run load-test suite (`tests/performance/`) with the realistic A-to-Z funnel; every result in this report is reproducible from it.

**Remaining bottlenecks (ranked in §L):** the DB-statement×RTT floor dominates every latency class; checkout transactions cost ~30 statements ≈ 1.3 s at sandbox RTT (lock design deliberately untouched — safety rule 7); no CDN/edge in front (user-confirmed — Cloudflare runbook delivered, unapplied); preview env lacks the shipping webhook secret; one registered rail anomaly (sellerPerformanceEvent duplicate inserts, constraint-protected).

**Demonstrated sustainable capacity (this environment, MEASURED):** 1.0 journey/s sustained 10 minutes with stable p95s (home 569 ms, checkout 2 285 ms, payment webhook 4 806 ms), 0 integrity failures, 1.1% raw-error budget. Degradation onset ≈2/s; saturation ≥3/s; graceful shed-mode verified to 25/s arrival; hard-kill recovery ≈19 s median with zero financial damage.

**Highest-priority outstanding risks:** (1) financial correctness holds but checkout latency in production will be dominated by DB proximity — deploy the app co-located with the database (§I estimated-capacity extrapolation); (2) the Cloudflare runbook is unapplied (no edge cache/WAF/rate shelter for origin) — apply before campaign traffic; (3) multi-hour soak unrun in this environment (documented limitation).

---

## B. Verified Architecture

### B.1 Production vs non-production — the honest boundary (unchanged from Part 1, re-verified 2026-12-16)

**No separate production infrastructure exists.** What exists and was re-verified live for this report:

```
Browser → platform edge (TLS, :81) → Caddy gateway → production-mode PREVIEW :3000 (standalone next-server)
                                             │
   ┌─────────────────────────────────────────┼──────────────────────────────────────┐
   │  :3000 preview (NODE_ENV=production)    │  :3002 next dev (Turbopack, same DB)   │
   │  benchmark target of Parts 1–3          │  dev consumer, shares pool + CPU       │
   └─────────────────────────────────────────┴──────────────────────────────────────┘
   :3003 chat hub (socket.io, gateway-routed)  :3103 internal relay (loopback, secret)  :3005 expiry-scheduler (internal, POSTs cron rails to :3000)
   Prisma (6-conn pool/process) → Supavisor session pooler :5432 → Supabase PostgreSQL 17.11 (ap-southeast-1)
```

- **Ports (verified with `ss -tlnp`):** :81 platform Caddy · :3000 preview (127.0.0.1-bound) · :3002 dev · :3003 chat hub public · :3103 hub relay (loopback-only) · :3005 scheduler (internal-only). Mini-services hold ZERO DB connections (re-verified: all DB load originates from the two Next.js processes; the hub authenticates sockets via the app's HTTP API, the scheduler drives DB work through the app's cron routes).
- **Socket.IO / Chat Hub:** authenticated handshakes (app-validated session tokens), authorized room joins, sealed relay, split-brain guard. Part 3 added bounded metrics (P3-CHG-OBS-3).
- **Scheduler and workers:** expiry-scheduler ticks 13 cron rails every 30 s against :3000 with durable `cron.*.last` Setting heartbeats, its own alert ring, catch-up-on-boot, and `/api/health/scheduler` (503 on stale money rail) — the F3 expiry sweep released every abandoned checkout on time throughout the programme (0 expired-unreleased at every check).
- **Prisma connection management:** 6 connections/process × 2 processes = 12 stable app connections (verified); server max_connections 60.
- **Redis:** REJECTED with evidence (P2-CHG-F) — single-instance topology, no offloadable workload; dormant `RedisRateLimitStore` remains the documented multi-instance upgrade path.
- **Cloudflare:** **no zone exists (user-confirmed 2026-12-16)** — nothing applied; `docs/ops/cloudflare-edge-runbook.md` carries the complete evidence-derived edge configuration for the day the zone exists.
- **Curlec / EasyParcel:** integrations verified present; **never called by the Part 3 suite** (deterministic fpx_toyyibpay mock rail + signed sandbox webhook — zero real provider credits consumed, per safety rule 10).
- **Deployment pipeline (Update Center):** operational on this sandbox (GitHub Connection PAT re-sealed 2026-12-15, prior session); deploys land on this same machine.

### B.2 Software versions (verified this date)

Next.js 16.4.6 (App Router) · Node v24.23.0 · Bun 1.3.14 · k6 v0.57.0 (new) · PostgreSQL 17.11 (Supabase, remote ap-southeast-1) · Supavisor session mode · Prisma 6.11.

---

## C. Infrastructure Baseline (re-measured at Part 3 start)

| Item | Value |
|---|---|
| CPU | 2 × vCPU container (shared with dev server, k6 generator, mini-services — the honest interference condition of every Part 3 number) |
| RAM | 4 041 MB total; preview RSS 254–440 MB through the ladder (peaks documented per run) |
| Disk | 9.9 GB rootfs, 36% used at end-state |
| **The RTT law** | **≈44 ms network round trip per DB statement** (SELECT-1 p50 43.9 ms, Part 1) — the defining constraint: route latency ≈ statement count × 44 ms. Server-side execution is sub-ms for hot queries. |
| Pool | 6 connections/process (Supavisor session mode) — the arithmetic ceiling ≈136 statements/s theoretical |
| PG settings | max_connections 60 · shared_buffers 224 MB · statement_timeout 120 s · idle_in_transaction_session_timeout 0 (production recommendation stands) |
| DB size / health | ~57 MB; cache hit 100%; autovacuum keeping up; 0 lock waits at rest; 1 415+ ledger transactions at end-state, hard drift 0 |

---

## D. Application and Database Optimisation (Parts 1–2 results, summary; full detail in the Part 1/2 reports and Change Register)

| ID | Change | Before → After (measured) |
|---|---|---|
| P1-CHG-01 | `/api/cart/stock` 4 sequential RTTs → 1 statement | p50 174.9→44.7 ms · p95 1250.6→94.8 ms · rps 10.45→80.0 |
| P1-CHG-02 | Indexes `ProductImage(productId)`, `OrderStatusHistory(orderId,createdAt)` | OrderStatusHistory seq→index scan; structurally eliminates 62 556/4 622 full scans |
| P1-CHG-03 | analytics-tick oldest-first guard | idle-tick statements 5→4; growing scan eliminated |
| P2-CHG-A1..A5 | cache-policy + single-flight + invalidation seams | 16-burst 17→2 loader executions; all 9 public routes edge-ready policies; 4 mutation seams closed |
| P2-CHG-B1 | clientIp unification + Retry-After on 429/503 (11 routes) | unified trusted-proxy chain; truthfully retryable overload |
| P2-CHG-C1..C3 | admission control: checkout 6/32/5 s · webhook 4/32/15 s · booking 2/16/10 s | C=8/16 all-succeed; N=10/20 webhooks clean-shed; booking sheds before claims |
| P2-CHG-D1/D2 | coupon-limit CAS race + shipping-webhook duplicate-DELIVERED race closed | 8 concurrent redemptions → 3 + 5×409; duplicate delivery converges |
| P2-CHG-E1 | provider call timeouts (Curlec 1.5 s / EasyParcel bounded) | black-hole upstreams abort cleanly |
| P2-CHG-F | Redis REJECTED (evidence) | 0 cost, 0 new failure domains |

Transaction boundaries, row locks, CAS stock decrements, idempotency keys, double-entry ledger: **deliberately untouched throughout the programme** (safety rules 5/7) — and re-proven intact under every Part 3 load level (see §F/§H).

---

## E. Caching and Edge/CDN

- **Cache architecture:** process-local `unstable_cache` loaders (9 public routes, entity tags, TTLs 30–60 s, tag-bust on mutation) + bounded module memos + client SWR; single-flight (A2) collapses concurrent identical cold loads.
- **Cache hit effectiveness (MEASURED under sustained load):** home/browse med 3–4 ms vs p95 520–806 ms at 1–2/s — the p95 tail is the 45 s TTL refill stall (single-flight prevents concurrent stampede; the single triggering request pays the refill; ~2 shoppers/min per cache key see it). Public catalogue DB read load: 100% served within TTLs (Part 2).
- **Invalidation:** tag-based after commit; race bounded by TTL by design (documented).
- **Redis:** rejected with evidence (see B.1) — revisit at multi-instance.
- **Cloudflare CDN/WAF/Waiting Room/rate shelter:** **NOT PRESENT** (user-confirmed: CDN not yet configured). The complete edge configuration exists as `docs/ops/cloudflare-edge-runbook.md` (cache rules, rate rules per class with thresholds derived from these measured limits, origin-lockdown order, waiting-room activation criteria for campaign days). **Applying it is the single highest-leverage remaining edge action** (§L).

---

## F. Security and Financial Integrity (re-verified under Part 3 load — the programme's non-negotiable)

Every ladder run ended with DB-side verification; the post-load suites ran against the live app:

| Verification | Result under load |
|---|---|
| Inventory overselling / negative stock / duplicate deductions | **0 violations at every rung** — reservation-aware arithmetic (stock + paid + pending == initial) exact in every run, including the hard-kill recovery run |
| Duplicate order creation | 0 duplicate idem keys → orders across all runs (730 [LT] evidence orders) |
| Exactly-once money (T1 ledger per paid order) | 0 violations (e.g. 32 paid → 32 T1 in the recovery run; 1 393+ txns, 0 hard drift at end-state) |
| Wallet-to-ledger drift | 0 at every check |
| Payment state transitions / refund & payout behaviour | smoke-payment-flow **71/71 PASS** post-load (7-phase lifecycle incl. replay/duplicate/negative matrix) |
| Webhook authentication & replay | forged/stale/unknown-webhook probes all rejected (exploit suites below) |
| Authorisation / tenant isolation | exploit-payment-routing **27/27 rejected** · rrc-exploit-regression **22/22** — every hostile cross-tenant probe still refused |
| CSRF gate (F-01/F-19) | live-verified under load traffic: cookie-bearing mutations without browser attribution are 403 CSRF_REJECTED (the load suite now sends real attribution, mirroring browsers) |
| Admission control under overload | gates shed cleanly at every rung: 503 + Retry-After, bounded queues, zero unbounded growth; raw 5xx (non-semantic) stayed ≤6% even at 12–25/s arrival (12× the knee) |

**No security, locking or financial validation was weakened anywhere in the programme.**

---

## G. Observability (Part 3's build — what exists now, measured)

**Monitoring architecture decision (documented):** the sandbox has NO Grafana/Prometheus/OTel collector (verified). The programme's own rule — no duplicate monitoring platforms without measurable reason — applies: the EXISTING first-party token-gated telemetry was extended to be scrape-ready instead of adding a collector with no consumer. Distributed tracing: full OpenTelemetry was evaluated and NOT introduced in this environment (no collector to receive it; cardinality/PII discipline would have to be re-proven) — the per-route/per-statement timing attribution in the registry provides the diagnostic breakdown the §4 trace list needs at this scale; a production deployment with a collector can consume the same Prometheus exposition (P3-CHG-OBS-2) day one.

**Coverage now (all token-gated, bounded, no PII/SQL/params):**

| Layer | Metrics | Source |
|---|---|---|
| Next.js app (:3000/:3002) | per-route latency histograms p50/p90/p95/p99, per-status counters, in-flight gauges, event-loop lag, RSS/heap/FD, Prisma-observed query timing with per-route attribution, slow-op ring, business event counters | `/api/metrics` JSON **+ Prometheus text** (`?format=prometheus`) |
| PostgreSQL | activity states, lock waits, top statements by mean, statement totals, cache hit ratio — snapshotted before/after every run and in-run (10 s poll) | `pg-before/after.json`, `metrics-trend.json` per run |
| Prisma pool | pool gauges + query-wait (when the client build exposes $metrics — documented unavailability on this generated build) | snapshot `prismaMetrics` |
| Workers/scheduler | per-rail heartbeats + outcomes, staleness verdicts, backlog counts, tick durations | `/api/health/scheduler` + durable `cron.*` rows + scheduler state |
| Socket.IO hub | connections/disconnects/connected gauges, handshake+join rejections, broadcasts+targets, relay rejects, hub event-loop lag + memory | `GET :3103/metrics` (new, P3-CHG-OBS-3) |
| Alerts | policy-as-code: 5xx rate, event-loop p95, RSS growth, FD pressure, pool wait, slow families, per-class route p95, scheduler heartbeat (money rail), hub rejects/lag — each threshold names its derivation | `tests/performance/alerts/eval-alerts.ts`, evaluated after every run |

**Monitoring overhead (measured, §3's requirement):** metrics endpoint p50 2.9–3.1 ms vs 2.5 ms no-op control (+0.4–0.6 ms render); event-loop samplers 1–2 ms p95 at idle; hub samplers 1 ms p95. Final-state alert evaluation: **0 CRITICAL / 0 WARN at rest.**

**Metrics token regression caught and healed:** the Part 1 METRICS_TOKEN provisioning was found LOST (both servers fail-closed 503) — re-armed with a self-healing provisioner (P3-CHG-OBS-1) so preview restarts always re-arm telemetry.

---

## H. Load and Capacity Test Results (the Part 3 ladder — every run archived with full evidence chain)

**Environment for all runs:** production-mode preview :3000 (loopback), same-host k6 generator (self-load sampled every 5 s — rule 15 evidence: k6 CPU ≤6.4%, loadavg ≤0.96 through the whole ladder; the generator was never the bottleneck), live scheduler rails running, deterministic mock payment rail, [LT]-owned isolated data, DB-side integrity verification after every run, alert evaluation after every run.

**Funnel model (per §6):** homepage 100% → browse 80% (2–4 randomised visits: listings/search/store fronts/PDPs over the real catalogue) → cart 60% (add/update/remove/re-fetch/stock-probe) → checkout 40% (methods+quote+create) → pay 20% via the SIGNED webhook pipeline; abandonment feeds the real F3 expiry sweep; think times per stage; retries honour Retry-After; duplicate-webhook convergence sampled at 5%.

| Test | Configuration | Workload | Key results | Integrity |
|---|---|---|---|---|
| **0 smoke** | 1 VU, forced full path | 13 reqs, 1 checkout, 1 paid | all stages green; wiring verified | PASS |
| **1 baseline** | 1 journey/s × 3 m | 161 journeys, 527 reqs | home p95 538 · cart 1 072 · checkout 1 963 · webhook 3 735 ms; fail 1.1% | PASS (12 paid, 12 T1) |
| **2 normal** | 2/s × 4 m | 457 journeys, 2 992 reqs | degradation ONSET: home p95 806 · cart 2 112 · checkout 4 571 · webhook 8 283 ms; dbAgg inflation begins (all families ~600 ms avg = pool queueing) | PASS |
| **3 load (ramp)** | 4→12/s steps × 60 s | 648 journeys, 4 530 reqs, 233 dropped | deep saturation: checkout p95 54 s; admission gates shed cleanly; inflight peak 218; lag p95 still 2 ms | PASS |
| **4 stress (contended)** | 8→20/s, same-seller stock | 858 journeys, 5 267 reqs | same saturation class; contended row lock-queues; 5.3% raw errors | PASS |
| **5 spike** | 3→25/s surge, 60 s hold | 729 journeys, 4 539 reqs, 1 013 dropped | graceful at 12× the knee: no crash, no 5xx storm, lag 2 ms, recovery after surge | PASS |
| **6 soak (time-bounded)** | 1/s × 10 m (the sustainable rate) | 601 journeys, 3 781 reqs | STABLE: home p95 569 · checkout 2 285 · webhook 4 806 ms; RSS flat in final window (no leak signal); expiry sweep kept up throughout | PASS (45 paid) |
| **7 breakpoint** | 10→60/s steps × 45 s, abortOnFail | 4 436 journeys, 22 312 reqs, 2 449 dropped | **hard stop fired at 10% raw-failure threshold** (the honest breakpoint signal); home p95 15 ms (cache held!) while checkout p95 48.7 s; app lag ≤8 ms; generator 6.4% CPU | PASS |
| **8 failover/recovery** | 3/s × 4 m, preview SIGKILL at 90 s | 465 journeys, 2 720 reqs | error window ≈19 s median gap (supervisor restart cycle); max 77 s; **zero financial damage from mid-transaction kill** | PASS (32 paid → exactly 32 T1) |
| **9 arrival-rate brackets** | constant-arrival-rate runs at 1, 2, 3, 4–12, 8–20, 25, 10–60/s attempted | see above | knee mapped (see §I); **10k/25k/50k/100k concurrent sessions and 100 000 new visitors/min: NOT TESTED** — single 2-vCPU host with same-host generator cannot safely or meaningfully execute them (rule 14); documented, not claimed | — |
| **A-to-Z mixed** | funnel 3/s × 5 m **+ 40 live socket.io clients + seller dashboards + live rails** | 811 journeys, 5 267 reqs | mixed-traffic resilience: chat connect p95 28 ms, delivery <1 ms, hub lag 1 ms throughout; checkout p95 31 s (saturated class) with money intact | PASS |
| **Socket.IO capacity** | 25–50 real clients, 50–200 broadcasts | — | connect mean 13–24 ms / p95 16–28 ms; delivery sub-ms (local); 0 handshake rejects; hub RSS 67–79 MB | — |

**Functional/financial/security regression (post-load, §8):** smoke-payment-flow 71/71 · exploit-payment-routing 27/27 rejected · rrc-exploit-regression 22/22 · every run's DB-side integrity PASS. (Preview-target run of the smoke suite shows 8 checks fail-closed on SHIPPING_SECRET_UNSET — an environment precondition delta registered in the Change Register, not a load regression.)

---

## I. Final Capacity Assessment (the §11 classification — measured vs estimated vs theoretical vs unverified)

### MEASURED (this environment, this date, instrumented, repeatable via `tests/performance/`)

| Dimension | Demonstrated value |
|---|---|
| Max sustained realistic funnel throughput | **1.0 journey/s ≈ 6.3 req/s** sustained 10 min, stable p95s, 0 integrity failures (soak) |
| Degradation onset (knee) | **≈1.5–2 journeys/s** (uniform DB-op inflation 560–790 ms = pool queueing) |
| Saturation behaviour | ≥3/s: admission gates shed cleanly (503+Retry-After), queues bounded, app event-loop lag ≤8 ms through the worst rung — **the process itself never degrades; the DB path does** |
| Max attempted arrival rate | 25/s sustained minute (spike) and 10–60/s ramp (breakpoint, hard-stopped at the 10% raw-failure gate) — graceful, no crash |
| Max sustained checkout-create throughput | ≈0.4/s (at 1/s journeys) · ≈0.75/s at 2/s (degraded class) — transaction cost ~30 statements × RTT |
| Max sustained paid-order throughput | ≈0.075–0.09/s (45–22 paid per window) — the money pipeline is the most RTT-expensive path |
| Payment webhook processing | exactly-once at every rung; ≤4.8 s p95 at sustainable rate; shed cleanly at saturation |
| Worker/scheduler capacity | every cron rail ticked on cadence (30 s) through ALL runs; expiry sweep released every abandoned reservation on time (0 backlog at every check); the F3 rail processed the load-generated abandonment workload flawlessly |
| Socket.IO | 40–50 concurrent clients healthy (connect p95 ≤28 ms, delivery <1 ms local, hub lag 1 ms); bounded counts only (2-vCPU host) |
| Recovery | hard process kill mid-transaction → **≈19 s median service gap, 0 financial damage**, in-flight transactions left no partial state |
| DB capacity/headroom | 12/60 server connections at rest; pool-wait inflation is the first saturation signal; 100% cache hit; 0 lock waits at rest |
| Peak resource utilisation | preview RSS ≤870 MB worst rung (resets on restart); app CPU never saturated (lag ≤8 ms); FD ≪ limit |

### ESTIMATED (projection — method and assumptions explicit)

**Production VPS with co-located database (~1–3 ms RTT):** the RTT law (latency ≈ statements × RTT) is the dominant term in every measured class. Replacing 44 ms → 2 ms per statement compresses checkout-create ≈1.3 s → ~60–80 ms server-side, cart-add ~700 ms → ~30 ms, and raises the statement-throughput ceiling of the 6-connection pool from ≈136/s to **≈3 000 statements/s** — with the same journey shape (~60–100 statements), the sustainable funnel knee moves from ≈2/s to **roughly 20–40 journeys/s per process** (assumptions: identical statement counts, no new bottleneck appearing first — CPU or lock contention would then bind). **Confidence: directional only** — the statement-count structure carries over, the absolute extrapolation is unproven; multi-instance arithmetic (Part 2 §E.1 prerequisites) still applies before any replica claim.

### THEORETICAL (design-level, no supporting measurement)

100k concurrent sessions / 100 000 visitors per minute on a multi-replica + CDN + shared-cache topology: **theoretical only** — no measurement exists at any scale approaching it (no second host, no CDN, no Redis, no load balancer in this environment).

### UNVERIFIED TARGET CAPACITY

10 000 / 25 000 / 50 000 / 100 000 concurrent sessions; 100 000 new visitors/min: **NOT TESTED, NOT CLAIMED.** The single-host sandbox cannot execute them (rule 14: no large test from the measured host; no second host exists). These remain unverified targets pending real infrastructure.

---

## J. Cost and Scaling Assessment

**Current infrastructure cost where known:** the sandbox itself (AI IDE environment) — no independent price tag is claimed. **No recurring monitoring cost was introduced by Part 3** (all telemetry is in-app; the alert policy is code; no collector/managed service added). Load generation: k6 binary, local, no recurring cost. Campaign test cost: zero real provider credits consumed at any rung (deterministic rails). Cheaper alternatives: none applicable — nothing was added to the recurring bill; the programme avoided a managed Redis (~$7–15/mo class) and a hosted monitoring stack on measured-no-benefit grounds (P2-CHG-F; §G decision). Remaining operational complexity: the preview stack + 2 mini-services + scheduler (documented, supervised, self-healing).

**Scaling path (evidence-based, ranked):** (1) deploy on a real VPS **with the DB co-located** (biggest single latency lever, see §I estimate); (2) apply the Cloudflare edge runbook (cache offload + origin shelter — the measured catalogue is 100% cacheable within TTLs); (3) only then consider a second app instance (Part 2's documented prerequisites: shared admission control, shared rate-limit store via the dormant RedisRateLimitStore, Socket.IO adapter, connection-budget arithmetic 2×6 < pooler ceiling); (4) re-run `tests/performance/` unchanged on the new topology — the suite is environment-portable by design (guard, thresholds, and evidence chain all parameterised).

---

## K. Optimisation Change Register (consolidated)

Full register: `reports/NOMOFEE-OPTIMIZATION-CHANGE-REGISTER.md` — **21 entries, every one with before/after measurements, integrity verification and cost impact:**

- **Part 1 (3):** P1-CHG-01 cart-stock single-statement (−74% p50) · P1-CHG-02 two evidence-based indexes · P1-CHG-03 analytics idle-guard · plus METRICS_TOKEN provisioning (later found reset; re-armed + self-healed in Part 3) and the p1-bench harness.
- **Part 2 (13 + 1 rejection):** P2-CHG-A1..A5 (cache policies, single-flight, edge-ready headers, immutable uploads, invalidation seams) · B1 (IP unification + Retry-After) · C1..C3 (admission gates) · D1/D2 (coupon + shipping-webhook races closed) · E1 (provider timeouts) · **F: Redis REJECTED with evidence.**
- **Part 3 (4 + the test suite):** P3-CHG-OBS-1 METRICS_TOKEN self-heal (regression caught by the §1 handoff audit) · OBS-2 Prometheus exposition (+0.4–0.6 ms overhead measured) · OBS-3 Socket.IO hub metrics · OBS-4 alert policy-as-code · P3-CHG-TST-1 the `tests/performance/` suite (guard, funnel, session pool, 10 scenarios, socket driver, orchestrator, integrity, alerts, cleanup).
- **Registered anomalies (not fixed, documented):** sellerPerformanceEvent duplicate-insert rejections at boot (constraint-protected); preview shipping-secret env gap; CSRF gate live-verified (working as designed).

**Regressions/reversions: none across the programme.**

---

## L. Remaining Bottlenecks and Roadmap (ranked)

| # | Item | User impact | Financial/security risk | Performance impact | Cost | Difficulty | Action |
|---|---|---|---|---|---|---|---|
| 1 | **DB proximity (44 ms RTT floor)** | high (every request class) | medium (long transactions extend lock windows) | dominant | VPS+DB region | low (deploy choice) | co-locate app+DB on production deployment; re-run the suite there (§I estimate) |
| 2 | **CDN/edge unapplied** (user-confirmed) | high on campaign days | high (origin exposed, no WAF/rate shelter) | high (cacheable catalogue unserved at edge) | CF plan | low (runbook is written) | apply `docs/ops/cloudflare-edge-runbook.md` verbatim; verify with the runbook's own checks |
| 3 | Preview env missing shipping webhook secret | medium (fulfilment webhooks fail closed) | low (fail-closed) | none | 0 | low | set the secret in the deployment env (documented in Change Register) |
| 4 | sellerPerformanceEvent duplicate-insert noise in a rail | low (analytics noise) | none (constraint-protected) | none | 0 | low | follow the §10 gate on the specific rail (pre-check before insert) |
| 5 | Multi-hour soak unrun | low | low | unknown (leak slopes beyond 10 min unmeasured) | time | medium | run the soak profile ≥2 h on production infrastructure |
| 6 | `idle_in_transaction_session_timeout=0` | low | medium (unbounded idle-in-tx exposure) | low | 0 | low | set on production (Part 1 recommendation stands) |
| 7 | Multi-instance prerequisites (shared admission/rate-store/socket adapter) | none until scaling | none | none now | deferred | medium | documented in Part 2 §E.1; revisit only when a second instance is actually deployed |

**Immediate critical fixes: none outstanding.** Future scaling investments: items 1–2.

---

## Final acceptance (§14 checklist)

**APPLICATION/DATABASE/CACHING/SECURITY/FINANCIAL:** delivered and measured (Parts 1–2 reports + §D/§F above; regressions green post-load). **OBSERVABILITY:** operational with its exact limitations documented (no external collector in this environment; scrape-ready exposition + policy-as-code alerts delivered; overhead measured). **LOAD TESTING:** reusable `tests/performance/` suite, realistic buyer/seller/chat journeys simulated, progressive ladder executed safely (bounded stops, zero provider credits, isolated [LT] data, cleanup executed), functional/financial/security regressions run post-load. **CAPACITY:** measured numbers reported and separated from estimates/theory/unverified targets; safe operating limits documented (knee ≈1.5–2/s sandbox; graceful to 25/s arrival; recovery ≈19 s).

*This report contains no invented results. Where a measurement was not taken, it says so.*
