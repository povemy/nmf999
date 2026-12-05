import { db } from "@/lib/db";
import { handle, ok, ApiError, notify } from "@/lib/api";
import { requireActiveSellerStore } from "@/lib/auth";

// POST /api/store/complaints/[id]/reply — seller responds to a buyer
// complaint (first-line resolution). Replying reopens the thread with the
// buyer. Escalated complaints stay admin-led; the seller reply is recorded
// for the admin's view but does not un-escalate.
export const POST = handle(async (req: Request, ctx: { params: Promise<{ id: string }> }) => {
  const { me, store } = await requireActiveSellerStore();
  const { id } = await ctx.params;
  const body = (await req.json().catch(() => ({}))) as { body?: string };

  const text = String(body.body ?? "").trim();
  if (text.length < 1 || text.length > 4000) throw new ApiError(400, "VALIDATION", "Reply must be 1–4000 characters");

  const ticket = await db.supportTicket.findUnique({
    where: { id },
    select: { id: true, storeId: true, status: true, buyerEmail: true, subject: true },
  });
  if (!ticket || ticket.storeId !== store.id) throw new ApiError(404, "NOT_FOUND", "Complaint not found");
  if (ticket.status === "closed") throw new ApiError(409, "CLOSED", "This complaint is closed");

  const message = await db.supportMessage.create({
    data: {
      ticketId: ticket.id,
      authorType: "seller",
      authorLabel: me.displayName || me.fullName,
      body: text,
    },
  });
  // An escalated complaint stays escalated (admin-led) — seller replies are
  // visible to all parties but do not reset the escalation.
  if (ticket.status !== "escalated") {
    await db.supportTicket.update({ where: { id: ticket.id }, data: { status: "pending", updatedAt: new Date() } });
  }
  if (ticket.buyerEmail) {
    await notify({
      event: "complaint.reply",
      channel: "email",
      recipient: ticket.buyerEmail,
      subject: `Seller reply on your complaint: ${ticket.subject}`,
      dedupKey: `complaint_reply:${message.id}`,
    }).catch(() => undefined);
  }
  return ok({ id: message.id, createdAt: message.createdAt.toISOString() });
});
