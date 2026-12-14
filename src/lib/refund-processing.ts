// ============================================================================
// REFUND PROCESSING CORE — the ONE shared money-move implementation (extracted
// from /api/admin/refunds/[id]/process per the returns spec §6 Phase 1:
// "reuse refund-process internals — extract a shared helper … rather than
// duplicating").
// ----------------------------------------------------------------------------
// CALLERS:
//   1. POST /api/admin/refunds/[id]/process — the admin route (unchanged
//      semantics: order flips to refunded/partially_refunded);
//   2. the C3 instant-cancel chain (buyer pre-packing self-cancel — system
//      actor, order flips to cancelled by the cancel chain itself);
//   3. the C4b admin cancellation resolve (missed-fulfilment path — same shape
//      as C3 with an admin actor).
//
// GLOBAL GUARD RULES (unchanged from the admin route):
//   1. T5 + refund status claim + ALL order bookkeeping commit in ONE tx.
//   2. Order/Wallet row locks make the step race-safe; the loser gets 409.
//   3. Cumulative refunds re-validated against the order total under the lock.
//   4. Wallet sufficiency from LEDGER TRUTH before T5 — negative seller
//      balances are never silently created.
// NEW (2026-12-12 policy build):
//   • `releaseHoldIntoRefund` PRE-STEP — when the order's T1 payout hold is
//     still sentinel, it matures into the refund first so the debit nets
//     against the held credit (seller's other funds never touched; shortfall
//     impossible for pre-release cancellations).
//   • Auto-resolve of the linked ReturnRequest (audit F6): processing a
//     refund whose returnRequestId points at an APPROVED request resolves it.
//   • `orderStatusMode: "keep"` — the cancel chains flip the order to
//     `cancelled` themselves; only the admin route uses the
//     refunded/partially_refunded flip.
// ============================================================================

import { db } from "@/lib/db";
import type { Prisma } from "@prisma/client";
import { ApiError, transitionOrder } from "@/lib/api";
import { postRefund, walletTruth } from "@/lib/ledger";
import { assertRefundsAllowed } from "@/lib/finint/containment";
import { reverseAffiliateForRefund } from "@/lib/affiliate";
import { allocateProportionally, divHalfUp, formatMinor } from "@/lib/money";
import { decomposeRefundShipping, applyReserveRefund } from "@/lib/shipping-reserve";
import { releaseHoldIntoRefund, findOrderPaidCreditLine, HOLD_SENTINEL_DATE } from "@/lib/collection-release";

/** Shape of the M09 commission snapshot stored on OrderItem.breakdownJson at
 *  checkout (src/lib/commission.ts breakdown object). Only the fields needed
 *  to reconstruct the customer-paid gross per line are declared. */
type StoredBreakdown = {
  pricing_mode?: unknown;
  percent_part?: unknown;
  fixed_fee_allocated?: unknown;
  line_fee_allocated?: unknown;
  discount_allocated?: unknown;
  shipping_allocated?: unknown;
};

/** Parse a stored breakdownJson. Accepts BOTH snapshot formats written by
 * commission.ts at checkout:
 * - LEGACY percent mode: { percent_part, fixed_fee_allocated, … }
 * - PROGRESSIVE mode (the ACTIVE launch pricing): { pricing_mode:
 * "progressive", line_fee_allocated, order_fee_minor, … } — 2026-12-12
 * finance audit Gap 1: progressive rows used to be rejected here, so every
 * refund reversal for the active pricing mode fell through to the uncapped
 * legacy-percent fallback (live counter-evidence NM-103708: reversal 194
 * against a frozen commission of 178).
 * Returns null for absent/foreign snapshots — callers fall back to the
 * pre-FIN-3a single-item percent rule. */
