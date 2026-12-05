import { db } from "@/lib/db";
import { handle, ok, ApiError, notify } from "@/lib/api";
import { requireActiveSellerStore } from "@/lib/auth";

// ============================================================================
// GET /api/store/complaints (requireActiveSellerStore) — buyer complaints
// routed to this store (Phase 4-F: seller first-line resolution). Includes
// full message history; escalated complaints are flagged (admin has taken
// over — replies remain visible to the seller for transparency).
// ============================================================================

export const GET = handle(async () => {
  const { store } = await requireActiveSellerStore();
  const tickets = await db.supportTicket.findMany({
    where: { storeId: store.id, openedByType: "buyer" },
    orderBy: [{ status: "asc" }, { updatedAt: "desc" }],
    take: 200,
    include: { messages: { orderBy: { createdAt: "asc" } } },
  });
  return ok({
    complaints: tickets.map((t) => ({
      id: t.id,
      subject: t.subject,
      status: t.status,
      priority: t.priority,
      contextType: t.contextType,
      contextId: t.contextId,
      buyerEmail: t.buyerEmail,
      escalated: t.status === "escalated" || t.escalatedAt != null,
      escalatedAt: t.escalatedAt ? t.escalatedAt.toISOString() : null,
      createdAt: t.createdAt.toISOString(),
      updatedAt: t.updatedAt.toISOString(),
      messages: t.messages.map((m) => ({
        authorType: m.authorType,
        authorLabel: m.authorLabel,
        body: m.body,
        createdAt: m.createdAt.toISOString(),
      })),
    })),
  });
});
