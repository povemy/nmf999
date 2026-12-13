import { NextRequest } from "next/server";
import { handle, ok, ApiError, notify, dispatchStoreWebhooks } from "@/lib/api";
import { requireCap } from "@/lib/auth";
import { db } from "@/lib/db";
import { processRefundCore, parseStoredBreakdown } from "@/lib/refund-processing";
import { finintPostCommitHook } from "@/lib/finint/watchdog";
import { bustPublicProductCache } from "@/lib/public-cache";
import type { AdminRefundProcessData } from "@/lib/types/api-contract";

type Ctx = { params: Promise<{ id: string }> };

// ============================================================================
// FIN-3a — REFUND PROCESS (the ONLY step that moves refund money)
//
// Money-move invariants (GLOBAL GUARD RULES 6/7/8) — the implementation now
// lives in the SHARED core (src/lib/refund-processing.ts, extracted 2026-12-12
// per the returns spec §6 so the C3 instant-cancel chain and the C4b admin
// cancellation resolve reuse the exact same locked, capped, race-safe money
// move instead of duplicating it):
//  1. The ledger T5, the refund status claim and ALL order bookkeeping commit
//     in ONE db.$transaction — no partial states.
//  2. The conditional updateMany claim + Order/Wallet row locks make the step
//     race-safe: concurrent processes on the same order serialize, and the
//     loser is rejected with 409 instead of double-posting.
//  3. Cumulative refunds (approved + processed) are re-validated against the
//     order total UNDER THE LOCK — the seller request-time cap is not trusted.
//  4. Wallet sufficiency is verified from ledger truth BEFORE T5: negative
//     seller balances are never silently created. NEW (2026-12-12): the
//     release-into-refund pre-step matures a still-sentinel payout hold into
//     the refund first, so pre-release cancellations refund from HELD money —
//     the seller's other funds are never touched (fulfilment policy §6.4).
//  5. Processing a refund linked to an APPROVED ReturnRequest auto-resolves
//     the request (audit F6).
// ============================================================================

export { parseStoredBreakdown };

