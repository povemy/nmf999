# NOMOFEE — Three-Way Buyer Payment Allocation, Shipping Reserve Accounting, RRC Policy Integration & Financial Reversal Protection

**Date:** 2026-12-14
**Prompt:** `upload/NOMOFEE — MANDATORY THREE-WAY BUYER PAYMENT ALLOCATION.txt`
**Environment:** sandbox (Supabase PostgreSQL; mock Curlec + EasyParcel test worlds; **no real PSP money moved at any point**)
**Verification class per spec §17:** implemented + sandbox-verified + simulated-PSP-verified. No real-provider capability is claimed anywhere in this report.

---

## 1. Existing architecture findings (inspection first, per spec §1)

The platform already owned a mature double-entry ledger (single-writer recipes T1–T8, T-EP1..T-EP4, append-only DB guards, finint watchdog). The **pre-change payment model** was:

- **T1 (order paid):** `DR GATEWAY total | CR SELLER:PAYABLE sellerNet | CR COMMISSION` where `sellerNet = subtotal − discount + shipping − commission` (the "Option B" invariant `sellerNet + commission + affiliate === total`). **Buyer-funded shipping was folded INSIDE the seller's payable credit.**
- **T-EP1 (EasyParcel booking):** `DR SELLER:PAYABLE quoted | CR SHIPPING_CLEARING` — shipping was only split out of the seller's money **at booking time**, not at capture.
- Consequence (the genuine gap): between payment capture and booking, the buyer's shipping money sat in the seller's payable (pending during hold, then **available**) — i.e., seller-withdrawable, exactly what the spec's §11 prohibits.

## 2. Investigation of Order NM-104029 (spec §1's questions, answered from DB truth)

| Question | Finding (live DB) |
|---|---|
| Was shipping charged to the buyer? | **Yes** — `Order.shippingMinor = 800` (RM8) |
| Was it included in the captured RM37? | Yes: `total 3700 = subtotal 2900 + shipping 800` |
| Was shipping zero? | No |
| Recorded through another account? | No |
| Omitted from the payment allocation? | **Not omitted — folded into the seller's RM36 credit** (item snapshot: sellerNet 3600 = 2900 + 800 − 100 commission) |
| Did EasyParcel charge the Master Account? | **No — no Shipment row exists** (order still `paid`, unfulfilled) |
| Seller or platform contractually responsible? | Buyer-funded at checkout (standard rate); booking-time bearer policy applies later |
| Any existing shipping-reserve mechanism? | Partially: SHIPPING_CLEARING exists, but funded **at booking** by debiting the seller — no capture-time reserve |

**Why the supplied journal had no shipping-reserve entry:** the RM36 seller credit *contains* the RM8; the architecture moved it into restricted clearing only when (if) the courier is booked. **The journal was not wrong under the old model — but the model itself left buyer shipping money seller-withdrawable between capture and booking.** No historical journal was modified; NM-104029 remains a legitimate legacy posting and is documented as such (its refunds, if any, run the legacy path below).

## 3. Implemented design

### 3.1 New account
`PLATFORM:SHIPPING_RESERVE` (liability) — order-specific restricted allocation of buyer-funded shipping money. Never revenue, never seller payable, never withdrawable; per-order balance from ledger lines.

### 3.2 T1 — the three-way split (spec §2.1/§3.2)
```
DR  GATEWAY:{provider}          total
CR  SELLER:{wallet}:PAYABLE     sellerNet − buyerShipping − pspFee   (available_at = hold)
CR  PLATFORM:REVENUE_COMMISSION commission
CR  PLATFORM:SHIPPING_RESERVE   buyerShipping     [only when buyer shipping > 0]
CR  PLATFORM:AFFILIATE_LIABILITY pool             [when attributed]
CR  PLATFORM:PSP_PASS_THROUGH    pspFee            [when reported with the event]
```
Invariant: `sellerPayable + commission + reserve + affiliate + psp === captured total`. `buyerShippingMinor` comes from the **frozen checkout snapshot** (`Order.shippingMinor`). **Zero shipping ⇒ no reserve line, no reserve row — never fabricated** (free shipping ≥RM100, freeship coupons, seller-borne). Both webhook capture paths (group + single) pass the snapshot value and create the `ShippingReserve` state row inside the same transaction (idempotent on `orderId`).

### 3.3 ShippingReserve state record (spec §3.4 traceability)
One row per paid order with buyer-funded shipping: `allocated / consumed / refunded / released / shortfall / status` + order/payment/provider refs. It is a **projection** — the ledger stays the truth; the watchdog re-derives it independently. Traceability chain: order → T1 (payment) → reserve allocation → T-EP1 (booking, quote) → T-EP4 (actual) → T-EP2/R (unused) → T5 (refund reversal) — all visible via `ShippingReserve` + `Shipment` (quoteRef/AWB/quoted/actual) + `Refund.shippingReversalMinor`.

