# SANDBOX-SATURATION-AND-BREAKPOINT-REPORT
## NOMOFEE Sandbox Performance Benchmark — Saturation Mapping, Breakpoints & Component Attribution

**Programme:** Sandbox Performance Benchmark & Concurrency Stress Test · **Date:** 2026-12-16
**Scope:** this benchmark's executed stages (concurrency ladder, arrival brackets, catalogue pressure, spike, recovery) + the Part 3 breakpoint/stress evidence as cross-reference. All runs archived with full evidence chains.

---

## 1. Which component saturates FIRST — and in what order

**Component order of saturation (measured):**

1. **DB statement throughput through the 6-connection pool at ≈44 ms/statement RTT — the FIRST and dominant limiter.** Evidence chain: dbAgg family inflation begins at 2 arrivals/s (dbAgg ≈560–790 ms = pool queueing) while the app process itself remains healthy at every stage (event-loop lag p95 ≤2 ms in every single benchmark run, incl. the 20/s bracket; RSS ≤633 MB peak; CPU never saturated — loadavg ≤0.87 on the shared 2-vCPU host).
2. **The uncached read classes (search family) — second**, under pure browsing pressure (p95 12.5 s at 10/s browsing while cached classes stay at 7 ms).
3. **The payment-webhook class — the latency breakpoint** (at 10 arrivals/s its p95 exceeds the 60 s client timeout).
4. **Admission gates engage** (checkout 6-inflight/32-waiting/5 s) at ≥5 arrivals/s — by design they shed cleanly (503 + Retry-After) and keep the money pipeline exact.
5. **The generator was NEVER the bottleneck** (rule 15 evidence): k6 process CPU ≤5.7% / loadavg ≤0.87 through the entire ladder; socket driver co-located but bounded.

**What never saturated:** PostgreSQL server CPU/memory (cache hit 100%, sub-ms server-side execution, 0 lock waits at rest AND under load, 12–13 of 60 connections used by the app share); Node event loop (≤2 ms p95 everywhere); RAM (peak 633 MB of 4 041 MB — the sandbox reboot also resets it); disk (36% used).

## 2. The measured breakpoints (this benchmark's brackets)

| Signal | Measured breakpoint |
|---|---|
| **Baseline-class service boundary** | 1–2 arrivals/s; ≤25 concurrent active shopper sessions (checkout p95 ≤2.5 s) |
| **Latency material-degradation onset** (checkout p95 > 5 s) | between 25 and 50 concurrent VUs (≈2–2.7 journeys/s) |
| **Deep saturation** (checkout p95 >30 s) | 100 VUs / ≥5 arrivals/s attempted |
| **Webhook timeout class** (p95 ≥60 s client timeout) | 10 arrivals/s attempted |
| **Admission-gate regime** (checkouts mostly shed) | ≥20 arrivals/s attempted |
| **Part 3 cross-reference (breakpoint ladder, same target)** | hard stop at 10% raw-failure threshold in the 10–60/s ramp; home p95 15 ms (cache held) while checkout p95 48.7 s |

## 3. Maximum demonstrated stable levels (this benchmark)

| Dimension | Maximum demonstrated STABLE value |
|---|---|
| Concurrent active shopper sessions (full A-to-Z journeys, baseline-class p95) | **25** |
| Concurrent active sessions held at deep-saturation latency (no crash, no money error) | **100** |
| Arrival rate with baseline-class service | **1–2 journeys/s** |
| Sustained mixed-traffic rate (15-min soak, all green) | **1 journey/s** (900 journeys / 5 704 reqs / 0 added errors) |
| Spike survived gracefully | 3→25/s surge with 60 s hold |
| Hard-kill recovery | 20 s outage window (supervisor rebuild-restart), zero financial damage |
| Catalogue browsing (cached classes) | 10/s browsing sessions with cached p95 ≤7 ms (uncached search the limiter) |
| Seller concurrency | 6 seller sessions continuous (p95 1.1 s) + background rails |
| Socket.IO | 80 concurrent real clients (connect p95 44 ms, delivery 1 ms, hub lag 1 ms, 0 rejects) |

## 4. Resource limitation analysis

| Resource | Peak observed (benchmark) | Limit | Headroom |
|---|---|---|---|
| App event-loop lag | 2 ms p95 (worst rung) | (elastic) | huge — the process is not the bottleneck |
| Preview RSS | 633 MB (20/s bracket) / 472 MB (soak end) | 4 041 MB total (shared) | adequate at tested levels; resets on process restart |
| App→DB connections | 12 of 60 server connections | 6/proc design | the ceiling is by-design (pool budget, Part 2 §E.1 multi-instance rule) |
| PG server | 100% cache hit; 0 lock waits; sub-ms hot statements; ~57–68 MB DB | Supabase small tier | no server-side saturation at ANY tested level |
| CPU (host) | loadavg ≤0.87 through the ladder | 2 vCPU | generator+target+dev+services coexist |

## 5. Error patterns at saturation (all semantic and controlled)

- ≥5 arrivals/s: checkout gate 503 CHECKOUT_BUSY + Retry-After (the retry contract verified live: retries honour Retry-After, same idem key, converge after busy).
- 10–20 arrivals/s: k6 client-timeout class on webhook (60 s), admission-gate shed class on checkout creates; raw non-semantic 5xx stayed ≤5.3% and only in the two deepest brackets.
- **Zero HTTP 5xx storms, zero crashes, zero unbounded queues, zero financial-integrity anomalies at every rung.** Error recovery after the surge was automatic (spike run: post-surge latency returned to baseline class).

## 6. Recovery behaviour

- **Fault-injection (SIGKILL of the preview mid-traffic at 3/s):** outage window **20 s** (supervisor detected the dead probe, rebuilt and restarted the standalone server — the run's monitor poll gap: 09:25:43 → 09:26:03). In-flight transactions left **zero partial state**: the post-kill integrity check passed with stock arithmetic EXACT (2 930 + 43 paid + 27 pending = 3 000), 0 duplicate idem keys, 43 paid → 43 T1 exactly, ledger 0 drift.
- Expiry-sweep resilience: after every saturation run the abandoned-checkout backlog drained to 0 within the sweep cadence (30 s tick + batch pass) — including the 20/s bracket's ~470 abandoned [LT] checkouts.

## 7. The honest breakpoint conclusion

The sandbox's first genuine bottleneck is **the DB round-trip × pool arithmetic** (44 ms WAN RTT to ap-southeast-1 × ~30-statement transactions through a 6-connection pool ≈ 136 statements/s ceiling) — NOT the application, NOT PostgreSQL, NOT CPU/RAM. This is the sandbox resource limitation class (environment), not an application defect: the same code on a co-located DB (≈1–3 ms RTT) would see the statement ceiling move from ≈136/s to ≈3 000/s per process (Part 3 §I estimated projection — directional only, unverified on real VPS hardware).

Every claim above is per-run archived; the safe operating range derived from it lives in the final report (SANDBOX-FINAL-PERFORMANCE-BENCHMARK.md §capacity).
