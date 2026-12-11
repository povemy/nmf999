# Finance Vertical Audit — Cancellations / Returns / Refunds Policy vs. Features vs. Actual Flow

**Kind:** Deep, honest, vertical audit (policy clause → code path → live ledger evidence), modelled on the RLS-database audit method: every claim is traced down all three layers or explicitly flagged as not-live-proven.
**Trigger:** owner question — "does everything wired perfectly for the finance part of Refunds/Returns/Cancelled flow?" plus "what happens when Admin adjusts a Seller's Available wallet — how does the accounting work, who bears it, why does the feature exist?"
**Date:** 2026-12-12 (session convention; probes executed 2026-12-11 ~21:15 KL)
**Inputs verified:**

| Layer | Artifacts |
|---|---|
| Policy | `docs/policy/returns-refunds-cancellations-policy.md` (incl. Amendments A/B), `docs/finance/psp-and-fee-refund-policy.md`, `docs/finance-refund-policy.md` |
| Code | `src/lib/ledger.ts`, `cancel-refund-chain.ts`, `refund-processing.ts`, `collection-release.ts`, `affiliate.ts`, `psp-availability.ts`, `psp-refund.ts`, routes (`me/orders/[orderNumber]/cancel`, `store/returns/[id]/respond`, `store/orders/[id]/refund-request`, `admin/refunds/[id]/process`, `admin/wallets/[id]/adjust`, `admin/orders/[id]/psp-charge`, `webhooks/payments/process`) |
| Live DB | read-only probes `scripts/audit-finance-probe{,2,3}.ts` against the running database — all numbers below are live query output, not assumptions |

---

## 1. Executive verdict

**The ledger is internally perfect today, and every policy clause that has live traffic is wired exactly as specified.** Verified live: 66/66 ledger transactions balanced; zero wallet-cache drift across all 5 seller wallets; 11/11 processed refunds carry exactly-once T5 postings with correct commission reversals; all 9 cancelled orders are fully accounted (8 refunded in full through the C3/C4 chains, 1 correctly un-refunded because it was never paid); the fee top-up cap-widening works on live rows; the kill-switch/interlock machinery demonstrably engaged, then correctly disengaged, across the 2026-12-11 predicate refinement.

**Three areas are correct-by-code but carry ZERO live traffic** (affiliate commission reversal, PSP processing charges, real-PSP refund execution) — they are flagged as such below, not claimed as live-proven. **Two minor findings** (F-1 script-posted T6 rows missing from AdminAuditLog; F-2 one refund parked `approved` in the admin queue by the pre-refinement interlock) and **four informational notes**. No money-losing defect exists in the current data.

---

## 2. The money model in one page (context for every clause below)

Option B (licensed-PSP split): the platform does **not** custody buyer funds.

```
Buyer ──pays──► PSP (GATEWAY:{provider}, an ASSET = receivable)
                 │  payment confirmed (webhook)
                 ▼  T1 per order (exactly-once, dedup order_paid:order:{id})
   DR  GATEWAY:{p}            total
   CR  SELLER:{w}:PAYABLE     sellerNet − pspFee   (availableAt = hold: sentinel
   CR  REVENUE_COMMISSION     commission            under courier_collection rule)
   CR  AFFILIATE_LIABILITY    affiliate pool        (when attributed)
   CR  PSP_PASS_THROUGH       pspFee                (when provider reports it)

T2 settlement (dormant by default): DR BANK_MAIN | CR GATEWAY:{p}
T3 payout initiated:                DR SELLER:PAYABLE | CR PAYOUT_CLEARING
T4 payout confirmed:                DR PAYOUT_CLEARING | CR BANK_MAIN
T5 refund:                          DR SELLER:PAYABLE (seller share)
                                    DR REVENUE_COMMISSION (reversal)
                                    DR AFFILIATE_LIABILITY [+ DR PAYOUT_CLEARING for in-flight]
                                    CR GATEWAY:{p}  total refunded
T6 admin adjustment:                DR/CR SELLER:PAYABLE vs REVENUE_ADJUST
T8 PSP charge true-up:              DR SELLER:PAYABLE | CR PSP_PASS_THROUGH
```

