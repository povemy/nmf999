import { db } from "@/lib/db";
import { handle, ok } from "@/lib/api";
import { requireShopper } from "@/lib/auth";
import { effectiveRequestType } from "@/lib/returns-policy";

// GET /api/me/returns — the buyer's after-sales inbox: every ReturnRequest
// they filed (all statuses) with the seller conversation, newest first.
// 2026-12-11 UX correction: rows carry `effectiveType` — what the request
// means given the order's lifecycle (pre-delivery → "refund": there is no
// parcel to send back, so it reads as the money-back request it is; post-
// delivery keeps the honest return/exchange type).
export const GET = handle(async () => {
  const me = await requireShopper();
  const rows = await db.returnRequest.findMany({
    where: { shopperId: me.id },
    orderBy: { createdAt: "desc" },
    take: 100,
    include: {
      messages: { orderBy: { createdAt: "asc" } },
      order: { select: { status: true, store: { select: { name: true, slug: true } } } },
    },
  });
  return ok({
    returns: rows.map((r) => ({
      id: r.id,
      orderNumber: r.orderNumber,
      storeName: r.order?.store?.name ?? null,
      storeSlug: r.order?.store?.slug ?? null,
      orderStatus: r.order?.status ?? null,
      type: r.type,
      effectiveType: effectiveRequestType(r.type, r.order?.status),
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
  });
});
