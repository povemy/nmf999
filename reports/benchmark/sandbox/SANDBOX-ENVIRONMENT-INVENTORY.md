# SANDBOX-ENVIRONMENT-INVENTORY
## NOMOFEE Sandbox Performance Benchmark — Test 1 (Environment Preflight)

**Programme:** Sandbox Performance Benchmark & Concurrency Stress Test · **Date:** 2026-12-16
**Starting reference:** Parts 1–3 reports + `NOMOFEE-OPTIMIZATION-CHANGE-REGISTER.md` (21 entries) — this inventory RE-MEASURES the live sandbox rather than trusting historical values, per §1 ("Do not assume that historical infrastructure specifications remain unchanged").

---

## 1. Actual sandbox specifications (measured 2026-12-16 ~07:33 UTC, immediately after sandbox reboot)

| Item | Measured value |
|---|---|
| CPU | **2 vCPU** container (`nproc`=2, kernel `5.10.134-013.15.kangaroo.al8.x86_64`) |
| RAM | **4 041 MB total**; at preflight: 770 MB used / 3 270 MB available / 960 MB cache |
| Disk | 9.9 GB rootfs, **36% used (3.3 GB)** at preflight |
| Swap | 0 (none) |
| Load average at rest | 1.24 (recovery from reboot services settling) |
| Sandbox uptime | ~3 min at preflight (rebooted before this benchmark — k6 binary reinstalled as a consequence; see §9) |

### 1.1 Resource-sharing reality (the honest interference condition)

The single 2-vCPU host simultaneously runs: the benchmark target (production-mode preview `:3000`), the dev server (`:3002`, same DB pool family), the k6 load generator, two mini-services (chat hub, expiry scheduler) and the platform agents. Every benchmark number below is measured under this coexistence — the same condition every Part 1–3 measurement documented. The generator's own CPU/RAM is sampled every 5 s during every run (`generator-load.json`) so generator saturation is detectable, never hidden (rule 15).

## 2. Running services and ports (verified with `ss -tlnp`)

| Port | Process | Role |
|---|---|---|
| :81 | platform Caddy (root) | platform edge/gateway (TLS termination) |
| **:3000** | next-server v16.4.6, `NODE_ENV=production`, 127.0.0.1-bound | **THE BENCHMARK TARGET** — production-mode standalone preview |
| :3002 | next-server (next dev, Turbopack) | dev consumer, same DB |
| :3003 | bun — chat hub (Socket.IO) | public socket.io endpoint (gateway-routed) |
| :3103 | bun — hub internal relay | loopback-only, relay-secret protected |
| :3005 | bun — expiry-scheduler | internal-only; drives the app's 13 cron rails every 30 s |

The chat hub and scheduler hold **ZERO direct DB connections** (verified in Part 3 and unchanged): all DB work flows through the two Next.js processes.

## 3. Software versions (measured this date)

Next.js **16.4.6** (App Router) · Node **v24.23.0** · Bun **1.3.14** · k6 **v0.57.0** (commit 50afd82c18; reinstalled this date — see §9) · PostgreSQL **17.11** (Supabase-hosted) · Prisma **6.11** · socket.io-client 4.8.x (hub).

## 4. Database configuration (measured via pg_settings / pg_stat_activity)

| Item | Value |
|---|---|
| Engine | PostgreSQL 17.11, Supabase `aws-0-ap-southeast-1`, server uptime 58 d |
| Access path | **Supavisor session-mode pooler** (`…pooler.supabase.com:5432`) |
| App pool | Prisma 6 connections/process × 2 app processes = **12 stable app connections** (idle at preflight; 20 total server connections incl. background) |
| Server `max_connections` | **60** → app share 12/60 = 20%; the arithmetic statement ceiling at 44 ms RTT ≈ 136 statements/s |
| `shared_buffers` | 224 MB · `effective_cache_size` 384 MB · `work_mem` ~2 MB |
| `statement_timeout` | 120 s · `idle_in_transaction_session_timeout` **0** (Part 1 production recommendation stands) |
| DB size / health | 68 MB · cache hit ratio **100.0%** (122.78 M hits / 2 794 reads) · 0 lock waits at rest |
| pg_stat_statements | 3.598 M lifetime calls / 7 015 s total exec — hot queries sub-ms server-side |
| **The RTT law** | **≈44 ms network round trip per DB statement** (Part 1 measured; reconfirmed by this smoke: checkout 2.03 s ≈ 30+ statements × 44 ms) |

## 5. Observability available for this benchmark (no new stack installed — §9 rule)

