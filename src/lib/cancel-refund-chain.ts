// ============================================================================
// CANCEL-REFUND CHAIN — the ONE shared implementation of the C3 instant
// refund-on-cancel chain (returns spec §5.1-C3, 2026-12-12 build).
// ----------------------------------------------------------------------------
// CALLERS:
//   1. POST /api/me/orders/[orderNumber]/cancel   — buyer pre-packing self-
//      cancel (C1 gate passes; system actor);
//   2. seller approve on a cancel-type ReturnRequest (C4a; seller actor,
//      valid only from `paid`/`processing` — audit F1);
//   3. admin resolve "cancel_refund" on the missed-fulfilment queue (C4b;
//      admin actor).
//
// WHAT IT DOES (one transaction):
//   order → cancelled (CAS from paid|processing; history actor/note) →
//   paid-order restock (per-item increment + InventoryLog + salesCount
//   decrement — the inventory-release semantics for COMMITTED orders) →
//   voucher/coupon redemption restore (checkout-compensation) →
//   Refund row (full order total, restock:false — the chain itself restocked)
//   auto-APPROVED → optionally auto-PROCESSED via the shared
//   refund-processing core (T5, reversals, PaymentIntent flip, F6 link) —
//   skipped (degraded) when the kill-switch is off or the PSP interlock is
//   engaged, or when wallet sufficiency fails (the cancel still stands; the
//   refund waits for admin — never move money you can't cover).
// ============================================================================

import { db } from "@/lib/db";
import type { Prisma } from "@prisma/client";
import { ApiError } from "@/lib/api";
import { formatMinor } from "@/lib/money";
import { restoreRedemptionsForOrder } from "@/lib/checkout-compensation";
import { processRefundCore } from "@/lib/refund-processing";
import { findOrderPaidCreditLine, HOLD_SENTINEL_DATE, releaseHoldIntoRefund } from "@/lib/collection-release";

export type CancelRefundChainOrder = {
  id: string;
  orderNumber: string;
  status: string;
  totalMinor: number;
  currency: string;
  customerEmail: string;
  storeId: string;
};

export type CancelRefundChainInput = {
  order: CancelRefundChainOrder;
  /** History actor for the cancellation ("shopper" | seller email | "admin:email"). */
  actor: string;
  /** Human-readable history note, e.g. "pre-shipment self-cancel". */
  note: string;
  /** Refund.requestedBy value: "system" (C1/C3), "seller" (C4a approve), "admin" (C4b). */
  requestedBy: "system" | "seller" | "admin";
  /** Kill-switch AND interlock already resolved by the caller (the route). */
  allowAutoProcess: boolean;
  /** When allowAutoProcess is false, which gate engaged (for the audit log). */
  degradeReason?: "kill_switch" | "psp_interlock";
  /** The seller's wallet id (routes already load order.store.seller.wallet). */
  walletId: string | null;
  /** Links the filed Refund to a ReturnRequest (C4a/C4b) — F6. */
  returnRequestId?: string | null;
};

export type CancelRefundChainResult = {
  cancelled: boolean;
  /** "cancelled_elsewhere" = the CAS lost (a concurrent transition won). */
  alreadyMoved?: string;
  restockedItems: number;
  refundId: string | null;
  refundStatus: string | null;
  /** Why the refund did not auto-process (null = processed). */
  degradedReason: "kill_switch" | "psp_interlock" | "wallet_shortfall" | null;
  txnId: string | null;
  totalRefundedMinor: number | null;
};

