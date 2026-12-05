import { db } from "@/lib/db";
import { handle, ok, ApiError, notify } from "@/lib/api";
import { requireShopper } from "@/lib/auth";

// POST /api/me/returns/[id]/message — buyer adds a message to the return
// conversation (evidence, answers to seller questions, photos described…).
export const POST = handle(async (req: Request, ctx: { params: Promise<{ id: string }> }) => {
  const me = await requireShopper();
  const { id } = await ctx.params;
  const body = (await req.json().catch(() => ({}))) as { body?: string };

  const text = String(body.body ?? "").trim();
  if (text.length < 1 || text.length > 2000) throw new ApiError(400, "VALIDATION", "Message must be 1–2000 characters");

  const rr = await db.returnRequest.findUnique({
    where: { id },
    select: { id: true, status: true, orderNumber: true, storeId: true, store: { select: { seller: { select: { email: true } } } } },
  });
  if (!rr || rr.storeId == null) throw new ApiError(404, "NOT_FOUND", "Return request not found");
  // Ownership: the return's shopper must be the caller (storeId select guards
  // cross-tenant reads; the explicit shopper check is below via shopperId).
  const rrFull = await db.returnRequest.findUnique({ where: { id }, select: { shopperId: true } });
  if (!rrFull || rrFull.shopperId !== me.id) throw new ApiError(404, "NOT_FOUND", "Return request not found");
  if (["resolved", "rejected", "cancelled"].includes(rr.status)) {
    throw new ApiError(409, "CLOSED", "This return request is closed");
  }

  const message = await db.returnMessage.create({
    data: {
      returnRequestId: rr.id,
      senderType: "shopper",
      senderName: me.fullName || me.email,
      body: text,
    },
  });
  if (rr.store?.seller?.email) {
    await notify({
      event: "return.message",
      channel: "email",
      recipient: rr.store.seller.email,
      subject: `New message on return request (${rr.orderNumber})`,
      dedupKey: `return_msg:${message.id}`,
    }).catch(() => undefined);
  }
  return ok({ id: message.id, createdAt: message.createdAt.toISOString() });
});