**Live platform balances at probe time:** REVENUE_COMMISSION net credit **RM 469.54** (52 lines); REVENUE_ADJUST net debit **RM 2,059.40** (the cumulative platform-borne wallet adjustments — §6); AFFILIATE_LIABILITY **0 lines**; PSP_PASS_THROUGH **0 lines**; PAYOUT_CLEARING liability **RM 7,451.45** (= exactly the three `processing` payouts); BANK_MAIN **RM 116.40**; GATEWAY receivables **RM 6,644.25** across 5 providers.

**Timing answer (owner: "when will the platform deduct it from the seller?"):** the platform's commission is **frozen per item at checkout** (progressive pricing snapshots on `OrderItem`) and **booked at payment confirmation (T1)** — the seller's wallet credit is *net of commission* from the very first posting. The commission never sits in the seller's withdrawable balance for even a second; the payout hold only delays availability of the *net* proceeds (sentinel until courier collection / delivery / receipt backstops). PSP charges: at T1 when the provider reports the fee with the payment event, otherwise via the T8 admin true-up route (MFA-gated). Affiliate pool: carved from seller proceeds at T1 into AFFILIATE_LIABILITY. Payout (T3/T4) only ever moves already-net funds.

---

## 3. Vertical matrix — policy clause → code → live evidence → verdict

### 3.1 Cancellations

| Clause | Code anchor | Live evidence | Verdict |
|---|---|---|---|
| **C1 instant self-cancel gate** (paid ∧ unpacked, CAS race-safe) | `me/orders/[orderNumber]/cancel` — conditional `updateMany`, re-route on CAS loss | 5 buyer self-cancels processed (NM-103694, NM-100024, NM-103708, NM-103695, NM-103707) | **WIRED** |
| **C3 chain** (one tx: cancel → history → restock + InventoryLog + salesCount decrement → voucher restore → system Refund auto-approved → shared process core) | `cancel-refund-chain.ts` `executeCancelRefundChain` | Every cancelled order above: refund `processed`, `requestedBy=system`, T5 posted, commission reversal recorded | **WIRED** |
| **C3 kill-switch** (`orders.self_cancel_auto_refund`, default true) | `resolveAutoProcessGrant` → `getBoolSetting` | Setting unset → default true; no degradation events with `kill_switch` in the log | **WIRED** |
| **C3 PSP interlock** (Amendment A — auto-disable when real PSP active; never mutates the setting) | `psp-availability.ts` `isRealPspActive` (ON ∧ **staged credentials**, 2026-12-11 refinement) | Both states live-proven: NM-103698 degraded `psp_interlock` 08:45 (pre-refinement, when ON-but-uncredentialed providers still counted) — the exact owner-observed NM-103707 case; after the refinement, later cancels (10:07 onward) auto-processed. Today: providers stripe_my/curlec/ipay88 ON but **0 staged credentials** → interlock NOT engaged → auto-refund ACTIVE | **WIRED** (refinement verified in both states) |
| **C3 wallet-shortfall valve** (feasibility pre-check → fall back to request path; seller-share basis + release-into-refund) | `cancelRefundFeasible` + `releaseHoldIntoRefund` pre-step in `processRefundCore` | Every fresh-seller cancel since the fix processed with **zero float needed** (held credit matures into the refund); the one historical shortfall (NM-103693, seller-approved, old full-amount guard) used the documented T6 float and the RM 1.00 residual was reclaimed by the correction script | **WIRED** |
| **C4a seller approve on cancel-type** (valid only from `processing`; F1 fix) | `store/returns/[id]/respond` → `executeCancelRefundChain` (actor = seller) | NM-103693 refund `requestedBy=seller`, processed, linked to its (now resolved) cancel request | **WIRED** |
| **C4b admin missed-fulfilment path** (admin_review queue, resolve cancel_refund → existing process route; no auto-money) | `eligibleForAdminCancel` + admin resolve route | NM-103696: refund `requestedBy=admin`, processed, linked to resolved cancel request | **WIRED** |
| **Unpaid cancellations** (nothing was paid → nothing to refund) | expiry sweep (frozen) | NM-100011: cancelled with `paidAt=null`, **no T1, no refund** — correct | **WIRED** |

### 3.2 Refunds

