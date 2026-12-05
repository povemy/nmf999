import { db } from "@/lib/db";
import { handle, ok, ApiError, logActivity } from "@/lib/api";
import { requireShopper } from "@/lib/auth";

// ============================================================================
// POST /api/me/returns/[id]/escalate — buyer escalates an UNRESOLVED return
// to platform mediation (Phase 4-C: seller/buyer direct resolution FIRST;
// NOMOFEE intervenes only on escalation). Creates/updates the linked Dispute
// (status "escalated") with the full conversation available to the admin.
// The return keeps its own status trail; admin mediation resolves both.
// ============================================================================
export const POST = handle(async (_req: Request, ctx: { params: Promise<{ id: string }> }) => {
  const me = await requireShopper();
  const { id } = await ctx.params;

  const rr = await db.returnRequest.findUnique({
    where: { id },
    select: { id: true, shopperId: true, status: true, orderId: true, orderNumber: true, reason: true, type: true, escalatedAt: true },
  });
  if (!rr || rr.shopperId !== me.id) throw new ApiError(404, "NOT_FOUND", "Return request not found");
  if (rr.escalatedAt) throw new ApiError(409, "ALREADY_ESCALATED", "This request is already with platform mediation");
  if (["resolved", "rejected", "cancelled"].includes(rr.status)) {
    throw new ApiError(409, "STATE_INVALID", `Cannot escalate a request in status '${rr.status}'`);
  }

  await db.$transaction(async (tx) => {
    await tx.returnRequest.update({
      where: { id },
      data: { status: "escalated", escalatedAt: new Date() },
    });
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
  });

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