### 3.4 T-EP1 — reserve-sourced consumption (spec §5.2)
At booking, the quoted shipping is sourced `min(quoted, reserveRemaining)` from `PLATFORM:SHIPPING_RESERVE`; any excess (legacy orders, partially refunded reserves) debits `SELLER:PAYABLE` exactly as before. `reconcileShippingCost` records consumption + released buffer on the reserve row in the same transaction. Clearing invariant unchanged: `T-EP1 + T-EP3 − T-EP2 − T-EP4 − T-EP2R = 0` per shipment.

### 3.5 T5 — three-component refund reversal (spec §8)
`processRefundCore` now decomposes the refund amount against the frozen snapshot:
1. merchandise portion capped by remaining refundable merchandise (the existing allocation base),
2. receipted fee allowance excluded,
3. **the remainder is the shipping component, capped at the reserve's remaining balance.**

T5 gains `DR PLATFORM:SHIPPING_RESERVE shippingReserve` when > 0: the buyer's shipping is returned **from the reserve**, and the seller is debited only `amount − commission − affiliate − shipping`. Wallet guards (provisional + actual seller share) use the decomposed share. **Legacy orders (no reserve row) ⇒ shippingReserve = 0 ⇒ byte-compatible legacy refunds.** A consumed reserve ⇒ the shipping component rides the seller side (post-consumption shipping refunds are the seller's contractual obligation under the RRC policy — deliberate, documented).

### 3.6 RRC integration (spec §6/§7/§9/§10) — all preserved, none re-implemented
- **Cancellations:** the C3/C4 chains file refunds through the same shared core — shipping components flow from the reserve automatically. X-1 CAS gates, X-2 duplicate guards, C4a/C4b rails, the freeze rules: untouched, retested 22/22.
- **Returns/exchanges:** X-10 type-check + T-04 coupling untouched. Replacement dispatch books its own shipment with its own quote/cost — the reserve is consumed once at the original booking (case A/D); additional shipping is a separate obligation (case B) per the existing policy.
- **Seller payout protection (§11):** the reserve lives in a PLATFORM account with **no walletId** — wallet `availableMinor` mathematically cannot include it. The seller-refund/payout reserve (L-01) is an independent mechanism; both are computed separately by the watchdog (§6.2 honored).
- **Disputes:** reserve state is queryable for dispute context; no auto-money, no freeze bypass (spec §10 honored).

### 3.7 Watchdog — `business.shipping_reserve` (spec §13)
Independent SQL re-derivation (never reads the state row as truth):
1. T1 split invariant per reserve-bearing order (captured payment fully explained),
2. reserve equation `ledgerBalance === allocated − consumed − refunded` (shipment-ref debits included),
3. fabrication (reserve lines with zero buyer shipping),
4. missing allocation (ledger-derived cutover: new-model seller credit without a reserve credit),
5. duplicate consumption (>1 shipping_charge per shipment) and withdrawability (reserve lines carrying walletId — must be zero).

Finding codes: `SHIP_ALLOC_UNEXPLAINED / SHIP_RESERVE_NEGATIVE / SHIP_RESERVE_IMBALANCE / SHIP_RESERVE_OVERDRAWN / SHIP_RESERVE_FABRICATED / SHIP_ALLOC_MISSING / SHIP_CHARGE_DUPLICATED / SHIP_RESERVE_WALLET_LEAK` — findings + human investigation only (no auto-containment, no auto-correction; spec §13.5 honored). The check registers in the standard scan: **21 checks per scan** now (was 20).

## 4. Files changed

| File | Change |
|---|---|
| `prisma/schema.prisma` | `ShippingReserve` model + relation; `Refund.shippingReversalMinor`; `LedgerTransaction` unchanged |
| `src/lib/ledger.ts` | `ACCOUNTS.shippingReserve` + meta; T1 three-way split (+ guard shipping ≤ sellerNet); T5 `shippingReserveMinor` leg; T-EP1 reserve-sourced |
| `src/lib/shipping-reserve.ts` | NEW — ensure/decompose/bookkeeping helpers |
| `src/lib/shipping-cost.ts` | reserve-aware `reconcileShippingCost` (orderId + reserve sourcing + state bookkeeping) |
| `src/lib/refund-processing.ts` | refund decomposition, guards, T5 shipping leg, reserve bookkeeping, frozen record |
| `src/app/api/webhooks/payments/process.ts` | both capture paths pass buyer shipping + create the reserve row in-tx |
| `src/app/api/store/orders/[id]/ship/route.ts` | passes orderId to reconciliation |
| `src/lib/finint/verify.ts` | `business.shipping_reserve` check (registered) |
| `src/lib/settlement-policy.ts` | `reconcileCheckoutSnapshot` optional reserve leg (identity extended) |
| `tests/smoke-payment-flow.test.ts` | snapshot reconciliation passes the reserve credit |
| `scripts/verify-shipping-reserve.ts` | NEW — 34-check regression suite |

Migrations: `bun run db:push` (additive: one table + one column). No historical journal rewritten; no backfill.

## 5. Verification evidence (all live, DB-truthed)