| Clause | Code anchor | Live evidence | Verdict |
|---|---|---|---|
| **Money moves only through the locked shared core** (approve-before-process, cumulative cap, row locks, conditional claim) | `refund-processing.ts` `processRefundCore`; only two Refund-creation sites in the entire codebase (seller request route = `requested`; the C3/C4 chain = auto-`approved`) — crons never touch `Refund` | 11/11 processed refunds posted T5 exactly once (dedup `refund:refund:{id}`); no false-processed rows since the 2026-12-11 claim-ordering fix (NM-103693 case) | **WIRED** |
| **Commission reversal — proportional, from frozen snapshots, capped** | `deriveCommissionReversal` (progressive + legacy snapshots; capped at remaining reversible; fee top-up excluded from the base) | Every processed refund carries `commissionReversalMinor` (RM 42.50 reversed in total); NM-103708's historical over-derivation (194 vs 178 frozen) was code-fixed and the RM 0.16 reclaimed (Gap 1 correction, credited back to REVENUE_COMMISSION — correct account) | **WIRED** |
| **Affiliate reversal** (pool clamped, paid-entry recovery offsets, in-flight payout coordination C1.2/V-F8/F-1) | `affiliate.ts` `reverseAffiliateForRefund` + T5 4th-line family | **ZERO live affiliate orders** (AFFILIATE_LIABILITY has 0 lines; no attributed items) — machinery is code-verified and covered by the staging regression evidence, but has never moved live money in this database | **CODE-VERIFIED, NOT LIVE-PROVEN** |
| **PSP processing charges non-refundable on refunds** (seller-borne) | T5 posts no PSP line; `psp-and-fee-refund-policy.md` §4.2 | **Zero PSP charges exist live** (mock reports no `pspFeeMinor`: 0 T1 fee lines, 0 T8 true-ups) → currently refunds return the buyer's FULL order total and cost the seller only commission-reversed proceeds | **WIRED (policy); UNTESTED against live fees** |
| **PSP refund fee** (forward-compat: seller-borne via PSP_PASS_THROUGH, recorded on `Refund.pspRefundRef` / `pspRefundFeeMinor`) | schema fields exist; no adapter populates them yet | All refunds show `pspRefundRef=—, pspFee=—` — honest: not simulated until a real adapter ships | **FORWARD-COMPAT ONLY (documented limitation F9)** |
| **Over-refund cap** (+ receipted-fee widening for `refund_topup`) | `processRefundCore` cap + `feeAllowanceMinor` | NM-103703: refund RM 207 = RM 199 order + RM 8 receipted return-shipping fee; commission reversal (RM 3.11) derived from the item portion ONLY — the fee money reversed no commission | **WIRED** |
| **Buyer money-back mechanism + records** | Refund row (amount/status/reason/processedAt/reversals) + order status flip + `PaymentIntent.status=refunded` (full refunds) + buyer order-detail refunds payload + notification rows + T5's `CR GATEWAY` reducing the PSP receivable | Sample NM-103707 refund serialized to the buyer surface: `[{amountMinor:15800, status:"processed", reason:"…", processedAt:"…"}]` | **WIRED (ledger + records)** |
| **Platform commission refundability** | — | **Direct answer to the owner's assumption:** platform commission is **reversed proportionally on refunds** — a full refund returns 100% of the commission; there is NO non-refundable platform fee on cancellations/refunds today. The non-refundable items are (a) PSP processing charges (seller-borne, when they exist) and (b) shipping fees per the §5.6 bearer matrix. If the owner *wants* a keep-commission-on-buyer-fault-refunds model (common marketplace practice), that is an explicit policy decision to make — today's implementation is symmetric reversal | **WIRED (symmetric model)** |

### 3.3 Returns

| Clause | Code anchor | Live evidence | Verdict |
|---|---|---|---|
| **`refund_topup`** (seller-borne receipted fee rides T5) | respond route fee validation + `refund-request` route allowance + core `feeAllowanceMinor` | NM-103703 live (above); NM-103703's return request shows `feeBearer=seller, feeSettlement=refund_topup, returnFeeMinor=800` | **WIRED** |
| **`refund_deduction`** (buyer-borne fee nets out of the refund) | same machinery, negative direction | No live buyer-fault return yet (all live returns are seller-fault) | **CODE-VERIFIED, NOT LIVE-PROVEN** |
| **Evidence gate before reimbursement** (`shipping_receipt` required) | returns-policy validation | Live returns carry evidence; the awaiting_return request (wrong_item) is pre-receipt by design | **WIRED** |
| **Exchange fees — Phase 1 record-only** (`off_platform_recorded`, no wallet movement) | respond route `mark_fee_settled`; no T9 exists yet | No exchange requests live; no wallet movement possible on the exchange path by design | **WIRED as specified (record-only)** |
| **Inspection-gated release** (no auto-refund after delivery) | state machine `awaiting_return → inspecting → approved` | Live: one request in `awaiting_return` (wrong_item), NM-103703 completed the full inspection ladder to resolution | **WIRED** |