- **App telemetry:** token-gated `/api/metrics` (JSON + `?format=prometheus` scrape render) on `:3000` — per-route latency histograms, per-status counters, in-flight gauges, event-loop lag, RSS/heap/FD, Prisma-observed query timing, business counters. Armed and verified pre-run (guard refuses blind runs).
- **PostgreSQL:** `pg_stat_activity` / `pg_stat_statements` / cache-hit snapshots before+after every run; 10 s in-run poll of app-side DB timing.
- **Socket.IO hub:** `GET :3103/metrics` (connections, broadcasts, rejects, lag, memory).
- **Scheduler/workers:** `/api/health/scheduler` (per-rail heartbeats, staleness verdicts; the money rail F3 expiry-sweep reported `fresh` at preflight, cadence 30 s).
- **Alerts-as-code:** `tests/performance/alerts/eval-alerts.ts` evaluated after every run.
- **Generator self-load:** k6 process CPU/RSS + loadavg sampled 5 s.
- Grafana/Prometheus collector/OTel: **NOT present in the sandbox** (Part 3 decision documented — no consumer exists for a collector; first-party exposition + code-evaluated alerts cover this benchmark's saturation detection).

## 6. External dependencies and provider test-mode status (fail-closed verification)

| Provider | Status for this benchmark |
|---|---|
| **Curlec (PSP)** | **NOT called.** The suite's payment path is the deterministic `fpx_toyyibpay` mock rail + the SIGNED webhook pipeline (`PSP_WEBHOOK_SECRET` from `.env`, sandbox credential). `src/lib/psp-adapter.ts` is a deterministic sandbox mock by construction (guard rules #4/#5: unknown provider state never auto-succeeds). Payout mode resolves fail-closed to `manual`. |
| **EasyParcel (shipping)** | **NOT called.** No booking request is issued by any scenario; shipping quote is computed by the app's own cost service. |
| **Email / SMS / paid notifications** | Not exercised by the suite (no outbound delivery path is triggered by the funnel scenarios; notification writes are DB rows only). |
| Supabase (DB host) | The single real external dependency the benchmark actually uses. |
| GitHub (Update Center) | Not part of any scenario. |

**Conclusion: zero real provider credits can be consumed by this benchmark** (§3 fail-closed requirement satisfied; re-verified this date).

## 7. Infrastructure NOT AVAILABLE for this benchmark (recorded, not simulated)

| Component | Status |
|---|---|
| Production VPS | **NOT AVAILABLE** — no dedicated server exists; the sandbox itself is the target |
| Cloudflare zone / WAF / Waiting Room | **NOT AVAILABLE** (user-confirmed again this session) |
| CDN / edge cache | **NOT AVAILABLE** — all catalogue traffic hits the origin process directly |
| Load balancer / second app instance | **NOT AVAILABLE** — single app process behind the platform gateway |
| External load generator | **NOT AVAILABLE from inside this sandbox** — the user's preferred arrangement (local computer → k6 → sandbox URL) is prepared as a command sheet in `SANDBOX-FINAL-PERFORMANCE-BENCHMARK.md` §"External run commands", but could NOT be executed from inside; all executed runs are therefore **CO-LOCATED (same-host) measurements** and are labelled as such throughout |

## 8. Existing data landscape (pre-benchmark, full detail in `SANDBOX-DATABASE-TEST-DATA-REGISTER.md`)

5 stores (3 live, 2 draft) · 28 active products / 55 variants · 1 570 orders (463 paid / 102 payment-pending at preflight) · 5 sellers · 7 real shopper accounts · 1 602 ledger transactions (invariants verified OK, 0 hard drift) · 68 MB total · plus the RETAINED [LT] Part 3 evidence footprint (730 orders / 400 sessions), deliberately kept per the owner's retention instruction.

## 9. Benchmark-specific environment events (honest deltas vs Part 3, recorded per proof-per-change)

1. **Sandbox reboot wiped the k6 binary** (present at Part 3 close, absent at preflight). Reinstalled this date from the official Grafana release: **k6 v0.57.0 linux/amd64** — the SAME version Part 3 documented (§B.2), so results remain comparable. Zero other environment drift detected: same Node/Bun/Next/PG versions, same pooler, same fingerprint (`aa338c2b6272e14c`), same 12-connection rest state.
2. **Database backup obtained (§2.2 requirement):** full logical backup executed successfully before any benchmark traffic — **120 tables, 56 586 rows → `db/backup/supabase-2026-12-16T07-38-52/`** (per-table JSONL+gzip + manifest; restore procedure documented in `scripts/backup-supabase.ts`). The earlier 2026-12-04 backup also remains on disk. A recoverable backup IS on record.
3. **New scenario assets added** (documented in the Change Register's benchmark section): `sandbox-concurrency`, `sandbox-arrival`, `catalogue-pressure`, `flash-sale`, `checkout-idempotency`, `seller-workload` — all fail-closed through the same guard; `run.ts` extended to forward the `POOL` knob to fixture generation.
4. **Suite post-reboot wiring re-validated end-to-end by TEST 2 (smoke)** — full journey green, 0 failures, integrity PASS.

## 10. Test limitations identified (§1.2 requirement)

1. **Same-host generator (rule 14/15):** every concurrency/arrival number is measured with the generator co-located on the 2-vCPU host; the generator is sampled and was never the bottleneck, but the classification "co-located measurement" still bounds the claim — these numbers are NOT an external-client view of the app.
2. **44 ms DB RTT floor:** every DB statement pays a WAN round trip to ap-southeast-1; sandbox latency is RTT-dominated, not compute-dominated. Production capacity CANNOT be inferred directly (Part 3 §I estimated projection only).
3. **6-connection pool ceiling:** the app's own statement throughput ceiling (~136/s theoretical) is reached long before CPU limits.
4. **No edge/CDN:** catalogue traffic that production would serve at the edge is served by the origin process here; browsing capacity measured is origin capacity only.
5. **100 VU ceiling:** the first benchmark run caps the concurrency ladder at 100 active VUs (per §7's initial sandbox ceiling) — higher levels require an explicit new safety review, not attempted this run.
6. **Catalogue size:** 28 live products — pagination depth beyond page 2 is mostly empty results; the measured catalogue capacity is of THIS catalogue shape.

---
*Every value above was measured live on 2026-12-16 or re-verified against the live environment this date; nothing is copied forward from historical reports without re-measurement.*
