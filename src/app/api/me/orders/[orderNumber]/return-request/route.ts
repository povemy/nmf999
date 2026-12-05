import { db } from "@/lib/db";
import { handle, ok, ApiError, logActivity, notify } from "@/lib/api";
import { requireShopper } from "@/lib/auth";
import type { MeAfterSalesDispute, ReturnRequestBody, ReturnRequestData, ReturnRequestsData } from "@/lib/types/api-contract";

export const dynamic = "force-dynamic";

// ============================================================================
// BUYER RETURN / EXCHANGE REQUESTS — seller-managed model (2026-12-05 refactor).
// POST: the buyer submits a return/exchange request; it is ROUTED TO THE
// SELLER (first-line resolution — the seller approves/rejects/requests info
// in /api/store/returns). Escalation to platform mediation is a separate,
// explicit buyer action (POST /api/me/returns/[id]/escalate). Money NEVER
// moves here — refunds stay in the seller-requested Refund flow.
// ============================================================================

/** Configurable first-response SLA for sellers (hours). */
const SELLER_RESPONSE_SLA_HOURS = 48;

export const POST = handle(async (req: Request, ctx: { params: Promise<{ orderNumber: string }> }) => {
  const me = await requireShopper();
  const { orderNumber } = await ctx.params;
  const body = (await req.json().catch(() => ({}))) as ReturnRequestBody;

  const reason = String(body.reason ?? "").trim();
  const type = body.type == null || String(body.type).trim() === "" ? "return" : String(body.type).trim().toLowerCase();
  if (reason.length < 10) {
    throw new ApiError(400, "VALIDATION", "Please describe the issue (at least 10 characters)");
  }
  if (!["return", "exchange"].includes(type)) {
    throw new ApiError(400, "VALIDATION", "type must be 'return' or 'exchange'");
  }

  const order = await db.order.findFirst({
    where: { orderNumber: orderNumber.trim().toUpperCase(), shopperId: me.id },
    select: { id: true, orderNumber: true, status: true, disputedFlag: true, storeId: true, store: { select: { name: true, seller: { select: { email: true } } } } },
  });
  if (!order) throw new ApiError(404, "NOT_FOUND", "No order with that number on your account");

  const openReturn = await db.returnRequest.findFirst({
    where: { orderId: order.id, status: { in: ["requested", "info_requested", "escalated"] } },
    select: { id: true },
  });
  if (openReturn) {
    throw new ApiError(409, "RETURN_EXISTS", "There is already an open return/exchange request for this order");
  }
  if (!["paid", "processing", "shipped", "delivered", "received", "completed"].includes(order.status)) {
    throw new ApiError(409, "INVALID_STATUS", `Return requests are not available for orders in status '${order.status}'`);
  }

  const responseDueAt = new Date(Date.now() + SELLER_RESPONSE_SLA_HOURS * 3_600_000);
  const created = await db.returnRequest.create({
    data: {
      orderId: order.id,
      orderNumber: order.orderNumber,
      storeId: order.storeId,
      shopperId: me.id,
      type: type as "return" | "exchange",
      reason,
      status: "requested",
      responseDueAt,
      messages: {
        create: {
          senderType: "shopper",
          senderName: me.fullName || me.email,
          body: reason,
        },
      },
    },
  });

  await logActivity({
    actorType: "shopper",
    actorId: me.id,
    actorLabel: me.email,
    action: "order.return_requested",
    entityType: "order",
    entityId: order.id,
    meta: { orderNumber: order.orderNumber, type, returnRequestId: created.id },
  });
  // Route to the seller (first-line responsibility) — best-effort notification.
  if (order.store?.seller?.email) {
    await notify({
      event: "return.requested",
      channel: "email",
      recipient: order.store.seller.email,
      subject: `New ${type} request for order ${order.orderNumber}`,
      dedupKey: `return_requested:${created.id}`,
    }).catch(() => undefined);
  }

  const payload: ReturnRequestData = {
    id: created.id,
    orderId: order.id,
    orderNumber: order.orderNumber,
    orderStatus: order.status,
    type: type as ReturnRequestData["type"],
    reason,
    status: created.status,
    createdAt: created.createdAt.toISOString(),
  };
  return ok(payload);
});

// GET — buyer-side visibility: current ReturnRequests for the order (new
// model) + legacy Dispute rows (orders from before the refactor).
export const GET = handle(async (_req: Request, ctx: { params: Promise<{ orderNumber: string }> }) => {
  const me = await requireShopper();
  const { orderNumber } = await ctx.params;

  const order = await db.order.findFirst({
    where: { orderNumber: orderNumber.trim().toUpperCase(), shopperId: me.id },
    select: { id: true, orderNumber: true, status: true },
  });
  if (!order) throw new ApiError(404, "NOT_FOUND", "No order with that number on your account");

  const [returns, disputes] = await Promise.all([
    db.returnRequest.findMany({
      where: { orderId: order.id },
      orderBy: { createdAt: "desc" },
      include: { messages: { orderBy: { createdAt: "asc" } } },
    }),
    db.dispute.findMany({
      where: { orderId: order.id },
      orderBy: { createdAt: "desc" },
      select: { id: true, reason: true, status: true, resolution: true, createdAt: true, resolvedAt: true },
    }),
  ]);

  const payload: ReturnRequestsData & {
    returns: {
      id: string;
      type: string;
      reason: string;
      status: string;
      resolutionNote: string | null;
      responseDueAt: string | null;
      respondedAt: string | null;
      resolvedAt: string | null;
      escalatedAt: string | null;
      createdAt: string;
      messages: { senderType: string; senderName: string; body: string; createdAt: string }[];
    }[];
  } = {
    orderNumber: order.orderNumber,
    orderStatus: order.status,
    disputes: disputes.map((d): MeAfterSalesDispute => ({
      id: d.id,
      reason: d.reason,
      status: d.status,
      resolution: d.resolution,
      createdAt: d.createdAt.toISOString(),
      resolvedAt: d.resolvedAt ? d.resolvedAt.toISOString() : null,
    })),
    returns: returns.map((r) => ({
      id: r.id,
      type: r.type,
      reason: r.reason,
      status: r.status,
      resolutionNote: r.resolutionNote,
      responseDueAt: r.responseDueAt ? r.responseDueAt.toISOString() : null,
      respondedAt: r.respondedAt ? r.respondedAt.toISOString() : null,
      resolvedAt: r.resolvedAt ? r.resolvedAt.toISOString() : null,
      escalatedAt: r.escalatedAt ? r.escalatedAt.toISOString() : null,
      createdAt: r.createdAt.toISOString(),
      messages: r.messages.map((m) => ({
        senderType: m.senderType,
        senderName: m.senderName,
        body: m.body,
        createdAt: m.createdAt.toISOString(),
      })),
    })),
  };
  return ok(payload);
});