export function parseStoredBreakdown(json: string): StoredBreakdown | null {
  try {
    const v = JSON.parse(json) as StoredBreakdown;
    if (!v || typeof v !== "object" || Array.isArray(v)) return null;
    const num = (x: unknown) => typeof x === "number" && Number.isFinite(x);
    if (!num(v.discount_allocated) || !num(v.shipping_allocated)) return null;
    const legacy = num(v.percent_part) && num(v.fixed_fee_allocated);
    const progressive = v.pricing_mode === "progressive" && num(v.line_fee_allocated);
    return legacy || progressive ? v : null;
  } catch {
    return null;
  }
}

export type RefundItem = {
  id: string;
  lineSubtotalMinor: number;
  commissionPercent: number;
  commissionMinor: number;
  refundedMinor: number;
  breakdownJson: string;
};

export type CommissionReversalDerivation = {
  commissionReversalMinor: number;
  /** Which rule produced the number — recorded in the audit log for traceability. */
  rule: "breakdown_snapshot_proportional" | "single_item_percent_legacy";
};

/**
 * FIN-3a commission-reversal composition (fixes the single-item-percent gap).
 * RULE (breakdown path): refund allocated across items proportional to
 * customer-paid gross (same helper + remainder-to-largest-line rule as
 * checkout); per item reversal_i = divHalfUp(alloc_i × commissionMinor_i,
 * gross_i), clamped to [0, refundAmountMinor] and capped at remaining
 * reversible commission. A FULL refund reproduces the stored composition.
 * FALLBACK (legacy rows without valid snapshots): pre-FIN-3a behavior,
 * byte-compatible. See the admin process route doc block for the full rule.
 */
export function deriveCommissionReversal(input: {
  refundAmountMinor: number;
  items: RefundItem[];
  /** Σ commissionReversalMinor of prior PROCESSED refunds on this order. */
  priorProcessedReversalMinor: number;
  /** Receipted return-shipping fee folded into this refund (refund_topup) —
   * NOT commissionable merchandise value, subtracted first (audit Gap 8:
   * reversals used to derive from the full amount including fee top-ups). */
  feeAllowanceMinor?: number;
}): CommissionReversalDerivation {
  const { items, priorProcessedReversalMinor } = input;
  const commissionableRefundMinor = Math.max(0, input.refundAmountMinor - Math.max(0, input.feeAllowanceMinor ?? 0));
  if (items.length === 0 || commissionableRefundMinor <= 0) {
    return { commissionReversalMinor: 0, rule: "single_item_percent_legacy" };
  }

  const breakdowns = items.map((it) => parseStoredBreakdown(it.breakdownJson));
  const allSnapshotsValid = breakdowns.every((b) => b !== null);

  if (!allSnapshotsValid) {
    const item = items.find((it) => it.lineSubtotalMinor - it.refundedMinor > 0) ?? items[0];
    const orderCommissionMinor = items.reduce((s, it) => s + it.commissionMinor, 0);
    const remainingReversible = Math.max(0, orderCommissionMinor - priorProcessedReversalMinor);
    // Legacy fallback — now capped like the snapshot path (the old uncapped
    // percent rule could over-reverse past the commission ever charged).
    const raw = Math.round((commissionableRefundMinor * item.commissionPercent) / 100);
    return {
      commissionReversalMinor: Math.min(Math.max(0, raw), commissionableRefundMinor, remainingReversible),
      rule: "single_item_percent_legacy",
    };
  }

  const grossArr = items.map((it, i) => {
    const bd = breakdowns[i] as StoredBreakdown;
    // R-04 fix: weights follow REMAINING (not-yet-refunded) merchandise value —
    // the same basis as the money split below — so an item-specific partial
    // refund reverses THAT item's commission instead of spreading across items
    // that keep their value (mixed per-line effective rates made the spread
    // misattribute the reversal).
    const gross = it.lineSubtotalMinor - (bd.discount_allocated as number) + (bd.shipping_allocated as number) - it.refundedMinor;
    return Math.max(0, gross);
  });

  const allocs = allocateProportionally(commissionableRefundMinor, grossArr);

  let total = 0;
  for (let i = 0; i < items.length; i++) {
    if (grossArr[i] <= 0 || allocs[i] <= 0) continue;
    total += divHalfUp(allocs[i] * items[i].commissionMinor, grossArr[i]);
  }

  const orderCommissionMinor = items.reduce((s, it) => s + it.commissionMinor, 0);
  const remainingReversible = Math.max(0, orderCommissionMinor - priorProcessedReversalMinor);
  total = Math.min(Math.max(0, total), commissionableRefundMinor, remainingReversible);

  return { commissionReversalMinor: total, rule: "breakdown_snapshot_proportional" };
}