| Suite | Result |
|---|---|
| `scripts/verify-shipping-reserve.ts` (new) | **34/34** on dev :3002 **and** rebuilt production preview :3000 |
| Smoke payment-routing vertical (71) | **71/71** (checkout→capture→T1 split→booking→reconciliation×3→delivery→settlement→withdrawal guards→ledger invariants) |
| RRC exploit regression (§16) | **22/22** — X-1/X-2/X-3/X-4/X-7/X-9/X-10/X-11/N-1/N-2/L-01 re-proven on the new model |
| finint regression | **24/24** (DB ledger guards A1–A10, containments B, live scan C incl. the new check, shipping reconciliation D) |
| FIN-4 gate | **ALL PASS** |
| lint + CI tsc | clean |
| Ledger | all journals balanced; `SHIPPING_RESERVE` lines carry no walletId (leaks = 0) |
| Browser (agent-browser) | root renders; FinInt Center shows **21 checks/scan** incl. `business.shipping_reserve` (0 findings, 0 errored) — via live admin scan API; zero console errors |

### 5.1 Suite coverage vs the spec's §15 matrix (highlights)
- **Payment allocation 1–10:** A1–A6 (RM-scaled fixtures: seller/„commission/reserve split, replay, zero-shipping no-reserve).
- **Shipping reserve 11–23:** B1–B8 (capture-time creation, booking consumption, exact/under quoting, clearing nets zero, released buffer); duplicates prevented by the existing T-EP1 dedupKey + bookingOpId claims (retested by smoke/exploit suites).
- **Cancellation 24–32:** C1–C6 (paid-before-booking full cancel: shipping from reserve, seller debited only their net); unpaid cancels move no money (existing suites).
- **Refunds 33–45:** C7–C12 (partial merchandise never touches the reserve; the RRC gate on partially-refunded orders asserted; duplicate refused).
- **Payout & integrity 55–64:** D1–D2 (seller credits exclude shipping; no wallet leaks); E1–E4 (watchdog clean on the honest state; detects a corrupted state row and never auto-corrects).
- Concurrency/races: covered by the re-run RRC/smoke suites under the new model.

## 6. Findings register (this work)

| ID | Severity | Finding | Root cause | Fix | Retest | Status |
|---|---|---|---|---|---|---|
| SR-1 | HIGH | Buyer-funded shipping seller-withdrawable between capture and booking (spec §11 violation) | Option B folded shipping into seller payable; split only at booking (T-EP1) | T1 three-way split at capture (this project) | 34/34 + 71/71 + 22/22 | FIXED |
| SR-2 | MED | Refunds debited the seller for shipping the seller never received separately | T5 had no shipping component | T5 `shippingReserveMinor` leg + decomposition | C2/C3/C6 PASS | FIXED |
| SR-3 | LOW | (self-caught during build) `releasedMinor` double-subtracted in the remaining equation | my initial reserve equation subtracted the released buffer out of the consumed amount | equation = `allocated − consumed − refunded`; released descriptive | E2 PASS | FIXED |
| SR-4 | LOW | (self-caught) watchdog equation query missed shipment-ref debits | T-EP1 refType is `shipment` | balance subquery joins order-ref credits + shipment-ref debits | E2 PASS | FIXED |

## 7. Remaining issues / business decisions (honest register)

1. **Legacy orders** (pre-cutover): shipping stays folded inside seller payable in their immutable journals — documented posture (spec §1/§14 honored: no rewrite, no backfill). Their refunds run the legacy path automatically (no reserve row ⇒ shippingReserve = 0).
2. **Reserve following partial refunds on live orders** holds the remaining shipping until the order terminalizes (regression fixture P documents this honest state) — a future policy decision could define timed release for `partially_refunded` terminal orders.
3. **Real-PSP surfaces** remain SIMULATED/NOT CONFIGURED (unchanged platform posture): PSP fee authenticity, settlement-report reconciliation, provider-side refund execution.
4. **Curlec Route**: no escrow/hold capability is claimed — the reserve is NOMOFEE-internal accounting only (spec §4.2 honored). The seller's external transfer allocation continues to follow the existing settlement-policy machinery.
5. **Return/exchange shipping fees** (T-03 fee machinery) ride the existing fee-bearer policy; the reserve only funds the original outbound leg — unchanged by design.

## 8. The spec's final questions — how the system answers them today

- Buyer paid? → `Order.totalMinor` + T1 gateway debit.
- Seller's share? → T1 seller-payable credit (excludes shipping/psp).
- NOMOFEE commission? → T1 commission credit.
- Collected for shipping? → T1 reserve credit + `ShippingReserve.allocatedMinor`.
- EasyParcel actually charged? → `Shipment.actualShippingMinor` + T-EP4.
- Reserve remaining? → `allocated − consumed − refunded` (watchdog-verified vs ledger).
- Shipping refunded / released? → `refundedMinor` / `releasedMinor` + T5/T-EP2 journals.
- Seller already paid their entitlement? → payout/transfer state machines (unchanged).
- Same obligation reversed/paid twice? → dedup keys, CAS claims, unique constraints + the new watchdog duplicate/imbalance checks — all re-verified.

**One buyer payment. Three explicit allocations. One authoritative double-entry ledger. Complete RRC and reversal awareness. No unexplained money movements.**
