import { db } from "@/lib/db";
import { handle, ok, ApiError, auditAdmin, notify, logActivity } from "@/lib/api";
import { requireCap } from "@/lib/auth";
import { executeCancelRefundChain } from "@/lib/cancel-refund-chain";
import { eligibleForAdminCancel } from "@/lib/fulfilment-policy";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

// ============================================================================
// POST /api/admin/cancellations/[id]/resolve (RBAC refunds.manage + MFA) —
// the C4b resolution flow (returns spec §5.1-C4b / fulfilment spec §4.3).
// ----------------------------------------------------------------------------
// EXACTLY TWO outcomes, one confirmed action each:
//
//   {outcome: "cancel_refund"} — the admin has verified the courier
//     collection status (the queue's verification panel) and confirms the
//     cancellation: order → cancelled (actor admin:{email}), restock +
//     voucher restore, system-filed Refund (requestedBy "admin",
//     returnRequestId link) auto-approved and processed through the SAME
//     shared money-move core the admin refund route uses (release-into-refund
//     pre-step included — pre-release cancellations refund from held money;
//     the seller's other funds are never touched).
//
//   {outcome: "reject", note} — reason required (≥ 4 chars): the buyer is
//     informed and pointed at the return flow on delivery.
//
// NO automatic refund exists anywhere on this path — button availability and
// request creation never moved money; this route is the only money mover,
// behind the admin's explicit confirmation (the freeze guard keeps the order
// static while the request waits).
// ============================================================================