// POST /api/admin/refunds/[id]/process — posts ledger T5 + updates order/items/stock (RBAC refunds.manage)
export const POST = handle(async (req: NextRequest, ctx: Ctx) => {
  const admin = await requireCap("refunds.manage");
  const { id } = await ctx.params;

  // ---- Load refund + order (+items, wallet, ALL sibling refunds) in ONE place.
  const refund = await db.refund.findUnique({
    where: { id },
    include: {
      order: {
        include: {
          items: { orderBy: { id: "asc" } },
          store: { include: { seller: { include: { wallet: true } } } },
          refunds: true,
        },
      },
    },
  });
  if (!refund) throw new ApiError(404, "NOT_FOUND", "Refund not found");
  // Re-invocation guard (kept from pre-FIN-3a): a processed refund must never
  // run the money move again — the ledger replay below is the second net.
  if (refund.status === "processed") throw new ApiError(409, "ALREADY_PROCESSED", "Refund already processed");
  if (refund.status === "rejected") throw new ApiError(409, "CONFLICT", "Rejected refund cannot be processed");
  // FIN-3a (deviation, documented): enforce approve → process ordering so the
  // audit trail shows who authorized the money movement.
  if (refund.status !== "approved") {
    throw new ApiError(409, "NOT_APPROVED", "Refund must be approved before processing (approve first, then process)");
  }

  const order = refund.order;
  // Store.sellerId is nullable — a missing seller surfaces as the existing
  // NO_WALLET 400 instead of a TypeError 500.
  const wallet = order.store.seller?.wallet;
  if (!wallet) throw new ApiError(400, "NO_WALLET", "Seller has no wallet");

  // L-06 fix (Amendment A alignment): with a REAL PSP active, "processing" a
  // refund ledger-only would mark the buyer refunded while no provider refund
  // exists — the books become factually wrong (documented limitation F9).
  // Fail closed: refuse the ledger-only process while a real PSP is live.
  const { isRealPspActive } = await import("@/lib/psp-availability");
  if (await isRealPspActive()) {
    throw new ApiError(
      409,
      "PSP_INTERLOCK",
      "A real payment provider is active — ledger-only refund processing is disabled. Refunds must be executed through the provider refund adapter (record the obligation via the reconciliation flow)."
    );
  }

  // ---- Fast-fail cumulative cap on the stale read (re-validated under the
  // lock inside the core). RETURNS FEE TOP-UP (§5.6): a refund linked to an
  // APPROVED return with seller-borne settlement may exceed the order total
  // by the receipted return-shipping fee — the ceiling widens accordingly.
  const feeAllowance = (await (refund.returnRequestId
    ? db.returnRequest.findUnique({
        where: { id: refund.returnRequestId },
        select: { feeSettlement: true, returnFeeMinor: true, status: true },
      })
    : null)) ?? null;
  const feeAllowanceMinor =
    feeAllowance?.status === "approved" && feeAllowance.feeSettlement === "refund_topup" ? Math.max(0, feeAllowance.returnFeeMinor ?? 0) : 0;
  const cumulative = (statuses: string[], excludeCurrent: boolean) =>
    order.refunds
      .filter((r) => (!excludeCurrent || r.id !== refund.id) && statuses.includes(r.status))
      .reduce((s, r) => s + r.amountMinor, 0);
  const preCommitted = cumulative(["approved", "processed"], true) + refund.amountMinor;
  if (preCommitted > order.totalMinor + feeAllowanceMinor) {
    throw new ApiError(
      409,
      "OVER_REFUND",
      `Over-refund blocked: cumulative refunds would exceed the order total${feeAllowanceMinor > 0 ? " + receipted return-shipping fee" : ""}`
    );
  }

  const result = await db.$transaction(async (tx) => {
    const core = await processRefundCore({
      refundId: refund.id,
      orderId: order.id,
      orderNumber: order.orderNumber,
      walletId: wallet.id,
      orderStatusMode: "refunded_status",
      actor: `admin:${admin.email}`,
      tx,
    });
    // R-11 fix: the admin audit trail commits INSIDE the money-move transaction.
    // It used to run after commit — a crash in between left a processed refund
    // with no audit row, and the ALREADY_PROCESSED 409 then made the trail
    // permanently unrecoverable.
    await tx.adminAuditLog.create({
      data: {
        adminId: admin.id,
        adminEmail: admin.email,
        action: "refund.process",
        entityType: "refund",
        entityId: id,
        beforeJson: JSON.stringify({ status: refund.status, orderStatus: order.status, amountMinor: refund.amountMinor }),
        afterJson: JSON.stringify({
          status: "processed",
          orderStatus: core.fullyRefunded ? "refunded" : "partially_refunded",
          totalRefundedMinor: core.totalRefunded,
          commissionReversalMinor: core.commissionReversalMinor,
          reversalRule: core.reversalRule,
          restocked: refund.restock,
          txnId: core.txnId,
          holdReleasedIntoRefund: core.holdReleasedIntoRefund,
        }),
      },
    });
    return core;
  });

  // ---- Post-commit side effects (log-only; a failure here does not move
  // money — same semantics as before, just after an atomic commit).
  // FININT event tripwire (§6): T5 committed — the watchdog re-verifies
  // cumulative-refund entitlement + hold-release justification on the next
  // debounced scan. Pure memory; never breaks the committed money path.
  finintPostCommitHook({ kind: "refund_processed", refundId: id, orderId: order.id });
  const processed = await db.refund.findUnique({ where: { id } });
  if (!processed) throw new ApiError(404, "NOT_FOUND", "Refund not found");

  // notifications: customer + seller
  await notify({
    event: "refund.approved",
    channel: "email",
    recipient: order.customerEmail,
    subject: `Refund processed for order ${order.orderNumber}`,
  });
  if (order.store.seller?.email) {
    await notify({
      event: "refund.approved",
      channel: "email",
      recipient: order.store.seller.email,
      subject: `Refund processed for order ${order.orderNumber}`,
    });
  }

  // store webhooks
  await dispatchStoreWebhooks({
    storeId: order.storeId,
    event: "order.refunded",
    payload: {
      orderNumber: order.orderNumber,
      refundId: refund.id,
      amountMinor: refund.amountMinor,
      commissionReversalMinor: result.commissionReversalMinor,
      status: result.fullyRefunded ? "refunded" : "partially_refunded",
    },
  });

  // PHASE 2.1 (§9-A): when this refund restocked inventory, cached public
  // product data is stale — bust (TTL 30–45 s remains the safety net).
  if (refund.restock) bustPublicProductCache();

  // (Audit trail now commits inside the money-move transaction — R-11 fix.)

  const payload: AdminRefundProcessData = {
    refund: {
      ...processed,
      processedAt: processed.processedAt ? processed.processedAt.toISOString() : null,
      createdAt: processed.createdAt.toISOString(),
      updatedAt: processed.updatedAt.toISOString(),
    },
    txnId: result.txnId,
    orderStatus: result.fullyRefunded ? "refunded" : "partially_refunded",
    totalRefundedMinor: result.totalRefunded,
  };
  return ok(payload);
});
