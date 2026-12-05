import { db } from "@/lib/db";
import { handle, ok } from "@/lib/api";
import { requireAdmin } from "@/lib/auth";

// GET /api/admin/fraud-reports (requireAdmin) — fraud investigation queue
// (Phase 4-D): seller-requested + admin-initiated cases across the platform.
// FraudReport.sellerId is a PLAIN string (no FK by design — cases outlive
// seller rows), so seller/store context is joined in-memory after the fetch.
export const GET = handle(async (req: Request) => {
  await requireAdmin();
  const url = new URL(req.url);
  const status = url.searchParams.get("status");

  const rows = await db.fraudReport.findMany({
    where: status ? { status } : {},
    orderBy: [{ status: "asc" }, { createdAt: "desc" }],
    take: 300,
  });
  const sellerIds = [...new Set(rows.map((r) => r.sellerId))];
  const sellers = sellerIds.length
    ? await db.seller.findMany({
        where: { id: { in: sellerIds } },
        select: { id: true, displayName: true, email: true, store: { select: { name: true, slug: true } } },
      })
    : [];
  const bySeller = new Map(sellers.map((s) => [s.id, s]));

  return ok({
    reports: rows.map((r) => {
      const s = bySeller.get(r.sellerId);
      return {
        id: r.id,
        reporterType: r.reporterType,
        sellerName: s?.displayName ?? null,
        sellerEmail: s?.email ?? null,
        storeName: s?.store?.name ?? null,
        storeSlug: s?.store?.slug ?? null,
        orderNumber: r.orderNumber,
        buyerEmail: r.buyerEmail,
        category: r.category,
        description: r.description,
        evidence: JSON.parse(r.evidenceJson || "[]") as string[],
        status: r.status,
        findings: r.findings,
        assignedEmail: r.assignedEmail,
        resolvedAt: r.resolvedAt ? r.resolvedAt.toISOString() : null,
        createdAt: r.createdAt.toISOString(),
      };
    }),
  });
});
