import { db } from "@/lib/db";
import { handle, ok, ApiError, logActivity, notify, auditAdmin } from "@/lib/api";
import { requireCap } from "@/lib/auth";

// ============================================================================
// POST /api/admin/returns/[id]/resolve (disputes.manage) — platform MEDIATION
// outcome for an escalated return/exchange (Phase 4-C: optional NOMOFEE
// intervention). Closes the ReturnRequest AND the linked Dispute. Refund
// money (if awarded) is NOT moved here — the seller files a refund request
// through the existing admin-gated refund flow; this endpoint records the
// mediation decision and notifies both parties.
// ============================================================================

export const POST = handle(async (req: Request, ctx: { params: Promise<{ id: string }> }) => {
  const admin = await requireCap("disputes.manage");
  const { id } = await ctx.params;
  const body = (await req.json().catch(() => ({}))) as { outcome?: string; note?: string };

  const outcome = String(body.outcome ?? "");
  if (!["resolved", "rejected"].includes(outcome)) throw new ApiError(400, "VALIDATION", "outcome must be 'resolved' or 'rejected'");
  const note = String(body.note ?? "").trim();
  if (note.length < 4) throw new ApiError(400, "VALIDATION", "A mediation note is required (min 4 characters)");

  const rr = await db.returnRequest.findUnique({
    where: { id },
    select: { id: true, status: true, orderId: true, orderNumber: true, shopperId: true, escalatedAt: true },
  });
  if (!rr) throw new ApiError(404, "NOT_FOUND", "Return request not found");
  if (["resolved", "rejected", "cancelled"].includes(rr.status)) {
    throw new ApiError(409, "STATE_INVALID", `This request is already '${rr.status}'`);
  }
  if (!rr.escalatedAt && rr.status !== "escalated") {
    throw new ApiError(409, "NOT_ESCALATED", "Only escalated requests are resolved by platform mediation");
  }

  const now = new Date();
  await db.$transaction(async (tx) => {
    await tx.returnRequest.update({
      where: { id },
      data: { status: outcome, resolutionNote: `Platform mediation: ${note}`, resolvedAt: now },
    });
    // Close the linked dispute (escalation vehicle), if any.
    await tx.dispute.updateMany({
      where: { returnRequestId: rr.id, status: { in: ["open", "seller_review", "under_review", "escalated"] } },
      data: { status: outcome, resolution: `Platform mediation: ${note}`, resolvedAt: now },
    });
    await tx.order.update({ where: { id: rr.orderId }, data: { disputedFlag: false } }).catch(() => undefined);
    await tx.returnMessage.create({
      data: {
        returnRequestId: rr.id,
        senderType: "admin",
        senderName: `NOMOFEE Mediation (${admin.email})`,
        body: `Platform mediation outcome: ${outcome}. ${note}`,
      },
    });
  });

  const buyer = await db.shopperUser.findUnique({ where: { id: rr.shopperId }, select: { email: true } });
  if (buyer) {
    await notify({
      event: "return.mediation",
      channel: "email",
      recipient: buyer.email,
      subject: `Platform mediation outcome for ${rr.orderNumber}`,
      dedupKey: `return_mediation:${rr.id}`,
    }).catch(() => undefined);
  }
  await logActivity({
    actorType: "admin",
    actorId: admin.id,
    actorLabel: admin.email,
    action: "return.mediation.resolve",
    entityType: "return_request",
    entityId: rr.id,
    meta: { outcome, orderNumber: rr.orderNumber },
  });
  await auditAdmin({
    adminId: admin.id,
    adminEmail: admin.email,
    action: "return.mediation.resolve",
    entityType: "return_request",
    entityId: rr.id,
    before: { status: rr.status },
    after: { status: outcome, note },
  });
  return ok({ id: rr.id, status: outcome });
});