export type ProcessRefundCoreInput = {
  refundId: string;
  /** Stale pre-reads for ids/labels (everything money-relevant is re-read under the lock). */
  orderId: string;
  orderNumber: string;
  walletId: string;
  /** "refunded_status" (admin route) | "keep" (cancel chains — they flip the
   *  order to cancelled themselves). */
  orderStatusMode: "refunded_status" | "keep";
  /** History/audit actor for the optional order status flip. */
  actor?: string;
  /** Pre-step: release a sentinel payout hold INTO the refund (default true —
   *  both the admin route and the cancel chains want it; the C3 pre-check
   *  also runs it separately to decide wallet feasibility BEFORE cancelling). */
  releaseHold?: boolean;
  /** The tx this core runs in (REQUIRED — the whole point is one atomic tx). */
  tx: Prisma.TransactionClient;
};

export type ProcessRefundCoreResult = {
  txnId: string;
  totalRefunded: number;
  fullyRefunded: boolean;
  commissionReversalMinor: number;
  reversalRule: "breakdown_snapshot_proportional" | "single_item_percent_legacy";
  holdReleasedIntoRefund: boolean;
};

/**
 * The money-move core — MUST be called inside a db.$transaction. Serializes on
 * the Order and Wallet rows, re-validates everything from fresh reads, claims
 * the refund (status → processed), posts T5 and does the order bookkeeping.
 * Throws ApiError (409/400) on any guard failure — the caller's tx rolls back.
 */
