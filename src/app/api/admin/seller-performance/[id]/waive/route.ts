import { db } from "@/lib/db";
import { handle, ok, ApiError, auditAdmin, notify } from "@/lib/api";
import { requireCap } from "@/lib/auth";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

// ============================================================================
// POST /api/admin/seller-performance/[id]/waive (RBAC refunds.manage + MFA) —
// the evidence waiver (fulfilment spec §4.4.3): the prompt's "do not
// immediately penalise sellers for genuine courier problems where supporting
// evidence is available" clause. A waived event NEVER counts toward the
// penalty ladder. Reason required (≥ 4 chars) — the waiver is itself audit
// material. A courier-integration outage auto-waives collection violations
// inside the outage window + 24h (the sweep does that; this route is the
// human path).
// ============================================================================

export const POST = handle(async (req: Request, ctx: Ctx) => {
  const admin = await requireCap("refunds.manage");
  const { id } = await ctx.params;
  const body = (await req.json().catch(() => ({}))) as { reason?: string };
  const reason = String(body.reason ?? "").trim();
  if (reason.length < 4) {
    throw new ApiError(400, "VALIDATION", "A waiver reason is required (min 4 characters) — it is audit material");
  }

  const event = await db.sellerPerformanceEvent.findUnique({ where: { id } });
  if (!event) throw new ApiError(404, "NOT_FOUND", "Performance event not found");
  if (event.waivedAt) throw new ApiError(409, "ALREADY_WAIVED", "This event is already waived");

  const updated = await db.sellerPerformanceEvent.update({
    where: { id },
    data: { waivedAt: new Date(), waivedBy: admin.email, waivedReason: reason },
  });

  await notify({
    event: "seller_performance.waived",
    channel: "email",
    recipient: "admin@nomofee.io",
    subject: `Performance event waived (${event.type} · ${event.orderNumber ?? "—"})`,
    dedupKey: `perf_waived:${event.id}`,
  }).catch(() => undefined);

  await auditAdmin({
    adminId: admin.id,
    adminEmail: admin.email,
    action: "seller_performance.waive",
    entityType: "seller_performance_event",
    entityId: event.id,
    before: { type: event.type, orderNumber: event.orderNumber, waived: false },
    after: { waived: true, reason },
  });

  return ok({ id: updated.id, waivedAt: updated.waivedAt ? updated.waivedAt.toISOString() : null });
});
