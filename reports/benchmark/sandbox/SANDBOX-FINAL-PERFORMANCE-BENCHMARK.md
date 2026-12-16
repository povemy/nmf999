# SANDBOX-FINAL-PERFORMANCE-BENCHMARK
## NOMOFEE — Final Sandbox Performance Benchmark & Capacity Assessment (Principal Summary)

**Programme:** Sandbox Performance Benchmark & Concurrency Stress Test · **Executed:** 2026-12-16, 07:33–09:45 UTC
**Companion reports (A–F):** `reports/benchmark/sandbox/` — Environment Inventory · Database Test-Data Register · Baseline · Concurrent-User · Checkout & Financial Integrity · Saturation & Breakpoint
**Evidence base:** 25+ benchmark-era runs in `tests/performance/reports/<RUN_ID>/` (each: k6 summary, app+pg snapshots, generator self-load, integrity, alerts, run report) + the Part 1–3 programme reports and Change Register as the starting reference.

---

# 1. MEASURED SANDBOX CAPACITY (every number demonstrated on this date, this environment, instrumented)

| Dimension | Demonstrated value | Run evidence |
|---|---|---|
| **Concurrent shoppers (active full A-to-Z sessions, baseline-class service)** | **25 sessions** (checkout p95 2.5 s, 0 errors, money exact) | sandbox-concurrency 07:55 |
| Concurrent shoppers held gracefully (saturation latency, zero money errors) | **100 sessions** (checkout p95 34.5 s; event-loop 2 ms; integrity PASS) | sandbox-concurrency 08:03 |
| **Sustainable arrival rate (new-visitor journeys/s)** | **1–2/s baseline-class; 1/s sustainable 15 min** (checkout p95 2 275 ms, 69 paid, exact-once) | soak 08:53 |
| Degradation onset / knee | ≈2 arrivals/s; 25–50 concurrent sessions | arrival 08:06 + concurrency ladder |
| **Requests/s sustained** | ≈6.3 req/s at 1 journey/s sustained (5 704 reqs / 15 min) — aggregate up to ≈25–40/s served at saturation latency | soak + brackets |
| Catalogue browsing | 10 sessions/s browsing with **cached p95 ≤7 ms** (search family the 12.5-s limiter) | catalogue-pressure 08:23 |
| Cart operations | add/update/remove mixed class p95 1.1 s at baseline; ≈0.6 cart-ops/s sustained | baseline + funnel runs |
| Checkout creations | ≈0.12/s sustained at 1/s journeys (142 creates / 15 min soak) | soak |
| Paid orders (money pipeline) | ≈0.077/s sustained (69 paid / 15 min), exactly-once T1 every one | soak |
| Payment webhook processing | p95 4.3 s sustainable class; duplicate/out-of-order convergence 100% | soak + TEST 8 |
| Seller activity | 6 concurrent seller sessions (p95 1.1 s) + 4 [LT] mutations clean | seller-workload 08:46 |
| Workers/scheduler | every cron rail on 30 s cadence through ALL runs; expiry backlog →0 after every saturation run; 0 stale money rails | scheduler.json per run |
| **Socket.IO** | **80 concurrent real clients: connect p95 44 ms, delivery 1 ms, hub lag 1 ms, 0 rejects, hub RSS 61 MB** (40/60/80 brackets) | sio-bench 1–4 |
| Recovery | hard-kill mid-traffic → **20 s outage, zero financial damage, exact post-kill stock arithmetic** | recovery 09:24 |
| Inventory contention | 10-unit flash sale × 50 buyers → exactly 10 committed, 40 correctly rejected, **0 oversell** | flash-sale 08:26/08:28 |
| Financial integrity | **0 violations across every single run** (oversell/idem/T1/ledger/wallet) | integrity.json ×25 |

# 2. The 16-question engineering conclusion (§12 of the programme)

