# NOMOFEE — Load-Test Data Purge & Orphaned-Liability Zeroing

**Date:** 2026-12-04/05 (Asia/Kuala_Lumpur)
**Operator request:** *"Based on your findings, there're few orphaned affiliate liability, and more from the load test, can we scrape this to none. So I can still backtest the platform with the current data and not with the load test data from previous test."*
**Companion reports:** `docs/finance/2026-12-04-finance-audit.md` (the audit whose F-1/F-4 findings triggered this), `docs/finance/finance-master-reference.md` (canonical money map).
**Safety:** a complete logical backup of the pre-purge database was taken first — `db/backup/supabase-2026-12-04T03-15-36/` (101 tables, 21,949 rows, per-table gzipped JSONL + `manifest.json`).

---

## Contents

1. [Executive summary](#1-executive-summary)
2. [What the survey found (bigger than the audit knew)](#2-what-the-survey-found-bigger-than-the-audit-knew)
3. [Classification decisions](#3-classification-decisions)
4. [The payout entanglement (why payouts had to go too)](#4-the-payout-entanglement-why-payouts-had-to-go-too)
5. [Execution](#5-execution)
6. [Post-purge verification (all green)](#6-post-purge-verification-all-green)
7. [The surviving dataset (your backtesting baseline)](#7-the-surviving-dataset-your-backtesting-baseline)
8. [Incident during execution (the `||=` short-circuit)](#8-incident-during-execution-the--short-circuit)
9. [Artifacts & operational notes](#9-artifacts--operational-notes)

---

## 1. Executive summary

| Question | Answer |
|---|---|
| Orphaned affiliate liability? | **ZERO.** `PLATFORM:AFFILIATE_LIABILITY` now has **0 lines, 0 commissions, 0 entries, balance RM 0.00**. The audit's RM 86.40 (F-1) plus an additional RM 9.95 the audit had not counted — plus every e2e-backed credit — all went to exactly zero. |
| Load-test data? | **Scraped to none.** 1,184 test orders, 44 test stores, 43 test sellers, 1,175 test shopper accounts, 1,167+45 payment groups, 450 ledger transactions, 36 test payouts/batches, 16 test affiliate artifacts, ~2,600 peripheral rows — all deleted. |
| Can you backtest on current data? | **Yes.** The platform now carries exactly the seeded demo dataset + genuine demo traffic: **39 orders, 5 stores, 27 products, 43 balanced ledger txns, 4 shopper accounts, 1 payout (the seeded PO-100001)**. Every integrity invariant verifies exact (see §6). |
| Did anything real get hurt? | No. Real stores' wallets landed **positive** and ledger-consistent; stock and sales counters on real products were **restored** to their pre-load-test trajectory; the seeded demo data, the 2026-12-04 audit verification orders, the real affiliate (`tradecasm-network`) and the seeded demo affiliate (`affiliate-alpha`) all survive. |

---

## 2. What the survey found (bigger than the audit knew)

Five read-only surveys (`scripts/survey-lt-data-v2.ts` … `v5.ts`; v1 superseded — its DR/CR aggregation used the wrong direction literals and was rewritten as v2) enumerated every load-test artifact in the live DB:

| # | Artifact class | Count | Origin |
|---|---|---|---|
| 1 | `[LT]`/`lt-*` stores (incl. SI/MI/audit-probe/p3 stores) | 42 | loadtest ladder + Seller-Insights/Marketing-Intelligence verification runs (2026-10-28..31) |
| 2 | `probe-store`, `c3-audit-smoke(’s store)` | 2 | capacity-probe + C3 audit smoke suites |
| 3 | Test sellers | 43 | the above stores + `c3-audit-smoke@test.local` |
| 4 | `lt-*` shoppers (`@lt.test`, `@lt.nomofee.test`) | 1,112 | loadtest seed (120) + purchase storms + fault-injection/rollback/webhook/expiry suites |
| 5 | `@probe.local` shoppers | 13 | chat/hub/gate/p3 probes (2026-10-29) |
| 6 | e2e `@verify.nomofee.io` shoppers (excl. seeded `aff-alpha`) | 39 | k6 deployment-smoke (2026-10-30 13:47–13:53) + affiliate e2e + phase-3 buyer suites (2026-10-31 01:02–01:19) |
| 7 | **`qa.shopper@nomofee.test` load-test ORDER traffic** | **197 orders** (RM 29,802 GMV, 153 paid) | the purchase load-test scenario's *earlier* buyer — 183 orders on 2026-10-23 alone, all "Pulse ANC Earbuds" ×1 RM 199 (the perf product). The account itself is a seeded demo login and was **kept**; only its machine-generated order history was purged. |
| 8 | `qa.browser.final@nomofee.test` order | 1 | browser final-check purchase (same pattern) |
| 9 | k6 deployment-smoke orders on REAL stores | **10** (NM-103656..103665, bytebazaar ×5 + lumina ×5) | the audit knew about 6 (NM-103656..661, the orphaned-liability orders); **4 more** (NM-103662..665, 2026-10-31) had commissioned entries and a paid e2e payout |
| 10 | Phase-3 affiliate e2e orders on lumina | 8 (NM-103666..103673) | p3-buyer* suites — 8× RM 8.90 affiliate pools, all pending |
| 11 | `@probe.local` orders on lumina | 5 (NM-103628..103632) | gate/expiry probes (partially refunded) |
| 12 | Synthetic hand-inserted orders | 2 (NM-PDPATEST1/2) | audit finding F-4 |
| 13 | Inert test accounts | 9 (`r7-*` ×2, `qa.mobile`, `themecheck`, `testbuyer`, `lumina@` buyer alias, `guest-merge-test-*`, `audit-newprobe`) + `ltw1-shopper` + `ui.test` (found post-purge) | assorted e2e/QA suites; all zero financial footprint |
| 14 | **Affiliate liability ledger lines** | **24 lines totalling CR 215.20 / DR 62.52** | credits: RM 86.40 orphaned (audit F-1) + RM 57.60 e2e-backed (NM-103662..665) + RM 71.20 p3-pending (NM-103666..673); debits: 3× RM 10.89 e2e payouts + 3× RM 9.95 refund reversals |
| 15 | Affiliate e2e profiles/links/touches | 14 profiles, 7 links, 14 touches/attr-touches | affiliate e2e suites |
| 16 | Test-run seller payouts | 34 payouts / 2 batches (Oct-31 probes, Nov-07 verification batch, Dec-01 batch) | see §4 |
| 17 | 45 orphan PaymentGroups (no orders, 2026-10-19/20) | 45 | qa.shopper's earliest purchase-scenario era (orders deleted in earlier sessions; the groups dangled) |

**Total purge scope: 1,184 orders (RM 37,157 money-moving GMV) + everything hanging off them.**

---

## 3. Classification decisions

**Purged as test data** — every row whose existence traces to a load/e2e/probe run, identified by: store slug/name patterns (`lt-*`, `[LT]`, probe/c3 stores), shopper email patterns (`lt-*`, `@lt.test`, `@lt.nomofee.test`, `@probe.local`, `@verify.nomofee.io` minus the seeded demo affiliate), the qa.shopper/qa.browser.final purchase-storm orders, `NM-PDPATEST*`, and the financial records minted only by that traffic.

**Kept as current data:**

| Kept | Why |
|---|---|
| Seeded demo dataset | stores (ByteBazaar, Lumina Living, Glow Theory, Warung Satu, TrailKit Outdoors), 27 products, orders NM-100001..100025, banners, campaigns, vouchers, categories |
| `aisyah@nomofee.test` (account + 15 orders) | decorated demo buyer; includes the 2026-12-04 finance-audit verification orders (NM-103693..103701 — the flat-RM1 commission proof set) |
| `qa.shopper@nomofee.test` (account only) | listed demo login (dev-accounts panel); its load-test ORDER history purged, stale cart removed |
| `tradecasm@gmail.com` + `affiliate-alpha` | real affiliate user (Nov orders kept, incl. 2 payment_expired — genuine user behaviour) and the SEEDED demo affiliate |
| Seeded payout `PO-100001` + its T3/T4 | part of the seed dataset (batch `cmviziut6…`) |
| Full `AdminAuditLog` history (322 rows) | the audit trail is append-only; the purge itself is recorded in it (`data.purge.loadtest` / `data.purge.loadtest.sweep`) |
| Guest carts (Nov–Dec) | ephemeral real-visitor state |

---

## 4. The payout entanglement (why payouts had to go too)

The load-test money did not sit in wallets — **it was already paid out**. Simulating the purge while keeping the payout ledger showed every real-store wallet going **negative**:

| Wallet | If payouts kept | Why |
|---|---|---|
| ByteBazaar | **−RM 30,654** | RM 35,210 of payouts (Nov-07 PO-100019 RM 32,708.32 + Dec-01 PO-100035 RM 2,502.10) vs only ~RM 4.5k of real credits |
| Lumina Living | **−RM 1,455** | Oct-31 RM 2,000 + Nov-07 RM 1,726.30 + Dec-01 RM 369.75 vs ~RM 3.2k real credits |
| All 28 LT-store wallets | negative | their RM 17/27 "earnings" were paid out by the Nov-07 batch |

The payout runs themselves are test artifacts, proven by their own audit trail:

- **Oct-31 PO-100002/3/4** — the fail note literally reads *"FIN-4 gate: release deterministic drain reservation (T4f) — probe complete."*
- **Nov-07 batch `cmw6aptex…`** — a "pay everyone" verification run that paid out **28 LT test wallets** (RM 17–27 each) alongside the real stores. No operator action pays test wallets.
- **Dec-01 batch `cmx4e6e0v…`** — swept wallets whose balances were overwhelmingly load-test money (ByteBazaar's available at that moment was ~87% test money).

**Decision:** every payout except the SEEDED `PO-100001` was deleted (rows + batches + T3/T4/T4f ledger txns). This returns the money to ledger-backed wallet truth — the "as if the load tests never happened" state. The action history remains in `AdminAuditLog` if any payout ever needs to be reconstructed.

---

## 5. Execution

Two scripts, both idempotent, dry-run-capable, audit-logged (`admin@nomofee.io`):

1. **`scripts/purge-loadtest-data-2026-12-04.ts`** — the main purge, 14 phases in FK-safe order: affiliate financials (commissions/entries/payouts — Restrict FKs demand they go before orders) → seller payouts/batches → ledger txns+lines → order-adjacent plains (webhook logs, OTP challenges, PSP refund records, reconciliations) → orders (+cascades) → payment groups → **stock & salesCount restoration** (replay-undo of 269 test InventoryLog deltas across 4 surviving variants, net +175 units; salesCount decrement from the pre-delete item snapshot, guarded idempotent by Setting `purge.lt.2026-12-04.salesCount`) → shopper peripheral (sessions, carts, notification/email logs, chat threads, tickets) → e2e affiliate profiles → shoppers → stores + sellers (+ all store-scoped children, wallets, ledger accounts) → wallet-cache refresh from ledger truth → **verification** → audit log.
2. **`scripts/purge-loadtest-final-sweep.ts`** — the tail the main scope couldn't see (rows whose orders were deleted in PREVIOUS sessions): 45 orphan payment groups (+ their webhook/PSP/reconciliation rows), the `ltw1-shopper`/`ui.test` inert accounts (with voucher `claimedCount` honesty fix), qa.shopper's stale load-test cart.

**Stock/sales restoration evidence** (the replay is exact — `stock_new = stock_old − Σ(deleted deltas)`): Pulse ANC Earbuds went from stock **0 → 153** and salesCount **338 → 144**; the PDP now renders "144 sold" with live stock.

---

## 6. Post-purge verification (all green)

Verified by the purge script itself (re-run as a no-op for the final proof), all checks exact:

| Check | Result |
|---|---|
| Ledger transactions balanced (DR=CR per txn) | **43 / 43** ✓ (was 493) |
| Wallet caches == recomputed ledger truth | **5 / 5 wallets**, 0 drift ✓ |
| Wallet balances non-negative | ✓ bytebazaar RM 3,252.36 · lumina RM 2,740.07 (+288.00 pending) · glow RM 1,459.02 (+1,034.69 pending) · warung/trailkit RM 0.00 |
| **Orphaned affiliate liability** | **0 lines · 0 commissions · 0 entries · balance RM 0.00** ✓ — *scraped to none* |
| Test-pattern leftovers (orders/stores/shoppers/sellers) | **0 / 0 / 0 / 0** ✓ |
| **Order split invariant** (Σnet+Σcomm+Σpool === total) | **34 / 34 paid orders exact** ✓ (was 425/432 — the 7 exceptions were all load-test artifacts, now gone) |
| Idempotency | re-run = complete no-op ✓ ("nothing changed") |
| Browser E2E (post-purge) | homepage ✓ (real featured stores, zero `[LT]` junk), ByteBazaar storefront ✓, Pulse PDP ✓ (144 sold, live stock), zero page errors ✓ |

**Money map after the purge:** commission revenue net **RM 494.91** (real orders only) · gateway positions carry the unsettled PSP money (toyyibpay RM 6,117.25 DR, per the documented no-auto-settle design) · `PLATFORM:PAYOUT_CLEARING` nets **RM 0.00** (the seeded PO-100001 T3/T4 pair) · `PLATFORM:AFFILIATE_LIABILITY` **RM 0.00**.

---

## 7. The surviving dataset (your backtesting baseline)

```
Stores (5):    bytebazaar(10 orders/8 products) · lumina-living(18/10) ·
               glow-theory(11/7) · warung-satu(0/2) · trailkit-outdoors(0/0)
Orders (39):   NM-100001..14  seeded guest demos (example.com)
               NM-100015..22  aisyah demo purchases
               NM-100023..25  aimanxcool@gmail.com (real user)
               NM-103688..92  current demo traffic (aisyah + tradecasm)
               NM-103693..701 2026-12-04 finance-audit verification set
               (incl. the flat-RM1 commission proofs, 2 payment_pending)
Shoppers (4):  aisyah · qa.shopper · tradecasm · aff-alpha
Sellers (5):   byte · lumina · glow · warung · trail (@nomofee.io)
Ledger:        43 txns / 121 lines, all balanced
Payouts:       PO-100001 (seed) only
Affiliates:    affiliate-alpha (seed) · tradecasm-network (real) — 0 commissions outstanding
```

Every number a backtest run produces now derives from this dataset alone.

---

## 8. Incident during execution (the `||=` short-circuit)

Full transparency: the first live run partially executed. The helper used `changed ||= (await delMany(…)) > 0` — once `changed` flipped `true`, **JavaScript's logical-OR short-circuit skipped every subsequent `await`**, so only the first phase's deletes ran. Detected immediately by the script's own verification (missing delete counts, 48 wallets still present); no corruption occurred — the partial state was a strict subset of the intended one (17 entry deletes + the stock/sales restoration, both of which are exactly correct for the final state and protected by idempotency guards on re-run). Fixed (`delMany` now records `changed` itself; every call site awaited unconditionally), the **salesCount restoration got a Setting marker** (`purge.lt.2026-12-04.salesCount`) so the already-applied decrement could not double-apply, and the re-run completed cleanly. The final no-op re-run (§6) is the proof that the end state is exactly as designed.

---

## 9. Artifacts & operational notes

| Artifact | Purpose |
|---|---|
| `db/backup/supabase-2026-12-04T03-15-36/` | **Pre-purge full logical backup** (per-table JSONL.gz + manifest). Restore path: re-insert from these files if ever needed. |
| `scripts/purge-loadtest-data-2026-12-04.ts` | The main purge (dry-run supported, idempotent, self-verifying) |
| `scripts/purge-loadtest-final-sweep.ts` | The tail sweep (orphan groups, inert accounts) |
| `scripts/backup-supabase.ts` | Reusable Postgres logical backup (no pg_dump in this sandbox) |
| `scripts/survey-lt-data-v2..v5.ts` | The read-only surveys that produced §2 |
| `AdminAuditLog` rows `data.purge.loadtest` + `data.purge.loadtest.sweep` | The audit trail of this operation |
| Setting `purge.lt.2026-12-04.salesCount` | Idempotency marker for the salesCount restore |

**Standing recommendation:** load tests against this environment should always run the existing `[LT]`-scoped tooling (`scripts/loadtest/cleanup.ts` + `k6 fixtures-cleanup.ts`) immediately after the run, and should never use the seeded demo accounts (`qa.shopper`, `aisyah`) as buyers — this session's deepest artifacts existed precisely because an early purchase scenario did.

---

*Prepared 2026-12-05. Companion to `docs/finance/2026-12-04-finance-audit.md`; the master reference (`docs/finance/finance-master-reference.md`) remains the canonical money map — its affiliate-liability rows now describe a clean zero-balance account.*