### 3.4 Admin wallet adjustment (T6) — owner question 1, answered in full

**What happens when you adjust a Seller's Available wallet:**

1. **Route:** `POST /api/admin/wallets/[id]/adjust` — RBAC cap `payouts.manage`, validates `amountMinor > 0`, `direction ∈ {credit, debit}`, mandatory `reason`. It reads wallet truth (ledger recomputation) before, posts, refreshes the cache after, and writes an `AdminAuditLog` row with before/after (including the seller's email).
2. **Ledger (T6, always balanced, deliberately NOT deduped — corrections are legitimately repeatable):**
   - **Credit** (seller +): `DR PLATFORM:REVENUE_ADJUST / CR SELLER:{w}:PAYABLE` with `availableAt = now` → the money is **immediately available** (no hold, instantly withdrawable).
   - **Debit** (seller −): `DR SELLER:{w}:PAYABLE / CR PLATFORM:REVENUE_ADJUST`. Note: there is **no floor guard** — a debit larger than the available balance takes it negative (mirrors how a real PSP recovers charges from future settlements; the negative balance offsets future earnings and is visible in wallet truth). Admins should debit with care.
3. **Who bears the delta: the PLATFORM.** `REVENUE_ADJUST` ("Manual Adjustments Revenue") is a platform revenue account. Every credit to a seller debits it (contra-revenue — the platform's net revenue shrinks by exactly the credited amount); every debit from a seller credits it. No bank movement happens at T6 time: when the seller later withdraws, T3/T4 move cash out of `BANK_MAIN` — so credited adjustments are ultimately funded by the platform's bank, and the REVENUE_ADJUST account is where the cost is booked so financial reporting shows it as what it is: a platform-borne cost, never seller money appearing from nowhere and never platform commission revenue.
4. **Live standing:** 7 T6 postings — 5 credits (RM 565.40 + RM 1,052.00 FIN-4 payout-lifecycle provisioning; RM 46.00 refund NM-100013 support; RM 300.00 return-refund E2E funding; **RM 97.00 the NM-103693 refund float**) and 2 debits (RM 0.16 + RM 1.00 — the 2026-12-12 correction reclaims). Net platform-borne: **RM 2,059.40**, exactly the REVENUE_ADJUST balance.
5. **Why the feature exists at all:** it is the **deliberate pressure-release valve of the "never silently create negative seller balances" invariant**. Three documented, legitimate uses: (a) **bridging refund shortfalls** — the INSUFFICIENT_WALLET error message literally instructs "Use Admin → Wallets → Adjust (T6) to bridge the shortfall, then process again", and live history shows exactly that use; (b) **post-payout refund recovery** (finance policy §4.6: refunds are blocked once funds are disbursed; the audited T6 is the recovery path); (c) **error correction / goodwill** — reclaiming mis-postings (the two reclaims) and compensating sellers for platform-caused issues without going through the PSP. Without it, a non-refundable PSP charge or an already-paid-out order would permanently strand a buyer's refund.

### 3.5 Fee-settlement integrity rules (§5.6 "money never commission-reverses shipping")

| Rule | Verdict |
|---|---|
| Commission/affiliate reversal derives from the item portion only (fee top-up excluded) | **WIRED** — `feeAllowanceMinor` subtracted in both `deriveCommissionReversal` and `reverseAffiliateForRefund`; live NM-103703 shows the exclusion |
| Bearer defaults by fault; seller may volunteer MORE, never less; cap `returns.max_fee_minor` | **WIRED** (respond-route guards; FEE_BEARER_TOO_LOW / FEE_ABOVE_CAP 409s E2E-verified in the build session) |
| Fees never touch commission revenue / payout statements | **WIRED** — fee money rides T5 amount only; PSP_PASS_THROUGH and REVENUE_COMMISSION are separate accounts by policy §1 |

---

## 4. Findings register (honest)

| # | Severity | Finding | Disposition |
|---|---|---|---|
| **F-1** | LOW | **3 of 7 T6 ledger postings have no AdminAuditLog row** (the RM 97 float credit + the two reclaims were posted via direct recipe/script calls, bypassing the route-level `auditAdmin`). The LEDGER record itself is complete and balanced for all 7 — only the admin-facing audit index is missing 3 rows. | Recommendation: any future out-of-route T6 posting must insert a matching AdminAuditLog row (or call a wrapper that does). Not retroactively backfilled — inventing history would be worse than the gap. |
| **F-2** | LOW | **NM-103698's refund (RM 97) sits `approved` in the admin queue** — degraded by the interlock at 08:45 on 2026-12-11, before the predicate refinement. The interlock no longer engages (0 staged credentials), but this refund was already parked. | Not a defect — the documented degraded path. Action: process it via Admin → Refunds (or reject) to close the loop. |
| **F-3** | INFO | **Zero live PSP charges** — the mock provider reports no `pspFeeMinor`, so "PSP fees are non-refundable and seller-borne" has never been exercised against live money. When a real PSP reports fees, seller shares on refunds grow by the non-refundable fee and the seller-share guard may again require T6 floats — that is by design, but expect it. | Accepted (sandbox); watch at real-PSP onboarding. |
| **F-4** | INFO | **Zero live affiliate traffic** — the entire affiliate reversal machinery (pool, paid-entry recovery, in-flight payout coordination) is code-verified but has never moved live money in this DB. | Accepted; the staging regression evidence covers the machinery. |
| **F-5** | INFO | **3 payouts stuck `processing` since 2026-12-07** (PO-100036/37/38, total RM 7,451.45 = exactly the PAYOUT_CLEARING balance). Sandbox test artifacts — the lifecycle was verified with PO-100001 (`paid`). | Optional cleanup: complete or fail them in the admin payouts console. |
| **F-6** | INFO | **Buyer "money back" is ledger-and-records only while no real PSP is credentialed** — no external payment rail moves funds; the buyer sees the refund record, order status and PaymentIntent flip. When a real PSP connects: the interlock auto-degrades instant refunds to admin processing until PSP refund-push adapters ship (documented limitation F9), then `pspRefundRef`/`pspRefundFeeMinor` get populated (refund fee seller-borne via PSP_PASS_THROUGH). | By design; roadmap item, not a wiring defect. |

**What survived the audit with zero findings:** ledger balance integrity (66/66), wallet cache truth (0 drift), exactly-once T1/T5 dedup discipline, the over-refund cap incl. fee-allowance widening, the C1–C4b routing, the kill-switch + interlock in both historical states, the release-into-refund pre-step, the seller-share wallet guard, the T6 accounting model, the two-writers-only collectedAt / one-mutator-only hold invariants, and the frozen no-cron-touches-refunds invariant (only two Refund-creation sites exist in the codebase; neither is a cron).

---

## 5. Simulated vs. real — the honesty table

| Mechanism | Today (sandbox, 0 staged PSP credentials) | After real-PSP onboarding |
|---|---|---|
| Buyer payment | mock rails, ledger money | real capture at provider |
| Instant-cancel auto-refund | ACTIVE (interlock not engaged) | **auto-degrades to admin process** (interlock engages on staged creds — fail-closed) |
| Refund execution | ledger-only (T5 + records) | ledger T5 + (roadmap) PSP refund push via adapter; refund fee recorded on the Refund row, seller-borne |
| PSP processing charges | none reported (0 lines) | T1-attached or T8 true-up, seller-borne, non-refundable |
| Affiliate reversal | machinery idle (0 traffic) | same machinery, live |
| Admin wallet adjustment | ledger + audit (no bank movement) | same books; real cash leaves via payouts |

---

## 6. Reproducibility

```
bun scripts/audit-finance-probe.ts    # integrity, balances, refunds+T5, T6, cancels, drift, affiliate, PSP, settings, returns
bun scripts/audit-finance-probe2.ts   # interlock condition, legacy order, degraded trail, buyer records, audit log, payouts, settlements, fee top-ups
bun scripts/audit-finance-probe3.ts   # REVENUE_ADJUST reconciliation, AdminAuditLog coverage
```

All three are read-only. Expected output at the time of writing: 66 txns / 0 unbalanced / 0 drift / 11 of 12 refunds processed with T5 / 1 approved (NM-103698) / REVENUE_ADJUST net RM 2,059.40.
