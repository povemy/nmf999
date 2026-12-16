# SANDBOX-CHECKOUT-AND-FINANCIAL-INTEGRITY
## NOMOFEE Sandbox Performance Benchmark — Checkout & Payment Concurrency, Idempotency, Inventory Contention, Financial Correctness

**Programme:** Sandbox Performance Benchmark & Concurrency Stress Test · **Date:** 2026-12-16
**Rule of record:** any confirmed financial invariant violation stops the benchmark (§8). **No such violation occurred at any stage.** Every claim below is backed by the per-run `integrity.json` (DB-side proof, not client-side observation).

---

## 1. TEST 7 — Inventory & flash-sale contention (MANDATORY test)

One dedicated synthetic product, deliberately limited stock **10 units**, all concurrent buyers racing the SAME SKU through the REAL checkout + inventory transaction logic (CAS decrement + reservation-aware arithmetic):

| Bracket | Buyers | Units committed | Final stock | Paid | Pending reservations | Rejected (409) | Oversell | Negative stock | Duplicate deductions | Idem duplicates | T1 exactly-once |
|---|---:|---:|---:|---:|---:|---:|---|---|---|---|---|
| `flash-sale-12-16T082652` | 25 | **exactly 10** | 0 | 5 | 5 | 15 | **0** | **0** | **0** | 0/10 keys | 5/5 exact |
| `flash-sale-12-16T082807` | 50 | **exactly 10** | 0 | 9 | 1 | 40 | **0** | **0** | **0** | 0/10 keys | 9/9 exact |

- The invariant `stock + paid + pendingReservations == initial` held EXACTLY in both brackets (DB-side formula check per run).
- Failed attempts received correct business responses (409 OUT_OF_STOCK) — never a crash, never a partial state.
- The losers' abandoned-but-created checkouts hold REAL reservations that the F3 expiry sweep restocks (verified: backlog drains to 0 within the sweep cadence after each run).
- Latency under contention: checkout med 8.2–10.2 s / p95 11.6–12.9 s (saturation class — 25–50 simultaneous transactions through a 6-connection pool at 44 ms RTT); **correctness was never traded for speed.**

**Verdict: inventory integrity under simultaneous purchase contention — PROVEN at both 25- and 50-buyer brackets.**

## 2. TEST 8 — Checkout & payment concurrency + idempotency

Model: (A) sequential double-click buyers — checkout create submitted TWICE back-to-back with the same Idempotency-Key, then payment webhook delivered TWICE near-simultaneously, and every 5th buyer replays `payment.failed` → `payment.succeeded` OUT OF ORDER; (B) simultaneous VU pairs — two requests sharing one buyer session and one idem key, submitted within ≤200 ms.

### 2.1 The benchmark found two real races (before/after proof-per-change)

| Finding | Before (evidence) | Fix | After (same test re-run) |
|---|---|---|---|
| **BENCH-B1** — simultaneous duplicate idem keys both pass the pre-tx idempotency lookups; both reach `PaymentGroup.create`; the loser's tx rolls back CLEANLY but answered an unhandled **P2002 → 500** | run `…082850`: **15.18% raw failures (12/79), run aborted at 16 s** — yet integrity PASS (constraints held: 0 duplicate orders, stock arithmetic exact) | `src/app/api/checkout/create/route.ts`: race-loser catch (duck-typed `code==="P2002"` + `meta.target ∋ "idemKey"` — `instanceof` provably fails across the standalone build's split Prisma chunks, first attempt documented) → re-read the committed winner → serve the standard `duplicate:true` replay payload (ownership-checked); guests → semantic 409 CHECKOUT_IN_PROGRESS | run `…084520`: **0.00% raw failures (0/104), 30/30 iterations**, replay 200s served; controlled probe: loser 200 in 2 087 ms, DB truth = 1 group/1 order |
| **BENCH-B2** — concurrent first add-to-cart for the same signed-in shopper: both miss the cart lookup, both `Cart.create` (shopperId UNIQUE) → loser 500 | same run: +4 errors on `POST /api/cart/items` | `src/app/api/cart/cart.ts` (`ensureCartForCaller`): P2002 catch → fall-through re-read of the winner's cart | 4-concurrent-adds probe: **201,201,201,201**; definitive rerun: **zero cart-route errors** |