/** Pre-check (outside any tx): can the wallet absorb this refund's SELLER
 *  SHARE, given the release-into-refund pre-step? Used by the buyer C1 path
 *  to fall back to the request path BEFORE cancelling (spec: "on shortfall do
 *  NOT cancel"). Conservative and race-tolerant — processRefundCore
 *  re-checks under lock.
 *
 *  2026-12-12 SELLER-SHARE BASIS (finance audit Gap 3): T5 debits the seller
 *  wallet only (amount − commission reversal − affiliate reversal); for a
 *  full-order refund that equals totalMinor − Σ frozen commissionMinor −
 *  Σ frozen affiliatePoolMinor. The held payout credit (sellerNet) covers it
 *  exactly for orders without PSP charges, so instant cancels now work for
 *  EVERY fresh seller — the old full-amount comparison failed whenever any
 *  commission existed, silently degrading the buyer's instant refund into a
 *  seller-review request. Non-refundable PSP charges (seller-borne by
 *  policy) still require spare balance — that part is genuinely the seller's
 *  cost, not a wiring defect. */
export async function cancelRefundFeasible(orderId: string, walletId: string | null, totalMinor: number): Promise<boolean> {
  if (!walletId) return false;
  const [line, items] = await Promise.all([
    findOrderPaidCreditLine(orderId),
    db.orderItem.findMany({ where: { orderId }, select: { commissionMinor: true, affiliatePoolMinor: true } }),
  ]);
  const sentinelBoost = line && line.availableAt && line.availableAt.getTime() >= HOLD_SENTINEL_DATE.getTime() ? line.amountMinor : 0;
  const reversalMinor = items.reduce((s, it) => s + it.commissionMinor + it.affiliatePoolMinor, 0);
  const sellerShareMinor = Math.max(0, totalMinor - reversalMinor);
  const { walletTruth } = await import("@/lib/ledger");
  const truth = await walletTruth(walletId);
  return truth.availableMinor + sentinelBoost >= sellerShareMinor;
}

