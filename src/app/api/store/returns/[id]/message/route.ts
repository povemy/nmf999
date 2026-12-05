import { db } from "@/lib/db";
import { handle, ok, ApiError, notify } from "@/lib/api";
import { requireActiveSellerStore } from "@/lib/auth";

// POST /api/store/returns/[id]/message — seller continues the return
// conversation (e.g. arranging courier pickup for the exchange).
export const POST = handle(async (req: Request, ctx: { params: Promise<{ id: string }> }) => {
  const { me, store } = await requireActiveSellerStore();
  const { id } = await ctx.params;
  const body = (await req.json().catch(() => ({}))) as { body?: string };

  const text = String(body.body ?? "").trim();
  if (text.length < 1 || text.length > 2000) throw new ApiError(400, "VALIDATION", "Message must be 1–2000 characters");

  const rr = await db.returnRequest.findUnique({
    where: { id },
    select: { id: true, storeId: true, status: true, orderNumber: true, shopperId: true },
  });
  if (!rr || rr.storeId !== store.id) throw new ApiError(404, "NOT_FOUND", "Return request not found");
  if (["resolved", "rejected", "cancelled"].includes(rr.status)) throw new ApiError(409, "CLOSED", "This return request is closed");

  const message = await db.returnMessage.create({
    data: {
      returnRequestId: rr.id,
      senderType: "seller",
      senderName: me.displayName || me.fullName,
      body: text,
    },
  });
  const buyer = await db.shopperUser.findUnique({ where: { id: rr.shopperId }, select: { email: true } });
  if (buyer) {
    await notify({
      event: "return.message",
      channel: "email",
      recipient: buyer.email,
      subject: `Seller message on your return request (${rr.orderNumber})`,
      dedupKey: `return_msg:${message.id}`,
    }).catch(() => undefined);
  }
  return ok({ id: message.id, createdAt: message.createdAt.toISOString() });
});
