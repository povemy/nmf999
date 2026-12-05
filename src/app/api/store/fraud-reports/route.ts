import { db } from "@/lib/db";
import { handle, ok, ApiError } from "@/lib/api";
import { requireActiveSellerStore } from "@/lib/auth";
import { toJson } from "@/lib/json";

// ============================================================================
// FRAUD INVESTIGATION REQUESTS (Phase 4-D) — seller-requested investigations
// into suspicious orders/buyers, on top of the platform's baseline payment
// security monitoring.
//   GET  /api/store/fraud-reports — this seller's cases + status
//   POST /api/store/fraud-reports — {orderNumber?, category, description, evidence?[]}
// Admin investigates via /api/admin/fraud-reports.
// ============================================================================

const CATEGORIES = ["suspicious_order", "payment_fraud", "platform_abuse", "buyer_behaviour", "other"] as const;

export const GET = handle(async () => {
  const { me } = await requireActiveSellerStore();
  const rows = await db.fraudReport.findMany({
    where: { sellerId: me.id },
    orderBy: { createdAt: "desc" },
    take: 100,
  });
  return ok({
    reports: rows.map((r) => ({
      id: r.id,
      orderNumber: r.orderNumber,
      category: r.category,
      description: r.description,
      status: r.status,
      findings: r.findings,
      assignedEmail: r.assignedEmail,
      resolvedAt: r.resolvedAt ? r.resolvedAt.toISOString() : null,
      createdAt: r.createdAt.toISOString(),
    })),
  });
});

export const POST = handle(async (req: Request) => {
  const { me, store } = await requireActiveSellerStore();
  const body = (await req.json().catch(() => ({}))) as { orderNumber?: string; category?: string; description?: string; evidence?: string[] };

  const category = String(body.category ?? "suspicious_order");
  if (!CATEGORIES.includes(category as (typeof CATEGORIES)[number])) {
    throw new ApiError(400, "VALIDATION", `category must be one of: ${CATEGORIES.join(", ")}`);
  }
  const description = String(body.description ?? "").trim();
  if (description.length < 10 || description.length > 4000) {
    throw new ApiError(400, "VALIDATION", "Please describe the suspicious activity (10–4000 characters)");
  }

  let orderId: string | null = null;
  let orderNumber: string | null = null;
  let buyerEmail: string | null = null;
  if (typeof body.orderNumber === "string" && body.orderNumber.trim()) {
    const order = await db.order.findFirst({
      where: { orderNumber: body.orderNumber.trim().toUpperCase(), storeId: store.id },
      select: { id: true, orderNumber: true, customerEmail: true },
    });
    if (!order) throw new ApiError(404, "NOT_FOUND", "No such order in your store");
    orderId = order.id;
    orderNumber = order.orderNumber;
    buyerEmail = order.customerEmail;
  }

  const evidence = Array.isArray(body.evidence)
    ? body.evidence.filter((e): e is string => typeof e === "string").slice(0, 20)
    : [];

  const created = await db.fraudReport.create({
    data: {
      reporterType: "seller",
      reporterId: me.id,
      sellerId: me.id,
      orderId,
      orderNumber,
      buyerEmail,
      category,
      description,
      evidenceJson: toJson(evidence),
      status: "submitted",
    },
  });
  return ok({ id: created.id, status: created.status });
});
