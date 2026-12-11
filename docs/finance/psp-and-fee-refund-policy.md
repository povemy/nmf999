# PSP Charges & Fee Reversal — Accounting Policy

**Introduced:** 2026-12-05 (progressive pricing refactor)
**Scope:** Platform fee reversals on refunds, PSP processing charges, campaign discounts
**Status:** Active policy — implemented in the ledger recipes (T1/T5/T8) and the refund flow

---

## 1. Account separation (non-negotiable)

| Account | Purpose | Direction |
|---|---|---|
| `PLATFORM:REVENUE_COMMISSION` | NOMOFEE platform fee revenue ONLY | Credited at T1 (order paid), debited at T5 (refund reversal) |
| `PLATFORM:PSP_PASS_THROUGH` | Actual PSP processing charges borne by SELLERS | Credited at T1 (fee reported with the payment event) or T8 (settlement true-up) |

**Rules:**
1. PSP charges are **never** platform revenue and **never** platform expense — they are a seller-borne pass-through.
2. Platform fee revenue and PSP charges are **never combined** in financial reporting (`/api/admin/pricing/revenue-summary` reports them as separate lines).
3. The platform **never invents provider rates** — estimated PSP figures exist only in seller-facing previews, only when an administrator configures them from a real provider price sheet (`psp.fee_estimates` Setting), and are always labelled as estimates.

## 2. Seller settlement formula

```
Seller gross eligible proceeds
− NOMOFEE platform fee (progressive, per seller order, min RM1)
− actual PSP processing charge (when reported by the provider)
− other explicitly disclosed deductions
= seller net settlement
```

## 3. PSP charge recognition

| When the provider reports the fee | Mechanism |
|---|---|
| With the payment event (webhook `pspFeeMinor`) | T1 books it directly: seller payable credit is reduced by the fee and `PLATFORM:PSP_PASS_THROUGH` is credited. A group-level fee is allocated across the group's orders proportionally by order total. |
| At settlement / via PSP statement | **T8 true-up** (`psp_charge` txn, dedup key `psp_fee:order:{orderId}:{seq}`): DR `SELLER:{walletId}:PAYABLE` / CR `PLATFORM:PSP_PASS_THROUGH`. Recorded by admin reconciliation (`POST /api/admin/orders/[id]/psp-charge`, cap `payouts.manage` + MFA) or a future settlement webhook. |

A T8 debit may take a seller's available balance negative when funds were already paid out — this mirrors how a real PSP recovers charges from the next settlement. It is **never** a silent clawback of disbursed funds; the negative balance simply offsets future earnings and is visible in wallet truth.

## 4. Refunds & reversals

1. **Platform fee:** reversed **proportionally** on refunds (existing T5 behaviour). With progressive pricing, the per-item frozen `commissionMinor` snapshots (allocated shares of the order-level fee) drive the reversal — `deriveCommissionReversal` reads the frozen `breakdownJson` (BOTH the legacy percent snapshot and the progressive `pricing_mode:"progressive"` snapshot, 2026-12-12 fix), so the reversal matches what was actually charged, including the RM1 minimum share and campaign-capped amounts. Receipted return-shipping fee top-ups (`refund_topup`) are excluded from the reversal base — only merchandise value reverses commission/affiliate money (audit Gap 8 fix).
2. **PSP charges: NOT reversed on refunds.** Payment providers do not return processing fees for refunded transactions; the seller bears the processing cost of a refunded order. This matches the seller-borne PSP cost model. (Documented deviation from a symmetric reversal — deliberate.)
3. **PSP REFUND FEES (2026-12-12 rule, forward-compat):** real providers typically charge a fee to EXECUTE a refund. Bearer: **seller** — same as the original processing charge (the platform never absorbs provider fees). When a real PSP adapter reports a refund fee it is recorded on `Refund.pspRefundFeeMinor` (with the provider's refund reference on `Refund.pspRefundRef`) and settled through `PLATFORM:PSP_PASS_THROUGH` (T8 family, `psp_charge` txn) — never into platform revenue, mirroring §2's account separation. Until a real adapter ships, refunds are ledger-only (documented limitation F9) and no refund fee is simulated.
4. **Campaign discounts:** the refund reversal is based on the fee **actually charged** (the capped amount), never the standard fee that would have applied without the campaign.
5. **Partial refunds:** proportional per-item reversal with cumulative cap ≤ order total (existing `OVER_REFUND` guard) — no duplicate reversals (per-Refund-row T5 dedup key `refund:refund:{refundId}`).
6. **Post-payout refunds:** remain blocked; recovery path is the audited T6 admin wallet adjustment. **2026-12-12 sizing note (audit Gap 2 fix):** the wallet sufficiency guard is now on the SELLER-SHARE basis (see docs/finance-refund-policy.md §3), so a T6 bridge only ever needs to cover `seller share − available` — exactly what T5 then debits. A full-amount float can no longer strand its reversal portion in the seller wallet; the historical leak (NM-103693, RM1.00) was reclaimed by `scripts/finance-correction-2026-12-12.ts`.

## 5. Historical preservation

- Orders priced under any fee configuration keep their frozen `OrderItem` snapshots and `Order.feeConfigVersion` trace forever — never recomputed, never backfilled.
- Fee configuration changes are new **versions** (`PlatformFeeConfig`); activation is exclusive and audited.
- Legacy (pre-refactor) orders retain their original percent/fixed snapshots and settle under the original rules.

## 6. Legal-sensitive items (for review)

- The "PSP fees non-refundable on refunds" clause should be reflected in the seller agreement and the customer-facing refund policy once published.
- Estimated-vs-actual PSP charge differences must be disclosed to sellers in settlement statements (estimate display already carries the disclosure note).
