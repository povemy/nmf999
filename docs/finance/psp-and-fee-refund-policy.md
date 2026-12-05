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

1. **Platform fee:** reversed **proportionally** on refunds (existing T5 behaviour). With progressive pricing, the per-item frozen `commissionMinor` snapshots (allocated shares of the order-level fee) drive the reversal — `deriveCommissionReversal` reads the frozen `breakdownJson`, so the reversal matches what was actually charged, including the RM1 minimum share and campaign-capped amounts.
2. **PSP charges: NOT reversed on refunds.** Payment providers do not return processing fees for refunded transactions; the seller bears the processing cost of a refunded order. This matches the seller-borne PSP cost model. (Documented deviation from a symmetric reversal — deliberate.)
3. **Campaign discounts:** the refund reversal is based on the fee **actually charged** (the capped amount), never the standard fee that would have applied without the campaign.
4. **Partial refunds:** proportional per-item reversal with cumulative cap ≤ order total (existing `OVER_REFUND` guard) — no duplicate reversals (per-Refund-row T5 dedup key `refund:refund:{refundId}`).
5. **Post-payout refunds:** remain blocked; recovery path is the audited T6 admin wallet adjustment (unchanged).

## 5. Historical preservation

- Orders priced under any fee configuration keep their frozen `OrderItem` snapshots and `Order.feeConfigVersion` trace forever — never recomputed, never backfilled.
- Fee configuration changes are new **versions** (`PlatformFeeConfig`); activation is exclusive and audited.
- Legacy (pre-refactor) orders retain their original percent/fixed snapshots and settle under the original rules.

## 6. Legal-sensitive items (for review)

- The "PSP fees non-refundable on refunds" clause should be reflected in the seller agreement and the customer-facing refund policy once published.
- Estimated-vs-actual PSP charge differences must be disclosed to sellers in settlement statements (estimate display already carries the disclosure note).
