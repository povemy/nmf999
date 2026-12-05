import { db } from "@/lib/db";
import { handle, ok } from "@/lib/api";
import { requireActiveSellerStore } from "@/lib/auth";

// ============================================================================
// GET /api/store/returns (requireActiveSellerStore) — the seller's RETURNS &
// EXCHANGES queue (Phase 4-A: seller-managed). Filter ?status=, includes the
// full buyer conversation. Response-due (SLA) overdue requests surface first.
// ============================================================================
export const GET = handle(async (req: Request) => {
  const { store } = await requireActiveSellerStore();
  const url = new URL(req.url);
  const status = url.searchParams.get("status");

  const rows = await db.returnRequest.findMany({
    where: { storeId: store.id, ...(status ? { status } : {}) },
    orderBy: [{ status: "asc" }, { createdAt: "desc" }],
    take: 200,
    include: {
      messages: { orderBy: { createdAt: "asc" } },
      order: { select: { status: true, totalMinor: true, customerName: true } },
    },
  });
  const now = new Date();
  return ok({
    returns: rows.map((r) => ({
      id: r.id,
      orderNumber: r.orderNumber,
      orderStatus: r.order?.status ?? null,
      orderTotalMinor: r.order?.totalMinor ?? null,
      buyerName: r.order?.customerName ?? null,
      type: r.type,
      reason: r.reason,
      status: r.status,
      resolutionNote: r.resolutionNote,
      responseDueAt: r.responseDueAt ? r.responseDueAt.toISOString() : null,
      responseOverdue: r.responseDueAt ? r.responseDueAt < now && !r.respondedAt : false,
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
