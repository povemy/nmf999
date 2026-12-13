import { db } from "@/lib/db";
import { handle, ok, ApiError, logActivity } from "@/lib/api";
import { requireShopper } from "@/lib/auth";

// ============================================================================
// POST /api/me/returns/[id]/escalate — buyer escalates an UNRESOLVED return
// to platform mediation (Phase 4-C: seller/buyer direct resolution FIRST;
// NOMOFEE intervenes only on escalation). Creates the linked Dispute
// (status "escalated") with the full conversation available to the admin.
// The return keeps its own status trail; admin mediation resolves both.
//
// GUARDS (2026-12-13 audit fixes):
//  - N-2: the escalation is a CAS (updateMany WHERE escalatedAt IS NULL AND
//    status still escalatable) — concurrent escalates can no longer create a
//    Dispute per request (5 concurrent taps used to create 5 Dispute rows).
//  - C-02: an `admin_review` cancellation request is ALREADY with platform
//    mediation — escalating it rewrote the status to `escalated`, which LIFTED
//    the seller fulfilment freeze (the freeze matched admin_review only) and
//    removed the request from the admin cancellation queue (dead end).
//  - T-09: a buyer may only escalate after the seller responded OR the
//    response SLA (responseDueAt) has passed — a fresh request cannot freeze
//    the seller out instantly.
// ============================================================================
export const POST = handle(async (_req: Request, ctx: { params: Promise<{ id: string }> }) => {
  const me = await requireShopper();
  const { id } = await ctx.params;

  const rr = await db.returnRequest.findUnique({
    where: { id },
    select: {
      id: true, shopperId: true, status: true, orderId: true, orderNumber: true, reason: true, type: true,
      escalatedAt: true, respondedAt: true, responseDueAt: true,
    },
  });
  if (!rr || rr.shopperId !== me.id) throw new ApiError(404, "NOT_FOUND", "Return request not found");
  if (rr.escalatedAt) throw new ApiError(409, "ALREADY_ESCALATED", "This request is already with platform mediation");
  if (["resolved", "rejected", "cancelled"].includes(rr.status)) {
    throw new ApiError(409, "STATE_INVALID", `Cannot escalate a request in status '${rr.status}'`);
  }
  // C-02 fix: admin_review cancel requests are already in mediation.
  if (rr.status === "admin_review") {
    throw new ApiError(409, "STATE_INVALID", "This request is already with NOMOFEE after-sales — nothing to escalate");
  }
  // T-09 fix: give the seller their SLA window before mediation.
  const now = Date.now();
  const slaPassed = rr.responseDueAt != null && rr.responseDueAt.getTime() < now;
  if (rr.respondedAt == null && !slaPassed) {
    throw new ApiError(
      409,
      "SLA_PENDING",
      "The seller still has time to respond to your request. You can escalate once they respond or their response window closes."
    );
  }

  // N-2 fix: CAS claim — exactly one escalation wins; the Dispute is created
  // only by the winner, inside the same transaction.
  const escalated = await db.$transaction(async (tx) => {
    const claim = await tx.returnRequest.updateMany({
      where: { id: id, escalatedAt: null, status: { notIn: ["resolved", "rejected", "cancelled", "admin_review"] } },
      data: { status: "escalated", escalatedAt: new Date() },
    });
    if (claim.count === 0) return false;
    await tx.dispute.create({
      data: {
        orderId: rr.orderId,
        reason: `Escalated ${rr.type} request (${rr.orderNumber}): ${rr.reason}`,
        status: "escalated",
        openedBy: "shopper",
        returnRequestId: rr.id,
        escalatedAt: new Date(),
      },
    });
    await tx.order.update({ where: { id: rr.orderId }, data: { disputedFlag: true } }).catch(() => undefined);
    return true;
  });
  if (!escalated) {
    throw new ApiError(409, "ALREADY_ESCALATED", "This request is already with platform mediation");
  }

  await logActivity({
    actorType: "shopper",
    actorId: me.id,
    actorLabel: me.email,
    action: "return.escalated",
    entityType: "return_request",
    entityId: rr.id,
    meta: { orderNumber: rr.orderNumber },
  });
  return ok({ status: "escalated" });
});
