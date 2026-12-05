import { db } from "@/lib/db";
import { handle, ok, ApiError, notify } from "@/lib/api";
import { requireShopper } from "@/lib/auth";

// POST /api/me/complaints/[id]/message — buyer continues the complaint
// conversation with the seller (and, after escalation, with the admin).
export const POST = handle(async (req: Request, ctx: { params: Promise<{ id: string }> }) => {
  const me = await requireShopper();
  const { id } = await ctx.params;
  const body = (await req.json().catch(() => ({}))) as { body?: string };

  const text = String(body.body ?? "").trim();
  if (text.length < 1 || text.length > 4000) throw new ApiError(400, "VALIDATION", "Message must be 1–4000 characters");

  const ticket = await db.supportTicket.findUnique({
    where: { id },
    select: { id: true, shopperId: true, status: true, sellerEmail: true, subject: true },
  });
  if (!ticket || ticket.shopperId !== me.id) throw new ApiError(404, "NOT_FOUND", "Complaint not found");
  if (ticket.status === "closed") throw new ApiError(409, "CLOSED", "This complaint is closed");

  const message = await db.supportMessage.create({
    data: {
      ticketId: ticket.id,
      authorType: "buyer",
      authorLabel: me.fullName || me.email,
      body: text,
    },
  });
  await db.supportTicket.update({ where: { id: ticket.id }, data: { status: "open", updatedAt: new Date() } });
  if (ticket.sellerEmail) {
    await notify({
      event: "complaint.message",
      channel: "email",
      recipient: ticket.sellerEmail,
      subject: `Buyer reply on complaint: ${ticket.subject}`,
      dedupKey: `complaint_msg:${message.id}`,
    }).catch(() => undefined);
  }
  return ok({ id: message.id, createdAt: message.createdAt.toISOString() });
});