Both fixes touch ONLY the race-loser response path (one extra findUnique read); no transaction boundary, lock, CAS decrement, or ledger posting was altered (safety rules 7/17 honoured).

### 2.2 Idempotency & money correctness under concurrency (definitive after-fix run `checkout-idempotency-12-16T084520`)

| Property | Result |
|---|---|
| Checkout submissions | 40 (10 sequential ×2 + 10 pairs ×2) |
| Idem keys → orders | 23 keys → **0 duplicated** (exactly one order per key) |
| Sequential double-click replay | answered via the idem replay path (`duplicate:true`, 200) |
| Simultaneous duplicate submissions | exactly one order per pair (DB-side proof) |
| Paid orders → T1 ledger txns | 16 paid → **exactly 1 T1 each, 0 violations** |
| Duplicate webhook delivery | 8 duplicates delivered → **all converged** (idempotent processing, zero double posting) |
| Out-of-order callbacks (`failed`→`succeeded`) | 2/2 handled with definitive answers (handled-rate 100%); late-success paths are the app's documented hardened late-payment rails (refund obligations/409 semantic answers — never hangs, never 500s) |
| Ledger invariants | balanced, 0 hard drift (1 828 txns at check) |
| Raw failures | **0.00%** (0/104) |

### 2.3 Reservation/abandonment interaction

The idempotency test's unpaid checkouts (abandoned-after-create) drain through the live F3 expiry sweep — after every run the expiry backlog returned to **0** within the sweep cadence, restocking reservations correctly (no stock leaked).

## 3. Financial correctness across the WHOLE benchmark (not just the dedicated tests)

| Check | Result at every rung (smoke → baseline → 5/10/25/50/100 VUs → 2/5/10/20 it/s → catalogue → flash-sale ×2 → idempotency ×4 → seller → spike) |
|---|---|
| Overselling / negative stock / duplicate deductions | **0 violations** — reservation-aware arithmetic exact in every run's DB-side check |
| Duplicate order creation (idem keys) | 0 duplicated keys across all runs |
| Exactly-once money (T1 per paid order) | 0 violations across all runs |
| Wallet-to-ledger drift | 0 at every check (ledger invariants re-run per run) |
| Payment state transitions | smoke-payment-flow 71/71 post-load (below) |
| Webhook authentication & replay | forged/stale/unknown probes rejected (exploit suites below) |

## 4. Security & tenant isolation under/after load (post-load suites, run after the soak on the same day)

| Suite | Result |
|---|---|
| `tests/smoke-payment-flow.test.ts` (7-phase payment lifecycle incl. replay/duplicate/negative matrix) | 71/71 PASS |
| `tests/exploit-payment-routing.test.ts` (hostile cross-tenant payment routing) | 27/27 rejected |
| `tests/rrc-exploit-regression.test.ts` (refund/reserve exploit regression) | 22/22 rejected |
| Seller-side isolation (this benchmark's seller runs) | 3 seller sessions polled ONLY their own store's dashboards/orders (route-scoped queries by storeId; the [LT] mutation was performed by the fixture store's rightful owner on an [LT]-owned row) |
| CSRF gate | cookie-bearing mutations without browser attribution are 403 (the benchmark traffic mirrors real browser attribution — the gate live-verified through every authenticated run) |

## 5. Provider-credit safety (re-verified)

Every payment exercised the deterministic `fpx_toyyibpay` mock rail + the SIGNED webhook pipeline with the sandbox secret. Curlec/EasyParcel were never called; no real money moved at any stage; zero provider credits consumed (the suite's design + fail-closed provider config — see the environment inventory §6).

---
**Verdict: checkout/payment concurrency correctness and financial integrity — PROVEN at every tested concurrency level, with two response-semantics races found by the benchmark, fixed with before/after proof, and no financial invariant ever violated.**
