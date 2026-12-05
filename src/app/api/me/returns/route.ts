import { db } from "@/lib/db";
import { handle, ok } from "@/lib/api";
import { requireShopper } from "@/lib/auth";

// GET /api/me/returns — the buyer's after-sales inbox: every ReturnRequest
// they filed (all statuses) with the seller conversation, newest first.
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
