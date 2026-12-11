import { db } from "@/lib/db";
import { handle, ok } from "@/lib/api";
import { requireActiveSellerStore } from "@/lib/auth";
import { effectiveRequestType } from "@/lib/returns-policy";

// ============================================================================
// GET /api/store/returns (requireActiveSellerStore) — the seller's RETURNS &
// EXCHANGES queue (Phase 4-A: seller-managed). Filter ?status=, includes the
// full buyer conversation. Response-due (SLA) overdue requests surface first.
// 2026-12-12 policy build: the row mapping now also carries the strict
// inspection-gated policy fields (reasonCode/faultParty, the fee decision,
// the exchange replacement timestamps, the inspection outcome) — ADDITIVE to
// the original shape, nothing renamed or removed.
// 2026-12-11 UX correction: each row also carries `effectiveType` — what the
// request MEANS given the order's lifecycle (pre-delivery → "refund",
// post-delivery → return/exchange). The queue UI groups on it; the raw
// `type` stays for the decision machine.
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
      effectiveType: effectiveRequestType(r.type, r.order?.status),
      reason: r.reason,
      status: r.status,
      resolutionNote: r.resolutionNote,
      responseDueAt: r.responseDueAt ? r.responseDueAt.toISOString() : null,
      responseOverdue: r.responseDueAt ? r.responseDueAt < now && !r.respondedAt : false,
      respondedAt: r.respondedAt ? r.respondedAt.toISOString() : null,
      resolvedAt: r.resolvedAt ? r.resolvedAt.toISOString() : null,
      escalatedAt: r.escalatedAt ? r.escalatedAt.toISOString() : null,
      createdAt: r.createdAt.toISOString(),
      // ---- strict inspection-gated policy fields (2026-12-12 build) ----
      reasonCode: r.reasonCode,
      faultParty: r.faultParty,
      feeBearer: r.feeBearer,
      returnFeeMinor: r.returnFeeMinor,
      redeliveryFeeMinor: r.redeliveryFeeMinor,
      feeSettlement: r.feeSettlement,
      feeSettledAt: r.feeSettledAt ? r.feeSettledAt.toISOString() : null,
      replacementVariantId: r.replacementVariantId,
      replacementDispatchedAt: r.replacementDispatchedAt ? r.replacementDispatchedAt.toISOString() : null,
      inspectedAt: r.inspectedAt ? r.inspectedAt.toISOString() : null,
      inspectionNote: r.inspectionNote,
      messages: r.messages.map((m) => ({
        senderType: m.senderType,
        senderName: m.senderName,
        body: m.body,
        createdAt: m.createdAt.toISOString(),
      })),
    })),
  });
});