export async function executeCancelRefundChain(input: CancelRefundChainInput): Promise<CancelRefundChainResult> {
  const order = input.order;
  return db.$transaction(async (tx) => {
    // ---- (1) CAS — the ONLY writer allowed to cancel is the one that flips
    // the order out of paid|processing. A concurrent seller transition (also
    // CAS-guarded since this build) serializes against this claim.
    const claim = await tx.order.updateMany({
      where: { id: order.id, status: { in: ["paid", "processing"] } },
      data: { status: "cancelled", cancelledAt: new Date() },
    });
    if (claim.count === 0) {
      const current = await tx.order.findUnique({ where: { id: order.id }, select: { status: true } });
      return {
        cancelled: false,
        alreadyMoved: current?.status ?? "unknown",
        restockedItems: 0,
        refundId: null,
        refundStatus: null,
        degradedReason: null,
        txnId: null,
        totalRefundedMinor: null,
      };
    }

    const fresh = await tx.order.findUniqueOrThrow({
      where: { id: order.id },
      select: {
        id: true, orderNumber: true, status: true, storeId: true,
        items: { select: { id: true, variantId: true, productId: true, qty: true } },
      },
    });

    // ---- (2) History row for the cancellation itself.
    await tx.orderStatusHistory.create({
      data: {
        orderId: order.id,
        fromStatus: order.status,
        toStatus: "cancelled",
        actor: input.actor,
        note: input.note,
      },
    });

    // ---- (3) Paid-order restock (inventory-release semantics for COMMITTED
    // orders): exact quantity per item + audit rows + floor-guarded
    // salesCount decrement. The Refund row below is filed with restock:false
    // so the shared process core never double-restocks.
    let restockedItems = 0;
    for (const item of fresh.items) {
      if (!item.variantId || item.qty <= 0) continue;
      await tx.productVariant.update({
        where: { id: item.variantId },
        data: { stock: { increment: item.qty } },
      });
      await tx.inventoryLog.create({
        data: { variantId: item.variantId, delta: item.qty, reason: `buyer_cancel:${fresh.orderNumber}`, refId: order.id },
      });
      if (item.productId) {
        await tx.product.updateMany({
          where: { id: item.productId, salesCount: { gte: item.qty } },
          data: { salesCount: { decrement: item.qty } },
        });
      }
      restockedItems++;
    }

    // ---- (4) Voucher/coupon redemption restore (same semantics as the
    // unpaid release path — status-guarded, idempotent).
    await restoreRedemptionsForOrder(tx, order.id);

    // ---- (5) File the Refund — FULL order total, auto-APPROVED. The chain
    // itself restocked, so restock:false on the refund row.
    const refund = await tx.refund.create({
      data: {
        orderId: order.id,
        amountMinor: order.totalMinor,
        reason: input.note,
        status: "approved",
        requestedBy: input.requestedBy,
        restock: false,
        ...(input.returnRequestId ? { returnRequestId: input.returnRequestId } : {}),
      },
    });

    // ---- (6) Auto-PROCESS unless degraded (kill-switch / PSP interlock,
    // resolved by the caller). Shortfall here does NOT roll the cancellation
    // back — the cancel stands, the refund waits for admin (T6-adjust then
    // process; the documented recovery path).
    let degradedReason: CancelRefundChainResult["degradedReason"] = null;
    let txnId: string | null = null;
    let totalRefundedMinor: number | null = null;
    let refundStatus = "approved";
    if (input.allowAutoProcess) {
      if (!input.walletId) {
        degradedReason = "wallet_shortfall"; // no wallet — admin item
      } else {
        try {
          const core = await processRefundCore({
            refundId: refund.id,
            orderId: order.id,
            orderNumber: order.orderNumber,
            walletId: input.walletId,
            orderStatusMode: "keep", // the chain owns the cancelled flip
            actor: input.actor,
            tx,
          });
          refundStatus = "processed";
          txnId = core.txnId;
          totalRefundedMinor = core.totalRefunded;
        } catch (e) {
          if (e instanceof ApiError && (e.code === "INSUFFICIENT_WALLET" || e.code === "OVER_REFUND" || e.code === "NO_ITEMS")) {
            degradedReason = "wallet_shortfall";
          } else {
            throw e;
          }
        }
      }
    } else {
      degradedReason = input.degradeReason ?? "kill_switch";
    }

    // Degraded refunds keep the seller-notification + admin-queue visibility
    // (the refund row exists with status "approved" — the admin refunds queue
    // lists it exactly like any other approved refund awaiting processing).
    if (degradedReason) {
      await tx.activityLog.create({
        data: {
          actorType: "system",
          actorId: null,
          actorLabel: "cancel-refund-chain",
          action: "refund.auto_degraded",
          entityType: "refund",
          entityId: refund.id,
          metaJson: JSON.stringify({
            orderNumber: order.orderNumber,
            reason: degradedReason,
            amountMinor: order.totalMinor,
            note:
              degradedReason === "wallet_shortfall"
                ? "Refund auto-approve held for admin process — wallet cannot absorb it (Admin → Wallets → Adjust, then process)"
                : "Refund auto-approve held for admin process (kill-switch or PSP interlock)",
          }),
        },
      });
    }

    return {
      cancelled: true,
      restockedItems,
      refundId: refund.id,
      refundStatus,
      degradedReason,
      txnId,
      totalRefundedMinor,
    };
  });
}

/** Resolve the interlock + kill-switch into the allowAutoProcess decision.
 *  The interlock NEVER mutates the setting; it overrides at request time and
 *  logs the degradation (returns spec §5.1-C3). */
export async function resolveAutoProcessGrant(): Promise<{ allow: boolean; reason: "kill_switch" | "psp_interlock" | null }> {
  const { getBoolSetting } = await import("@/lib/setting-read");
  const { isRealPspActive } = await import("@/lib/psp-availability");
  const killSwitchOn = await getBoolSetting("orders.self_cancel_auto_refund", true);
  if (!killSwitchOn) return { allow: false, reason: "kill_switch" };
  if (await isRealPspActive()) {
    console.warn("[cancel-refund-chain] PSP interlock engaged — auto-refund degraded to admin process (a real PSP is active)");
    return { allow: false, reason: "psp_interlock" };
  }
  return { allow: true, reason: null };
}

/** Format helper re-export for route responses. */
export { formatMinor };

// Convenience alias used by routes that imported releaseHoldIntoRefund through
// this module (kept explicit to avoid a circular import at module load).
export { releaseHoldIntoRefund };
