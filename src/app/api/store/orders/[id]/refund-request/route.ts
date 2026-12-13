import { db } from "@/lib/db";
import { handle, ok, ApiError, notify, logActivity } from "@/lib/api";
import { requireActiveSellerStore } from "@/lib/auth";
import type { RefundRequestBody, RefundRequestData } from "@/lib/types/api-contract";

export const dynamic = "force-dynamic";

// POST /api/store/orders/[id]/refund-request {amountMinor, reason?, restock?}
export const POST = handle(async (req: Request, ctx: { params: Promise<{ id: string }> }) => {
  const { me, store } = await requireActiveSellerStore();
  const { id } = await ctx.params;
  const body = (await req.json().catch(() => ({}))) as RefundRequestBody;

  const amountMinor = Number(body.amountMinor);
  // 3-stage audit fix (M1-4): strict integer — a fractional minor unit is
  // REJECTED, never silently rounded (12.5 → 13 changed the refunded amount vs
  // the seller's request). Consistent with payouts + admin wallet-adjust.
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) {
    throw new ApiError(400, "VALIDATION", "amountMinor must be a positive integer (fractional minor units are rejected)");
  }

  const order = await db.order.findFirst({
    where: { OR: [{ id }, { orderNumber: id }], storeId: store.id },
    include: { refunds: true },
  });
  if (!order) throw new ApiError(404, "NOT_FOUND", "Order not found");

  // RETURNS POLICY LINK (2026-12-12, audit F6): when the seller files a
  // refund for an order with an APPROVED return request, the refund row links
  // to it (processing auto-resolves the request), and the §5.6 fee settlement
  // widens the amount ceiling: refund_topup (seller-borne) = item refund +
  // receipted return-shipping fee — the fee was already capped at approval.
  //
  // X-10/T-01 fix: the link accepts RETURN-type requests only. An approved
  // EXCHANGE used to be a valid refund target — the seller could dispatch the
  // replacement AND refund the full order value against the same request
  // (live-confirmed double-dip: buyer keeps replacement + original + money).
  // R-08 fix: when the seller does not pass returnRequestId but the order HAS
  // an approved return-type request, the refund auto-links to it — the F6
  // auto-resolve coupling was unreachable from the seller UI (it never sends
  // the id), so sellers resolved requests manually without any refund link.
  let linkedReturn = body.returnRequestId
    ? await db.returnRequest.findFirst({
        where: { id: String(body.returnRequestId).trim(), orderId: order.id, storeId: store.id, status: "approved" },
        select: { id: true, type: true, feeBearer: true, returnFeeMinor: true, feeSettlement: true },
      })
    : null;
  if (body.returnRequestId && !linkedReturn) {
    throw new ApiError(404, "NOT_FOUND", "No approved return request with that id for this order");
  }
  if (linkedReturn && linkedReturn.type === "exchange") {
    throw new ApiError(
      409,
      "VALIDATION",
      "Refunds cannot be linked to an exchange request — dispatch the replacement to complete the exchange, or reject it and file a standalone refund."
    );
  }
  if (!linkedReturn) {
    linkedReturn = await db.returnRequest.findFirst({
      where: { orderId: order.id, storeId: store.id, status: "approved", type: "return" },
      select: { id: true, type: true, feeBearer: true, returnFeeMinor: true, feeSettlement: true },
    });
  }

  const refundableStatuses = ["paid", "processing", "shipped", "delivered", "received", "completed"];
  if (!refundableStatuses.includes(order.status)) {
    throw new ApiError(409, "INVALID_STATUS", `Cannot request refund for order in status '${order.status}'`);
  }

  const alreadyRequested = order.refunds.filter((r) => r.status !== "rejected").reduce((s, r) => s + r.amountMinor, 0);
  const feeAllowance = linkedReturn?.feeSettlement === "refund_topup" ? Math.max(0, linkedReturn.returnFeeMinor ?? 0) : 0;
  // T-03 mirror: a buyer-borne fee (refund_deduction) LOWERS the ceiling —
  // the core enforces it under the lock; the request-time check matches.
  const feeDeduction = linkedReturn?.feeSettlement === "refund_deduction" ? Math.max(0, linkedReturn.returnFeeMinor ?? 0) : 0;
  if (amountMinor > order.totalMinor + feeAllowance - feeDeduction - alreadyRequested) {
    throw new ApiError(409, "INVALID_AMOUNT", "Refund amount exceeds refundable balance");
  }

  const refund = await db.refund.create({
    data: {
      orderId: order.id,
      amountMinor,
      reason: body.reason != null ? String(body.reason) : null,
      status: "requested",
      requestedBy: "seller",
      restock: body.restock === undefined ? true : !!body.restock,
      ...(linkedReturn ? { returnRequestId: linkedReturn.id } : {}),
    },
  });

  await notify({
    event: "refund.requested",
    channel: "email",
    recipient: "admin@nomofee.io",
    subject: `Refund requested for ${order.orderNumber}`,
  });
  await logActivity({
    actorType: "seller",
    actorId: me.id,
    actorLabel: me.email,
    action: "refund.requested",
    entityType: "refund",
    entityId: refund.id,
    meta: { orderNumber: order.orderNumber, amountMinor, returnRequestId: linkedReturn?.id ?? null },
  });

  const payload: RefundRequestData = {
    ...refund,
    processedAt: refund.processedAt ? refund.processedAt.toISOString() : null,
    createdAt: refund.createdAt.toISOString(),
    updatedAt: refund.updatedAt.toISOString(),
  };
  return ok(payload, { status: 201 });
});
