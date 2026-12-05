import { db } from "@/lib/db";
import { handle, ok, ApiError, logActivity } from "@/lib/api";
import { requireShopper } from "@/lib/auth";

// ============================================================================
// POST /api/products/[id]/report (requireShopper) — counterfeit / prohibited
// product reporting (Phase 4-E: MANDATORY platform enforcement). Increments
// Product.reportsCount (finally wiring the previously dead column) and files
// a ProductReport for the admin enforcement queue. Sellers are responsible
// for authenticity; the platform investigates and removes violating listings.
// ============================================================================

const REASONS = ["counterfeit", "prohibited", "misleading_listing", "scam", "other"] as const;

export const POST = handle(async (req: Request, ctx: { params: Promise<{ id: string }> }) => {
  const me = await requireShopper();
  const { id } = await ctx.params;
  const body = (await req.json().catch(() => ({}))) as { reasonType?: string; details?: string };

  const reasonType = String(body.reasonType ?? "");
  if (!REASONS.includes(reasonType as (typeof REASONS)[number])) {
    throw new ApiError(400, "VALIDATION", `reasonType must be one of: ${REASONS.join(", ")}`);
  }
  const details = String(body.details ?? "").trim() || null;

  const product = await db.product.findUnique({ where: { id }, select: { id: true, title: true, storeId: true, reportsCount: true } });
  if (!product) throw new ApiError(404, "NOT_FOUND", "Product not found");

  // Basic anti-abuse: one open report per shopper per product.
  const existing = await db.productReport.findFirst({
    where: { productId: product.id, reporterShopperId: me.id, status: { in: ["submitted", "reviewing"] } },
    select: { id: true },
  });
  if (existing) throw new ApiError(409, "ALREADY_REPORTED", "You already have an open report for this product");

  const created = await db.productReport.create({
    data: {
      productId: product.id,
      reporterType: "shopper",
      reporterShopperId: me.id,
      reasonType,
      details,
      status: "submitted",
    },
  });
  await db.product.update({ where: { id: product.id }, data: { reportsCount: { increment: 1 } } });
  await logActivity({
    actorType: "shopper",
    actorId: me.id,
    actorLabel: me.email,
    action: "product.reported",
    entityType: "product",
    entityId: product.id,
    meta: { reasonType, productReportId: created.id, title: product.title },
  });
  return ok({ id: created.id });
});