1. **Maximum concurrency demonstrated:** 100 concurrent active sessions (graceful saturation); 25 concurrent sessions with baseline-class service. (100k/10k sessions: NOT TESTED — §5 below.)
2. **p95 materially deteriorates at:** between 25 and 50 concurrent sessions (checkout p95 2.5 s → 9.2 s), i.e. ≈2–2.7 journeys/s.
3. **Database connection acquisition becomes problematic at:** ≥5 arrivals/s — pool queueing inflates every DB-op family (dbAgg ≈560–790 ms); the 6-connection pool at 44 ms RTT is the arithmetic ceiling (~136 statements/s).
4. **First bottleneck: the DB path, not the app.** PostgreSQL server itself (CPU, cache, locks) never saturated — the WAN RTT × pool arithmetic is the limiter. The Node process stayed at ≤2 ms event-loop lag through every rung including 100 VUs.
5. **Prisma/Supavisor latency contribution:** dominant — every statement pays ≈44 ms (session-mode pooler to ap-southeast-1); checkout ≈30 statements ≈ 1.3 s floor at baseline.
6. **Worker queues:** never accumulated (expiry backlog returned to 0 after every run; 0 stale rails at every scheduler check).
7. **Socket.IO:** no event-loop or memory pressure up to 80 real clients (hub lag 1 ms, RSS 61 MB).
8. **HTTP 5xx:** zero at ≤25 VUs and every baseline/catalogue/seller/soak run; ≤1.7% raw in the 100-VU deep-saturation bracket; ≤5.3% at 10–20/s attempted arrivals (semantic 503/409 dominate — by design).
9. **Duplicated transactions/financial operations:** ZERO at every rung — idempotency (incl. the two race fixes BENCH-B1/B2 proven before/after), duplicate webhooks converge, out-of-order callbacks handled, T1 exactly-once.
10. **Inventory under simultaneous purchase:** exact — stock + paid + pending == initial held in every flash-sale and funnel run (50 buyers vs 10 units: 10 committed).
11. **Generator bottleneck:** never (k6 ≤5.7% CPU, loadavg ≤0.87 through the whole ladder; socket driver bounded). All numbers are nevertheless co-located-class (documented limitation).
12. **Maximum sustainable throughput (tested workload):** 1 journey/s ≈ 6.3 req/s ≈ 0.12 checkout/s ≈ 0.077 paid-order/s, stable 15 min.
13. **Safe operating range (this sandbox):** ≤2 arrivals/s and ≤25 concurrent active shopper sessions with baseline-class service; burst tolerance to 25/s arrivals (graceful shed + recovery); hard-kill tolerance with 20 s recovery and zero financial damage.
14. **Greatest-improvement optimisations:** (1) DB co-location (RTT 44 ms → 1–3 ms is the single dominant lever — moves the pool's statement ceiling from ≈136/s to ≈3 000/s per process); (2) applying the already-written Cloudflare edge runbook (measured catalogue is 100% cacheable within TTLs — edge serving would take the browse class entirely off the origin); (3) statement-count reduction on the checkout path (each statement removed saves 44 ms per checkout at this RTT). None of these is a code defect — the code held exactly correct at every saturation level.
15. **VPS resources worth evaluating for the next benchmark:** a 4-vCPU/8 GB VPS **with PostgreSQL co-located** (or a Supabase project in the same region as the VPS, RTT ≤2 ms), 2 app processes behind the documented multi-instance prerequisites (Part 2 §E.1), then re-run `tests/performance/` unchanged — the suite is environment-portable by design (guard + thresholds + evidence chain parameterised). Cloudflare (free/pro) for edge cache + WAF + waiting room per the runbook.
16. **What must exist before testing 1 000 / 10 000 / 100 000 concurrent shoppers:** real VPS/DB co-location; Cloudflare edge (the catalogue is measured 100% cacheable — the edge carries browsing, the origin carries transactions); a second app instance with the documented shared admission/rate-store/socket prerequisites; a database tier sized for the connection budget (the current 6-conn pool × 2 processes must scale with instance count against max_connections); an EXTERNAL load generator (rule 14 — never from the measured host); and finally the k6 distributed-run or multi-host harness. Each step must be re-measured with this same evidence-chain suite before any number is claimed.

# 3. ESTIMATED FUTURE CAPACITY (projections — method explicit, NOT measurements)

With a co-located DB (1–3 ms RTT), the SAME journey shape would move checkout ≈1.3 s → ≈60–80 ms and the pool ceiling ≈136 → ≈3 000 statements/s — directionally ≈20–40 journeys/s per process. Directional only (Part 3 §I); multi-instance arithmetic and real VPS hardware re-verify before any claim. At 20–40 journeys/s/process and 2–3 processes behind an edge, 1 000–5 000 concurrent sessions is the next plausible bracket to MEASURE — 10k+ additionally needs the edge tier proven under real traffic shapes.

# 4. NOT YET TESTED (the honest boundary)

Production VPS · Cloudflare/CDN/WAF/Waiting Room · load balancer · second app instance · Redis shared stores · 10 000/25 000/50 000/100 000 concurrent sessions · 100 000 visitors/min · multi-hour soak · real PSP/EasyParcel integration paths (deliberately never called). **No result in this report was simulated or extrapolated from any of these.**

# 5. External run commands (the user's preferred arrangement: local computer → k6 → sandbox)

The full suite is repo-relative and self-contained; run from any machine that can reach the sandbox preview URL (replace `https://PREVIEW-URL` with the actual preview address the platform exposes; the guard requires `TARGET_CONFIRM` + the fingerprint below):

```bash
# One-time
bun scripts/ensure-preview-secrets.ts        # METRICS_TOKEN into .env (already armed this date)
k6 --version                                  # v0.57+ recommended

# Journey ladder (the same evidence chain runs, but generator is now EXTERNAL):
BASE=https://PREVIEW-URL TARGET_CONFIRM=sandbox-preview \
  DB_FINGERPRINT=aa338c2b6272e14c METRICS_TOKEN=<from .env> WEBHOOK_SECRET=<PSP secret from .env> \
  RUN_ID=external-1 FIXTURES=tests/performance/fixtures/fixtures.json \
  k6 run tests/performance/scenarios/sandbox-arrival.js -e RATE=2 -e DURATION=2m30s

# Concurrency stage:
  k6 run tests/performance/scenarios/sandbox-concurrency.js -e VUS=25 -e DURATION=2m30s   # (same env block)

# Full chain (fixtures + snapshots + integrity + report) — run on the sandbox:
  bun tests/performance/run.ts sandbox-arrival --rate 2 --duration 2m30s
```

Note: `TARGET_CONFIRM=sandbox-preview` requires a loopback BASE by construction. For an EXTERNAL generator the app must be exposed through the platform's preview URL — set `TARGET_CONFIRM=dev-sandbox-local` (or `staging` + `DB_FINGERPRINT`) for that target class, and keep the telemetry token so the guard's blind-run refusal stays satisfied. The DB-side verify/cleanup steps (`bun tests/performance/fixtures/verify.ts` / `cleanup.ts`) must run on the sandbox itself (they need DB access).

# 6. Financial correctness & security verdict (re-proven post-benchmark)

smoke-payment-flow **71/71** · exploit-payment-routing **27/27 rejected** · rrc-exploit-regression **22/22** · every run's DB integrity PASS · CSRF/admission/tenant isolation live-verified under load. **The benchmark's own defect findings (BENCH-B1/B2 race responses) were fixed with before/after proof and re-verified.**

# 7. Recommended next benchmark (VPS-based)

1. Provision the VPS + co-located DB (§12 Q15), deploy NOMOFEE (Update Center pipeline exists), apply the Cloudflare runbook, re-arm telemetry, then re-run this EXACT ladder unchanged (the suite ports by design) — the report's §1 table becomes the before/after comparison.
2. Keep this sandbox report as the DEV-BASELINE reference for regression comparison.

# 8. [LT] data retained & cleanup status

Benchmark-era [LT] footprint at completion: **57 [LT] fixture products · 1 126 [LT] shopper accounts · 1 538 sessions · 1 401 [LT] orders (652 paid → exactly-once T1) · 1 991 ledger txns all balanced** — every row greppable by the `lt-` prefix conventions in the Data Register. Cleanup script exists (`tests/performance/fixtures/cleanup.ts`) and is **DRY-RUN ONLY** per the programme's §2.5 — NO cleanup was executed; all [LT] data is retained until the owner explicitly requests removal (the eventual final dev-DB reset). Expiry backlog at completion: 3 pending-abandoned groups draining on cadence.

---
**Final verdict:** the sandbox's measured envelope is **25 concurrent active shoppers / 1–2 arrivals/s at baseline quality** (≈6.3 req/s, checkout p95 ≈2 s, money exactly-once), degrading gracefully and remaining financially perfect up to 100 concurrent sessions and 25/s arrival spikes, recovering from a hard kill in 20 s with zero damage. The bottleneck is environmental (WAN RTT × pool), not application — the application itself never broke, never corrupted money, and never lost inventory under any pressure this benchmark could safely generate on this host.