export async function processRefundCore(input: ProcessRefundCoreInput): Promise<ProcessRefundCoreResult> {
  const { tx } = input;

  // ---- FININT CONTAINMENT GATE (Phase 5): an active order_refunds containment
  // for this order blocks EVERY refund money move on it — 423 propagates up and
  // the caller's tx rolls back. Runs FIRST (committed-state read on the plain
  // client — no lock interaction with the row locks taken below).
  await assertRefundsAllowed(input.orderId, input.orderNumber);

  // ---- Serialize concurrent refund processing per order.
  await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${input.orderId} FOR UPDATE`;

  // ---- Re-read under the lock: fresh statuses/amounts.
  const fresh = await tx.order.findUnique({
    where: { id: input.orderId },
    include: { items: { orderBy: { id: "asc" } }, refunds: true },
  });
  if (!fresh) throw new ApiError(404, "NOT_FOUND", "Order not found");
  const freshRefund = fresh.refunds.find((r) => r.id === input.refundId);
  if (!freshRefund) throw new ApiError(404, "NOT_FOUND", "Refund not found");
  if (freshRefund.status === "processed") throw new ApiError(409, "ALREADY_PROCESSED", "Refund already processed");
  if (freshRefund.status === "rejected") throw new ApiError(409, "CONFLICT", "Rejected refund cannot be processed");
  if (freshRefund.status !== "approved") {
    throw new ApiError(409, "NOT_APPROVED", "Refund must be approved before processing (approve first, then process)");
  }

  // ---- Authoritative cumulative cap (fresh data, under the lock).
  // RETURNS FEE TOP-UP (§5.6, 2026-12-12): a refund linked to an APPROVED
  // return with seller-borne settlement (refund_topup) legitimately exceeds
  // the order total by the receipted return-shipping fee — the cap widens by
  // exactly that fee. Every other refund stays capped at the order total.
  // BUYER-BORNE DEDUCTION (T-03 fix): a refund_deduction settlement (buyer
  // pays the return fee) LOWERS the ceiling by the fee — the buyer's refund
  // nets the fee off, so the fee stays with the seller and is recorded as
  // settled when the refund lands. Previously the deduction was recorded but
  // never enforced (the buyer received the gross amount).
  let feeAllowanceMinor = 0;
  let feeDeductionMinor = 0;
  if (freshRefund.returnRequestId) {
    const linked = await tx.returnRequest.findUnique({
      where: { id: freshRefund.returnRequestId },
      select: { feeSettlement: true, returnFeeMinor: true, status: true },
    });
    if (linked?.status === "approved" && linked.feeSettlement === "refund_topup") {
      feeAllowanceMinor = Math.max(0, linked.returnFeeMinor ?? 0);
    }
    if (linked?.status === "approved" && linked.feeSettlement === "refund_deduction") {
      feeDeductionMinor = Math.max(0, linked.returnFeeMinor ?? 0);
    }
  }
  const priorCommitted = fresh.refunds
    .filter((r) => r.id !== freshRefund.id && (r.status === "approved" || r.status === "processed"))
    .reduce((s, r) => s + r.amountMinor, 0);
  const cumulativeRefunded = priorCommitted + freshRefund.amountMinor;
  if (cumulativeRefunded > fresh.totalMinor + feeAllowanceMinor - feeDeductionMinor) {
    throw new ApiError(
      409,
      "OVER_REFUND",
      `Over-refund blocked: cumulative refunds (${formatMinor(cumulativeRefunded, fresh.currency)}) would exceed the order total${feeAllowanceMinor > 0 ? " + receipted return-shipping fee" : ""}${feeDeductionMinor > 0 ? " − buyer-borne return fee (refund_deduction nets the fee off)" : ""} (${formatMinor(fresh.totalMinor + feeAllowanceMinor - feeDeductionMinor, fresh.currency)})`
    );
  }

  // ---- Serialize against every other wallet-affecting flow.
  await tx.$queryRaw`SELECT id FROM "Wallet" WHERE id = ${input.walletId} FOR UPDATE`;

  // ---- FULL-REMAINING detection + RELEASE-INTO-REFUND pre-step (X-09/R-01/
  // L-02 fix). The hold may ONLY mature into a refund that refunds the ENTIRE
  // remaining merchandise value — a partial refund must NEVER release the
  // seller's payout hold (the old pre-step released the whole hold for ANY
  // refund amount: a RM0.01 partial refund made 100% of the held payout
  // spendable before delivery). The guard runs BEFORE the release so a
  // degraded refund leaves the hold intact (previously the release committed
  // even when the wallet check then failed).
  const merchandiseRefunded = priorCommitted + Math.max(0, freshRefund.amountMinor - feeAllowanceMinor);
  const isFullRemainingRefund = merchandiseRefunded >= fresh.totalMinor;
  let holdReleasedIntoRefund = false;
  let sentinelBoost = 0;
  if (isFullRemainingRefund && input.releaseHold !== false) {
    const line = await findOrderPaidCreditLine(input.orderId, tx);
    if (line && line.availableAt && line.availableAt.getTime() >= HOLD_SENTINEL_DATE.getTime()) {
      sentinelBoost = line.amountMinor;
    }
  }

  // PSP-FEE TOLERANCE (L-03 fix): the seller-borne non-refundable PSP charge is
  // the ONE legitimate shortfall source on a full refund — the held credit is
  // net of the fee while the seller share is not. The wallet may go negative
  // by EXACTLY the frozen fee (recorded seller indebtedness that offsets
  // future earnings), never by more, and never as a platform-funded T6 top-up
  // (the old recovery path made the platform absorb a seller-borne fee).
  const pspFeeTolerance = Math.max(0, fresh.pspFeeMinor ?? 0);

  // ---- THREE-COMPONENT REVERSAL (spec §8, 2026-12-14): decompose the refund
  // amount against the FROZEN snapshot + the order's shipping reserve. The
  // buyer's shipping money that was allocated to PLATFORM:SHIPPING_RESERVE
  // at capture is returned FROM THE RESERVE (DR SHIPPING_RESERVE) — the seller
  // is NOT debited for it. Rule: merchandise first (capped by remaining
  // refundable merchandise, the same frozen base the allocation loop uses),
  // then the receipted fee allowance, then whatever lies beyond is the
  // shipping component, capped at the reserve's REMAINING balance (legacy
  // orders have no reserve row ⇒ 0 ⇒ byte-compatible legacy behavior; a
  // consumed/exhausted reserve ⇒ the shipping part rides the seller side
  // exactly as before — post-consumption shipping refunds are the seller's
  // contractual obligation under the RRC policy).
  const shippingDecomposition = await decomposeRefundShipping({
    orderId: input.orderId,
    refundAmountMinor: freshRefund.amountMinor,
    feeAllowanceMinor,
    items: fresh.items.map((it) => ({ lineSubtotalMinor: it.lineSubtotalMinor, refundedMinor: it.refundedMinor })),
    tx,
  });
  const shippingReserveMinor = shippingDecomposition.shippingReserveMinor;

  // ---- Wallet sufficiency BEFORE the processed-claim (2026-12-11 fix).
  // The claim used to run FIRST, which was safe for the admin route (an
  // INSUFFICIENT_WALLET throw there rolls the whole tx back) but FALSE for
  // the C3 cancel chain, which SWALLOWS that ApiError inside its own
  // transaction: the swallowed error still committed the claim, marking the
  // refund "processed" with NO money ever moving (no T5, no buyer credit —
  // the owner-observed NM-103693 false-processed refund). Checking BEFORE
  // claiming means a degraded chain leaves the refund honestly "approved"
  // for the documented admin recovery (T6-adjust, then process).
  //
  // 2026-12-12 SELLER-SHARE BASIS (finance audit Gap 3): T5 debits the seller
  // wallet ONLY the seller share (amount − commission reversal − affiliate
  // reversal) — the commission reversal hits PLATFORM:REVENUE_COMMISSION and
  // the affiliate reversal hits PLATFORM:AFFILIATE_LIABILITY/PAYOUT_CLEARING,
  // both credited at T1 and reversed symmetrically. Guarding the FULL refund
  // amount against the seller wallet was over-conservative in a way that
  // broke the product: any seller without spare balance (i.e. every fresh
  // seller — their held credit is net-of-commission) failed the check, so
  // instant cancels silently degraded to seller-review, and the admin T6
  // recovery topped up the FULL amount while T5 only debited the share,
  // permanently gifting the difference to the wallet (Gap 2). Guarding the
  // seller share is exactly sufficient for ledger integrity: the wallet can
  // never go negative because T5's wallet debit IS the seller share.
  const truth = await walletTruth(input.walletId, tx);
  // Provisional commission reversal (pure derivation, reused after the claim
  // so the guard and T5 can never disagree).
  const priorProcessedReversalFresh = fresh.refunds
    .filter((r) => r.id !== freshRefund.id && r.status === "processed")
    .reduce((s, r) => s + r.commissionReversalMinor, 0);
  const reversal = deriveCommissionReversal({
    refundAmountMinor: freshRefund.amountMinor,
    items: fresh.items,
    priorProcessedReversalMinor: priorProcessedReversalFresh,
    feeAllowanceMinor,
  });
  const commissionReversalMinor = reversal.commissionReversalMinor;

  // Provisional affiliate reversal — UPPER BOUND of the mutating reversal
  // (min(commissionable refund, remaining reversible pool)), so the guard is
  // conservative: provisional seller share ≤ actual seller share.
  const priorAffiliateReversalFresh = fresh.refunds
    .filter((r) => r.id !== freshRefund.id && r.status === "processed")
    .reduce((s, r) => s + r.affiliateReversalMinor, 0);
  const orderAffiliatePool = fresh.items.reduce((s, it) => s + it.affiliatePoolMinor, 0);
  const commissionableRefundMinor = Math.max(0, freshRefund.amountMinor - feeAllowanceMinor);
  const affiliateUpperBound = Math.min(
    commissionableRefundMinor,
    Math.max(0, orderAffiliatePool - priorAffiliateReversalFresh)
  );
  const provisionalSellerShare = Math.max(
    0,
    freshRefund.amountMinor - commissionReversalMinor - affiliateUpperBound - shippingReserveMinor
  );
  if (truth.availableMinor + sentinelBoost + pspFeeTolerance < provisionalSellerShare) {
    throw new ApiError(
      409,
      "INSUFFICIENT_WALLET",
      `Seller available balance (${formatMinor(truth.availableMinor, fresh.currency)}) cannot absorb this refund's seller share (${formatMinor(provisionalSellerShare, fresh.currency)}).`
    );
  }

  // Release the sentinel hold INTO this full-remaining refund (only now — after
  // the guard passed, so a degraded refund never releases the hold).
  if (sentinelBoost > 0) {
    const release = await releaseHoldIntoRefund({ orderId: input.orderId, tx, actor: "refund_processor" });
    holdReleasedIntoRefund = release.released;
  }

  // ---- Conditional claim (FIN-2a atomic-claim pattern) — only after the
  // refund is known to be payable.
  const claim = await tx.refund.updateMany({
    where: { id: freshRefund.id, status: { not: "processed" } },
    data: { status: "processed", processedAt: new Date() },
  });
  if (claim.count === 0) throw new ApiError(409, "ALREADY_PROCESSED", "Refund already processed (concurrent update)");

  // ---- Affiliate reversal (mutating — flips entries, coordinates payouts).
  // Same derivation family as the commission reversal, clamped to the pool,
  // and likewise excluding the receipted fee top-up from its base (Gap 8).
  const affiliateReversal = await reverseAffiliateForRefund(tx, {
    refundId: freshRefund.id,
    orderId: input.orderId,
    refundAmountMinor: freshRefund.amountMinor,
    feeAllowanceMinor,
    items: fresh.items,
    priorAffiliateReversalMinor: priorAffiliateReversalFresh,
  });

  // Safety net: the mutating affiliate reversal can only come in AT or BELOW
  // the upper bound used by the guard, so this never trips in practice — but
  // if it ever did, rolling the tx back is strictly safer than overdrafting.
  const actualSellerShare = Math.max(
    0,
    freshRefund.amountMinor - commissionReversalMinor - affiliateReversal.affiliateReversalMinor - shippingReserveMinor
  );
  if (truth.availableMinor + sentinelBoost + pspFeeTolerance < actualSellerShare) {
    throw new ApiError(
      409,
      "INSUFFICIENT_WALLET",
      `Seller available balance (${formatMinor(truth.availableMinor, fresh.currency)}) cannot absorb this refund's seller share (${formatMinor(actualSellerShare, fresh.currency)}).`
    );
  }

  // ---- T5 — ledger refund (balanced), dedupKey `refund:refund:{refundId}`.
  // R-10 fix: the GATEWAY credit is capped at the commissionable portion — the
  // fee top-up never passed through the payment gateway, so crediting it to
  // GATEWAY would overstate the provider receivable. The top-up credits
  // PLATFORM:BANK_MAIN (platform cash out, funded by the seller-payable debit).
  const txn = await postRefund({
    orderId: input.orderId,
    orderNumber: input.orderNumber,
    walletId: input.walletId,
    provider: fresh.paymentProvider ?? "fpx_toyyibpay",
    amountMinor: freshRefund.amountMinor,
    commissionReversalMinor,
    affiliateReversalMinor: affiliateReversal.affiliateReversalMinor,
    affiliateClearingMinor: affiliateReversal.affiliateClearingMinor,
    feeAllowanceMinor,
    shippingReserveMinor,
    refundId: freshRefund.id,
    tx,
  });

  await tx.refund.update({
    where: { id: freshRefund.id },
    data: {
      commissionReversalMinor,
      affiliateReversalMinor: affiliateReversal.affiliateReversalMinor,
      shippingReversalMinor: shippingReserveMinor,
    },
  });

  // Reserve state bookkeeping (spec §8.5): the reserve-sourced portion of this
  // refund is consumed FROM the reserve — in the same transaction as T5, so
  // the ledger line and the state row can never disagree. The refund's own
  // claim CAS upstream makes this exactly-once per refund.
  await applyReserveRefund(tx, input.orderId, shippingReserveMinor);

  // ---- Order bookkeeping.
  const priorProcessed = fresh.refunds
    .filter((r) => r.id !== freshRefund.id && r.status === "processed")
    .reduce((s, r) => s + r.amountMinor, 0);
  const totalRefunded = priorProcessed + freshRefund.amountMinor;
  const fullyRefunded = totalRefunded >= fresh.totalMinor;

  if (input.orderStatusMode === "refunded_status") {
    await transitionOrder({
      orderId: input.orderId,
      toStatus: fullyRefunded ? "refunded" : "partially_refunded",
      actor: input.actor ?? "system",
      note: `Refund ${freshRefund.amountMinor / 100} processed (reason: ${freshRefund.reason ?? "n/a"})`,
      tx,
    });
  }

  // ---- Partial-refund money allocation + restock (C3 Phase 2.2 rules):
  // money allocated proportional to remaining refundable value (largest
  // remainder), restock units capped by the not-yet-restocked per-variant cap.
  const refundable = fresh.items
    .map((it) => ({ it, remainingMinor: Math.max(0, it.lineSubtotalMinor - it.refundedMinor) }))
    .filter((r) => r.remainingMinor > 0);
  if (refundable.length === 0) throw new ApiError(400, "NO_ITEMS", "Order has no refundable items");
  const totalRefundable = refundable.reduce((s, r) => s + r.remainingMinor, 0);
  const refundToAllocate = Math.min(freshRefund.amountMinor, totalRefundable);
  const moneyByItem = new Map<string, number>();
  {
    let allocated = 0;
    for (const r of refundable) {
      const a = Math.floor((refundToAllocate * r.remainingMinor) / totalRefundable);
      moneyByItem.set(r.it.id, a);
      allocated += a;
    }
    let rem = refundToAllocate - allocated;
    while (rem > 0) {
      let bestIdx = -1;
      let bestHeadroom = 0;
      for (let i = 0; i < refundable.length; i++) {
        const headroom = refundable[i].remainingMinor - (moneyByItem.get(refundable[i].it.id) ?? 0);
        if (headroom > bestHeadroom) {
          bestHeadroom = headroom;
          bestIdx = i;
        }
      }
      if (bestIdx < 0) break;
      moneyByItem.set(refundable[bestIdx].it.id, (moneyByItem.get(refundable[bestIdx].it.id) ?? 0) + 1);
      rem -= 1;
    }
  }
  for (const r of refundable) {
    const applied = moneyByItem.get(r.it.id) ?? 0;
    if (applied <= 0) continue;
    await tx.orderItem.update({ where: { id: r.it.id }, data: { refundedMinor: r.it.refundedMinor + applied } });
  }

  if (freshRefund.restock) {
    const restockCap = new Map<string, number>();
    for (const it of fresh.items) {
      if (!it.variantId) continue;
      restockCap.set(it.variantId, (restockCap.get(it.variantId) ?? 0) + it.qty);
    }
    // N-1/T-02/R-03 fix: the cap subtracts EVERY prior restock on this order —
    // refund restocks AND return-inspection restocks. Previously inspection
    // restocks were invisible here, so the documented flow (inspect pass →
    // file the refund with the default restock=true) restocked each returned
    // unit TWICE (phantom sellable inventory).
    const rrIds = (await tx.returnRequest.findMany({ where: { orderId: input.orderId }, select: { id: true } })).map((r) => r.id);
    if (rrIds.length > 0) {
      const inspectLogs = await tx.inventoryLog.findMany({
        where: { reason: "return_inspection", refId: { in: rrIds } },
        select: { variantId: true, delta: true },
      });
      for (const l of inspectLogs) {
        if (!l.variantId) continue;
        restockCap.set(l.variantId, (restockCap.get(l.variantId) ?? 0) - l.delta);
      }
    }
    const processedRefundIds = fresh.refunds
      .filter((r) => r.id !== freshRefund.id && r.status === "processed")
      .map((r) => r.id);
    if (processedRefundIds.length > 0) {
      const priorLogs = await tx.inventoryLog.findMany({
        where: { reason: "refund_restock", refId: { in: processedRefundIds } },
        select: { variantId: true, delta: true },
      });
      for (const l of priorLogs) {
        if (!l.variantId) continue;
        restockCap.set(l.variantId, (restockCap.get(l.variantId) ?? 0) - l.delta);
      }
    }
    for (const r of refundable) {
      const it = r.it;
      if (!it.variantId) continue;
      const applied = moneyByItem.get(it.id) ?? 0;
      if (applied <= 0) continue;
      const bd = parseStoredBreakdown(it.breakdownJson);
      const discountAlloc = Math.max(0, Number(bd?.discount_allocated ?? 0) || 0);
      const perUnit = it.qty > 0 ? Math.max(1, Math.round((it.lineSubtotalMinor - discountAlloc) / it.qty)) : 0;
      const units = Math.min(Math.floor(applied / perUnit), restockCap.get(it.variantId) ?? 0);
      if (units <= 0) continue;
      await tx.productVariant.update({ where: { id: it.variantId }, data: { stock: { increment: units } } });
      await tx.inventoryLog.create({
        data: { variantId: it.variantId, delta: units, reason: "refund_restock", refId: freshRefund.id },
      });
      restockCap.set(it.variantId, (restockCap.get(it.variantId) ?? 0) - units);
    }
  }

  // ---- Gateway intent reflects the refund — only a FULLY refunded order
  // marks its intents "refunded".
  if (fullyRefunded) {
    await tx.paymentIntent.updateMany({
      where: { orderId: input.orderId, status: "succeeded" },
      data: { status: "refunded" },
    });
  }

  // ---- RETURNS LINK (audit F6): processing a refund filed on an APPROVED
  // RETURN-type request auto-resolves it — the coupling the audit demanded.
  // Manual resolve stays as the fallback for every other shape. EXCHANGE
  // requests are never auto-resolved by a refund (X-10/T-01 fix: an exchange
  // with a dispatched replacement must not be closable by a refund — that
  // was the double-dip: buyer keeps replacement + original + money).
  if (freshRefund.returnRequestId) {
    await tx.returnRequest.updateMany({
      where: { id: freshRefund.returnRequestId, status: "approved", type: "return" },
      data: {
        status: "resolved",
        resolvedAt: new Date(),
        resolutionNote: `Refund processed (${formatMinor(freshRefund.amountMinor, fresh.currency)} · refund ${freshRefund.id})`,
      },
    });
    // T-03: a buyer-borne return fee netted off this refund is now settled.
    if (feeDeductionMinor > 0) {
      await tx.returnRequest.updateMany({
        where: { id: freshRefund.returnRequestId, feeSettledAt: null },
        data: { feeSettledAt: new Date() },
      });
    }
  }

  return {
    txnId: txn.id,
    totalRefunded,
    fullyRefunded,
    commissionReversalMinor,
    reversalRule: reversal.rule,
    holdReleasedIntoRefund,
  };
}

/** Convenience wrapper for callers that are NOT already inside a transaction
 *  (the admin route shape). Opens its own $transaction around the core. */
export async function processRefundStandalone(input: Omit<ProcessRefundCoreInput, "tx">): Promise<ProcessRefundCoreResult> {
  return db.$transaction((tx) => processRefundCore({ ...input, tx }));
}
