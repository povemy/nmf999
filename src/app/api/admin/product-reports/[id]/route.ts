import { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { handle, ok, ApiError, auditAdmin, logActivity, notify } from "@/lib/api";
import { requireCap } from "@/lib/auth";
import { readBody, str, optBool } from "@/app/api/admin/_helpers";

// ============================================================================
// PATCH /api/admin/product-reports/[id] (products.moderate)
// Resolve a counterfeit/prohibited-product report:
//   {status: "reviewing"|"actioned"|"dismissed", actionTaken?, banProduct?: boolean}
// banProduct:true additionally bans the listing via the same state change the
// moderation ban endpoint applies (status "banned" + rejectReason) — listing
// removal is MANDATORY enforcement for confirmed counterfeit/prohibited items.
// Account-level action (suspend/terminate seller) uses the existing endpoints.
// ProductReport.productId is a plain string (no FK) — product context is
// fetched explicitly.
// ============================================================================

export const PATCH = handle(async (req: NextRequest, ctx: { params: Promise<{ id: string }> }) => {
  const admin = await requireCap("products.moderate");
  const { id } = await ctx.params;
  const body = await readBody(req);

  const existing = await db.productReport.findUnique({ where: { id } });
  if (!existing) throw new ApiError(404, "NOT_FOUND", "Product report not found");

  const status = str(body, "status");
  if (status != null && !["reviewing", "actioned", "dismissed"].includes(status)) {
    throw new ApiError(400, "VALIDATION", "status must be reviewing | actioned | dismissed");
  }
  const actionTaken = str(body, "actionTaken");
  const banProduct = optBool(body, "banProduct") === true;

  const product = banProduct
    ? await db.product.findUnique({
        where: { id: existing.productId },
        select: { id: true, title: true, storeId: true, store: { select: { seller: { select: { email: true } } } } },
      })
    : null;
  if (banProduct && !product) throw new ApiError(404, "NOT_FOUND", "Product no longer exists");

  if (banProduct && product) {
    const reason = actionTaken ?? `Enforcement: ${existing.reasonType} report`;
    await db.product.update({
      where: { id: product.id },
      data: { status: "banned", rejectReason: reason },
    });
    await db.featuredSlot.deleteMany({ where: { productId: product.id } }).catch(() => undefined);
    if (product.store?.seller?.email) {
      await notify({
        event: "product.banned",
        channel: "email",
        recipient: product.store.seller.email,
        subject: `Your product has been removed: ${product.title}`,
        dedupKey: `product_banned:${product.id}:${id}`,
      }).catch(() => undefined);
    }
  }

  const data: Record<string, unknown> = {};
  if (status) data.status = status;
  if (actionTaken != null) data.actionTaken = banProduct ? `${actionTaken ?? "Listing banned"}; listing banned` : actionTaken;
  if (status === "actioned" || status === "dismissed") data.reviewedAt = new Date();

  await db.productReport.update({ where: { id }, data });
  await auditAdmin({
    adminId: admin.id,
    adminEmail: admin.email,
    action: "product_report.update",
    entityType: "product_report",
    entityId: id,
    before: { status: existing.status },
    after: { ...data, banProduct },
  });
  await logActivity({
    actorType: "admin",
    actorId: admin.id,
    actorLabel: admin.email,
    action: "product_report.update",
    entityType: "product_report",
    entityId: id,
    meta: { ...data, banProduct, productId: existing.productId },
  });
  return ok({ id, banned: banProduct });
});
