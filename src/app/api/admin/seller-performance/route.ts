import { db } from "@/lib/db";
import { handle, ok } from "@/lib/api";
import { requireAdmin } from "@/lib/auth";

export const dynamic = "force-dynamic";

// ============================================================================
// GET /api/admin/seller-performance (requireAdmin) — the seller fulfilment
// performance console (fulfilment spec §4.4 / Phase 3, 2026-12-12 build).
// ----------------------------------------------------------------------------
// Lists SellerPerformanceEvent rows (recorded by the fulfilment-watch sweep +
// admin-adjudicated false_shipment_claim) grouped for review, with the
// Phase-1 penalty ladder math (last 30 days, waived events excluded):
//     1 event / 30d → warning notification
//   2–3 / 30d       → standing penalty (search-ranking demotion — Phase 2)
//   4–5 / 30d       → moderation reinstated for new listings (Phase 2)
//    6+ / 30d       → suspension recommendation to admin (never automatic)
// The console is record + notify + admin-waive ONLY in Phase 1 — automated
// enforcement lands in Phase 2 after data accumulates (spec §4.4.4).
// ============================================================================

const LADDER_WINDOW_DAYS = 30;

export const GET = handle(async () => {
  await requireAdmin();
  const now = new Date();
  const windowStart = new Date(now.getTime() - LADDER_WINDOW_DAYS * 86_400_000);

  const events = await db.sellerPerformanceEvent.findMany({
    orderBy: { createdAt: "desc" },
    take: 400,
    include: {
      store: { select: { name: true, slug: true, status: true, seller: { select: { email: true, displayName: true, status: true } } } },
    },
  });

  // Ladder math per seller: count only UNWAIVED events inside the window.
  const countsBySeller = new Map<string, number>();
  for (const e of events) {
    if (e.waivedAt || e.createdAt < windowStart) continue;
    countsBySeller.set(e.sellerId, (countsBySeller.get(e.sellerId) ?? 0) + 1);
  }
  const ladderFor = (count: number) =>
    count <= 0
      ? { stage: "clear" as const, action: null }
      : count === 1
        ? { stage: "warning" as const, action: "Send the seller a warning notification" }
        : count <= 3
          ? { stage: "standing_penalty" as const, action: "Phase 2: search-ranking demotion (ranking.weights)" }
          : count <= 5
            ? { stage: "moderation" as const, action: "Phase 2: reinstate moderation for new listings" }
            : { stage: "suspend_recommend" as const, action: "Recommend suspension review (never automatic — Seller.status enforcement 403-blocks store ops)" };

  return ok({
    windowDays: LADDER_WINDOW_DAYS,
    sellers: [...countsBySeller.entries()].map(([sellerId, count]) => ({ sellerId, events30d: count, ladder: ladderFor(count) })),
    events: events.map((e) => ({
      id: e.id,
      sellerId: e.sellerId,
      storeId: e.storeId,
      storeName: e.store?.name ?? null,
      storeStatus: e.store?.status ?? null,
      sellerEmail: e.store?.seller?.email ?? null,
      sellerStatus: e.store?.seller?.status ?? null,
      type: e.type,
      orderId: e.orderId,
      orderNumber: e.orderNumber,
      delayMinutes: e.delayMinutes,
      evidenceJson: e.evidenceJson,
      waivedAt: e.waivedAt ? e.waivedAt.toISOString() : null,
      waivedBy: e.waivedBy,
      waivedReason: e.waivedReason,
      countsTowardLadder: !e.waivedAt && e.createdAt >= windowStart,
      createdAt: e.createdAt.toISOString(),
    })),
  });
});