export const POST = handle(async (req: Request, ctx: Ctx) => {
  const admin = await requireCap("refunds.manage");
  const { id } = await ctx.params;
  const body = (await req.json().catch(() => ({}))) as { outcome?: string; note?: string };

  const outcome = String(body.outcome ?? "");
  const note = String(body.note ?? "").trim();
  if (!["cancel_refund", "reject"].includes(outcome)) {
    throw new ApiError(400, "VALIDATION", "outcome must be 'cancel_refund' or 'reject'");
  }
  if (outcome === "reject" && note.length < 4) {
    throw new ApiError(400, "VALIDATION", "A reason is required when rejecting the cancellation");
  }

  const rr = await db.returnRequest.findUnique({
    where: { id },
    select: { id: true, orderId: true, orderNumber: true, status: true, type: true, shopperId: true, storeId: true },
  });
  if (!rr || rr.type !== "cancel") throw new ApiError(404, "NOT_FOUND", "Cancellation request not found");
  // admin_review rows are the true C4b queue. A C4a request (requested /
  // info_requested) may have GRADUATED — the order crossed cancelEligibleAt
  // after the buyer filed it (read-time evaluation, no status rewrite). Those
  // are resolvable here too, but ONLY while the eligibility predicate still
  // holds at resolve time (re-checked below — a collected parcel re-opens the
  // seller track). Everything else stays on the seller/mediation tracks.
  if (!["admin_review", "requested", "info_requested"].includes(rr.status)) {
    throw new ApiError(409, "STATE_INVALID", `Only admin-review (or graduated) cancellations can be resolved here (this one is '${rr.status}')`);
  }

  const order = await db.order.findUnique({
    where: { id: rr.orderId },
    include: {
      shipment: { select: { status: true } },
      store: { select: { seller: { select: { email: true, wallet: { select: { id: true } } } } } },
    },
  });
  if (!order) throw new ApiError(404, "NOT_FOUND", "Order not found");

  const now = new Date();

  // Graduated C4a requests are resolvable ONLY while the missed-fulfilment
  // predicate still holds at resolve time — if the parcel was collected (or
  // the order otherwise left the eligible set) the request returns to the
  // seller track and BOTH admin outcomes are blocked (edge G re-check).
  const stillEligible = eligibleForAdminCancel(
    { status: order.status, cancelEligibleAt: order.cancelEligibleAt, collectedAt: order.collectedAt },
    now
  );
  if (rr.status !== "admin_review" && !stillEligible) {
    if (order.collectedAt) {
      throw new ApiError(
        409,
        "COLLECTION_CONFIRMED",
        "The courier has since confirmed collection — the missed-fulfilment protection no longer applies and this request stays with the seller."
      );
    }
    throw new ApiError(
      409,
      "NOT_ELIGIBLE",
      "This request is no longer in the missed-fulfilment window — it stays on the seller-review track."
    );
  }

  // ==========================================================================
  // REJECT — buyer informed, pointed at the return flow on delivery.
  // ==========================================================================
  if (outcome === "reject") {
    // C-04 fix: CAS on the pre-read status (a concurrent cancel_refund must
    // not be overwritten to rejected — contradictory records + double emails).
    const rejected = await db.$transaction(async (tx) => {
      const claim = await tx.returnRequest.updateMany({
        where: { id: rr.id, status: { in: ["admin_review", "requested", "info_requested"] } },
        data: {
          status: "rejected",
          resolvedAt: now,
          respondedAt: now,
          resolutionNote: `Rejected by NOMOFEE after-sales: ${note}`,
        },
      });
      if (claim.count === 0) return false;
      await tx.returnMessage.create({
        data: {
          returnRequestId: rr.id,
          senderType: "admin",
          senderName: `NOMOFEE (${admin.email})`,
          body: `${note}\n\nIf your order arrives and something is wrong, you can open a return from the order page within 7 days of delivery.`,
        },
      });
      return true;
    });
    if (!rejected) {
      throw new ApiError(409, "STATE_INVALID", "The request changed state — refresh and re-verify");
    }
    await notify({
      event: "cancel.rejected",
      channel: "email",
      recipient: order.customerEmail,
      subject: `Your cancellation request for ${order.orderNumber}`,
      dedupKey: `cancel_rejected:${rr.id}`,
    }).catch(() => undefined);
    await auditAdmin({
      adminId: admin.id,
      adminEmail: admin.email,
      action: "cancellation.reject",
      entityType: "return_request",
      entityId: rr.id,
      before: { status: "admin_review" },
      after: { status: "rejected", reason: note },
    });
    return ok({ id: rr.id, status: "rejected" });
  }

  // ==========================================================================
  // CANCEL & REFUND — one confirmed action. The admin verifies collection
  // status HERE (at resolution time — the race with an in-flight collection
  // event is resolved by this re-check, edge G): the order must still be
  // uncollected in an admin-eligible status.
  // ==========================================================================
  if (!stillEligible) {
    if (order.collectedAt) {
      throw new ApiError(
        409,
        "COLLECTION_CONFIRMED",
        "The courier has since CONFIRMED collection of this parcel — the missed-fulfilment protection no longer applies. Reject the request and ask the buyer to wait for delivery (returns open after delivery)."
      );
    }
    throw new ApiError(
      409,
      "INVALID_STATUS",
      `The order is now '${order.status}' — re-verify before resolving (refresh the queue)`
    );
  }

  // INTERLOCK SCOPE (returns spec §5.7.6): the interlock gates AUTOMATIC
  // refund chains (C1 system-actor self-cancel, C4a seller-approve). THIS
  // resolution is an admin-CONFIRMED money move — the moral equivalent of the
  // admin refunds process route, which the interlock never gates. The refund
  // therefore processes in the same action (through the exact same shared
  // core), regardless of PSP state.
  const result = await executeCancelRefundChain({
    order: {
      id: order.id,
      orderNumber: order.orderNumber,
      status: order.status,
      totalMinor: order.totalMinor,
      currency: order.currency,
      customerEmail: order.customerEmail,
      storeId: order.storeId,
    },
    actor: `admin:${admin.email}`,
    note: `Missed-fulfilment cancellation confirmed by ${admin.email}${note ? ` — ${note}` : ""}`,
    requestedBy: "admin",
    allowAutoProcess: true,
    walletId: order.store.seller?.wallet?.id ?? null,
    returnRequestId: rr.id,
    // C-01/C-10 fix: the admin queue lists shipped-but-uncollected orders as
    // eligible, but the chain CAS accepted paid|processing only — a shipped
    // order could never actually be cancelled (the admin's only working
    // outcome was reject; the error even claimed the order "moved"). The
    // admin actor may cancel from shipped, but ONLY while the parcel is still
    // uncollected — re-checked inside the CAS, not on this stale read.
    casStatuses: ["paid", "processing", "shipped"],
    requireUncollected: true,
  });
  if (!result.cancelled) {
    throw new ApiError(409, "STATE_INVALID", `The order moved to '${result.alreadyMoved}' (or the parcel was collected) before the resolution landed — refresh and re-verify`);
  }

  // C-04 fix: CAS on the pre-read status — a concurrent reject (or a second
  // admin resolve) must not be overwritten by this unconditional update.
  const rrClaim = await db.returnRequest.updateMany({
    where: { id: rr.id, status: { in: ["admin_review", "requested", "info_requested"] } },
    data: {
      status: "resolved",
      resolvedAt: new Date(),
      respondedAt: now,
      resolutionNote: `Cancelled with refund ${result.refundStatus === "processed" ? "processed" : "filed (awaiting admin processing)"} · refund ${result.refundId}`,
    },
  });
  if (rrClaim.count === 0) {
    throw new ApiError(409, "STATE_INVALID", "The request changed state — refresh and re-verify");
  }

  await notify({
    event: "cancel.approved",
    channel: "email",
    recipient: order.customerEmail,
    subject: `Order ${order.orderNumber} cancelled — refund ${result.refundStatus === "processed" ? "processed" : "on its way"}`,
    dedupKey: `cancel_approved:${rr.id}`,
  }).catch(() => undefined);
  if (order.store.seller?.email) {
    await notify({
      event: "cancel.approved",
      channel: "email",
      recipient: order.store.seller.email,
      subject: `Order ${order.orderNumber} cancelled by NOMOFEE (missed fulfilment)`,
      dedupKey: `cancel_approved_seller:${rr.id}`,
    }).catch(() => undefined);
  }
  await logActivity({
    actorType: "admin",
    actorId: admin.id,
    actorLabel: admin.email,
    action: "cancellation.cancel_refund",
    entityType: "return_request",
    entityId: rr.id,
    meta: {
      orderNumber: order.orderNumber,
      refundId: result.refundId,
      refundStatus: result.refundStatus,
      degradedReason: result.degradedReason,
      restockedItems: result.restockedItems,
    },
  });
  await auditAdmin({
    adminId: admin.id,
    adminEmail: admin.email,
    action: "cancellation.cancel_refund",
    entityType: "return_request",
    entityId: rr.id,
    before: { status: "admin_review", orderStatus: order.status },
    after: {
      status: "resolved",
      orderStatus: "cancelled",
      refundId: result.refundId,
      refundStatus: result.refundStatus,
      degradedReason: result.degradedReason,
      txnId: result.txnId,
    },
  });

  return ok({
    id: rr.id,
    status: "resolved",
    orderStatus: "cancelled",
    refund: { id: result.refundId, status: result.refundStatus, degradedReason: result.degradedReason },
  });
});
