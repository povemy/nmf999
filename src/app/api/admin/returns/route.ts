import { db } from "@/lib/db";
import { handle, ok } from "@/lib/api";
import { requireAnyCap } from "@/lib/auth";

// ============================================================================
// GET /api/admin/returns (requireAdmin) — platform-wide returns/exchanges
// oversight (Phase 4-A). Escalated requests (platform mediation) first;
// includes order context + full conversations for mediation review.
// ============================================================================

export const GET = handle(async (req: Request) => {
  // T-08/C-08 fix: cap-gate the queue views — any admin role used to read buyer
  // emails + full after-sales conversations here while the resolve actions
  // required refunds/disputes caps (read > write privilege inversion).
  await requireAnyCap("refunds.manage", "disputes.manage");
  const url = new URL(req.url);
  const status = url.searchParams.get("status");

  const rows = await db.returnRequest.findMany({
    where: status ? { status } : {},
    orderBy: [{ status: "asc" }, { createdAt: "desc" }],
    take: 300,
    include: {
      messages: { orderBy: { createdAt: "asc" } },
      order: { select: { id: true, status: true, totalMinor: true, customerEmail: true, store: { select: { name: true, slug: true } } } },
    },
  });
  const now = new Date();
  return ok({
    returns: rows.map((r) => ({
      id: r.id,
      orderNumber: r.orderNumber,
      orderId: r.orderId,
      orderStatus: r.order?.status ?? null,
      orderTotalMinor: r.order?.totalMinor ?? null,
      storeName: r.order?.store?.name ?? null,
      storeSlug: r.order?.store?.slug ?? null,
      buyerEmail: r.order?.customerEmail ?? null,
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
