import { db } from "@/lib/db";
import { handle, ok, ApiError, notify } from "@/lib/api";
import { requireActiveSellerStore } from "@/lib/auth";

// POST /api/store/complaints/[id]/resolve — seller marks a buyer complaint
// resolved (first-line resolution complete). The buyer can still escalate
// afterwards if they disagree; admin retains oversight.
export const POST = handle(async (req: Request, ctx: { params: Promise<{ id: string }> }) => {
  const { store } = await requireActiveSellerStore();
  const { id } = await ctx.params;
  const body = (await req.json().catch(() => ({}))) as { note?: string };

  const note = String(body.note ?? "").trim();
  if (note.length < 4) throw new ApiError(400, "VALIDATION", "Please add a short resolution note (min 4 characters)");

  const ticket = await db.supportTicket.findUnique({ where: { id }, select: { id: true, storeId: true, status: true, buyerEmail: true, subject: true } });
  if (!ticket || ticket.storeId !== store.id) throw new ApiError(404, "NOT_FOUND", "Complaint not found");
  if (ticket.status === "closed") throw new ApiError(409, "CLOSED", "This complaint is already closed");
  if (ticket.status === "escalated") throw new ApiError(409, "ESCALATED", "This complaint is with platform mediation — await admin resolution");

  await db.supportMessage.create({
    data: {
      ticketId: ticket.id,
      authorType: "seller",
      authorLabel: "Resolution",
      body: `Complaint marked resolved by the seller: ${note}`,
    },
  });
  await db.supportTicket.update({ where: { id }, data: { status: "closed", updatedAt: new Date() } });
  if (ticket.buyerEmail) {
    await notify({
      event: "complaint.resolved",
      channel: "email",
      recipient: ticket.buyerEmail,
      subject: `Your complaint has been addressed: ${ticket.subject}`,
      dedupKey: `complaint_resolved:${ticket.id}`,
    }).catch(() => undefined);
  }
  return ok({ status: "closed" });
});
