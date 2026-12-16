# SANDBOX-BASELINE-BENCHMARK
## NOMOFEE Sandbox Performance Benchmark — Baseline, Catalogue & Idle-Condition Record

**Programme:** Sandbox Performance Benchmark & Concurrency Stress Test · **Date:** 2026-12-16
**Target:** production-mode preview `:3000` (loopback), DB fingerprint `aa338c2b6272e14c`, live scheduler rails, deterministic mock payment rail. Co-located generator (same-host; k6 CPU ≤1.3% in every baseline run — rule 15 evidence in each run folder's `generator-load.json`).
**Evidence:** every number below is from `tests/performance/reports/<RUN_ID>/` (full evidence chain per run).

---

## 1. Idle-condition baseline (TEST 1 preflight, 07:33–07:38 UTC)

| Item | Value |
|---|---|
| Preview RSS | 234–262 MB at rest |
| Event-loop lag p95 | 1 ms |
| App DB connections | 12 idle (2 processes × 6-connection pool) |
| DB total connections | 20/60; 0 lock waits; cache hit 100% |
| Scheduler | all rails fresh (30 s cadence); expiry-sweep verdict `fresh` |
| Telemetry | `/api/metrics` armed (token-verified); hub metrics `:3103` answering |
| HTTP error rate at rest | 0 (totals.errors = 0) |
| Worker queue depth | expiry backlog 0; no rail backlog |

## 2. Wiring baseline — TEST 2 smoke (`smoke-12-16T074313`)

1 VU, forced full A-to-Z journey (home→browse→search→PDP→cart→checkout→pay→webhook): all stages green, 19 requests, 0 failures, 1 paid order + 1 T1 txn, integrity PASS. Single-journey latencies: home 5 ms · search 804 ms · cart ~700 ms · checkout **2.03 s** · webhook **3.57 s** — the RTT law (≈44 ms/statement) governs the transactional classes, unchanged from Part 1–3.

## 3. Load baseline — TEST 3 (`baseline-12-16T074409`, 1 journey/s × 3 min)

| Metric | Value |
|---|---|
| Journeys / requests | 178 / 1 169 (2 dropped iterations) |
| Concurrent active sessions peak | 21 VUs (journeys run 20–40 s incl. think time) |
| http_req_duration | p95 1 176 ms (aggregate) |
| **Per-class p95** | home **534 ms** · browse **366 ms** · search **613 ms** · PDP **808 ms** · store **761 ms** · cart-write **1 072 ms** · checkout-create **1 957 ms** · payment-webhook **4 229 ms** |
| Raw failures | 0 of 1 169 (0.00%) |
| Checkout/paid | 38 creates / 21 paid (≈0.12/s creates sustained) |
| Event-loop lag / RSS | 1 ms p95 / 293 MB |
| Integrity | PASS (oversell 0, idem 0 dup, T1 exactly-once, ledger 0 drift) |
| Alerts | 0 critical / 0 warn |

These latencies are the benchmark's **baseline class** used for the degradation multiplier in the concurrency ladder: degradation = p95 > 3× these values or > 5 s (per §8 stop conditions).

## 4. Catalogue-path baseline — TEST 6 (`catalogue-pressure` 3/s × 3 min, read-only)

| Metric | Value |
|---|---|
| Browsing sessions / requests | 541 / 3 435 (0 dropped) |
| Aggregate p95 | **456 ms** |
| browse (cached listings) | med 2 ms / p95 135 ms |
| search (suggest+results) | med 206 ms / p95 472 ms |
| PDP | med 3 ms(cached)/539 ms(uncached) — p95 639 ms |
| store fronts | med 5 ms / p95 91 ms |
| Integrity | PASS; generator 1.3% CPU |

**The read path is cache-dominated** (`unstable_cache` TTL 30–60 s + single-flight): at 3 page-view journeys/s the catalogue class stays under half a second while the transactional funnel at the SAME arrival rate runs 2–4 s — the checkout/webhook pipeline is the expensive path, browsing is not.

## 5. Prisma/pool/DB behaviour at baseline

- pg_stat_statements calls during baseline run: ≈2 900 statements added (≈16/journey request average); `pg-before/after.json` per run folder.
- Pool: 12/6-per-process connections steady; no `pool wait` inflation at 1/s; dbAgg families ≈40–90 ms avg (sub-100 ms at this rate — inflation begins at the 2/s bracket, see the concurrency report).
- DB CPU/cache: 100% hit ratio maintained throughout; 0 lock waits; statements stay sub-ms server-side (the 44 ms WAN RTT dominates every latency class).

## 6. Socket.IO baseline (hub at rest + Part 3 reference)

Hub metrics at rest: 0 connected clients, lag 1 ms, RSS 67–79 MB. The dedicated capacity measurement runs in TEST 12 (below) with real clients.

---
*Baseline numbers are the comparison anchors for every subsequent stage; nothing above is a capacity claim (capacity conclusions live in the saturation/final reports).*
