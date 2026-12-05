import { db } from "@/lib/db";
import { handle, ok, ApiError, logActivity } from "@/lib/api";
import { requireShopper } from "@/lib/auth";

// POST /api/me/complaints/[id]/escalate — buyer escalates an unresolved
// complaint to NOMOFEE admin mediation (seller had first-line responsibility;
// escalation hands the thread to the platform with full history).
export const POST = handle(async (_req: Request, ctx: { params: Promise<{ id: string }> }) => {
  const me = await requireShopper();
  const { id } = await ctx.params;

  const ticket = await db.supportTicket.findUnique({ where: { id }, select: { id: true, shopperId: true, status: true, escalatedAt: true, subject: true } });
  if (!ticket || ticket.shopperId !== me.id) throw new ApiError(404, "NOT_FOUND", "Complaint not found");
  if (ticket.escalatedAt) throw new ApiError(409, "ALREADY_ESCALATED", "This complaint is already with platform mediation");
  if (ticket.status === "closed") throw new ApiError(409, "CLOSED", "This complaint is closed");

  await db.supportTicket.update({ where: { id }, data: { status: "escalated", escalatedAt: new Date() } });
  await logActivity({
    actorType: "shopper",
    actorId: me.id,
    actorLabel: me.email,
    action: "complaint.escalated",
    entityType: "support_ticket",
    entityId: ticket.id,
    meta: { subject: ticket.subject },
  });
  return ok({ status: "escalated" });
});
