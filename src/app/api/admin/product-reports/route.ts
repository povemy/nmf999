import { db } from "@/lib/db";
import { handle, ok } from "@/lib/api";
import { requireAdmin } from "@/lib/auth";

// GET /api/admin/product-reports (requireAdmin) — counterfeit / prohibited
// product enforcement queue (Phase 4-E: MANDATORY platform enforcement).
export const GET = handle(async (req: Request) => {
  await requireAdmin();
  const url = new URL(req.url);
  const status = url.searchParams.get("status");

  const rows = await db.productReport.findMany({
    where: status ? { status } : {},
    orderBy: [{ status: "asc" }, { createdAt: "desc" }],
    take: 300,
    include: {
      product: {
        select: {
          id: true, title: true, status: true, slug: true, reportsCount: true,
          store: { select: { name: true, slug: true, seller: { select: { displayName: true, email: true, status: true } } } },
        },
      },
    },
  });
  return ok({
    reports: rows.map((r) => ({
      id: r.id,
      productId: r.productId,
      productTitle: r.product?.title ?? null,
      productStatus: r.product?.status ?? null,
      productSlug: r.product?.slug ?? null,
      storeName: r.product?.store?.name ?? null,
      storeSlug: r.product?.store?.slug ?? null,
      sellerName: r.product?.store?.seller?.displayName ?? null,
      sellerEmail: r.product?.store?.seller?.email ?? null,
      sellerStatus: r.product?.store?.seller?.status ?? null,
      productReportsCount: r.product?.reportsCount ?? 0,
      reporterType: r.reporterType,
      reasonType: r.reasonType,
      details: r.details,
      status: r.status,
      actionTaken: r.actionTaken,
      reviewedAt: r.reviewedAt ? r.reviewedAt.toISOString() : null,
      createdAt: r.createdAt.toISOString(),
    })),
  });
});
