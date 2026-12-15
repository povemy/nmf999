import { db } from "@/lib/db";
import { handle, ok } from "@/lib/api";
import { requireActiveSellerStore } from "@/lib/auth";
import { safeRefreshWalletCache } from "@/lib/ledger";
import type { SellerDashboardCard, SellerDashboardData } from "@/lib/types/api-contract";

export const dynamic = "force-dynamic";

const EMPTY: SellerDashboardCard = { orders: 0, revenueMinor: 0, commissionMinor: 0, netMinor: 0 };

function startOfToday(): Date {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d;
}

// GET /api/store/dashboard — cards, low stock, latest orders, pending actions.

/** R2-UI — ledger-truth wallet snapshot for the dashboard e-wallet card:
 *  refresh the cached Wallet columns from the ledger (same pattern as
 *  /api/store/wallet) then read them back; a seller without a wallet yet
 *  degrades to zeros so the dashboard never breaks. */
async function loadWalletSummary(sellerId: string): Promise<{ availableMinor: number; pendingMinor: number }> {
  const wallet = await db.wallet.findUnique({ where: { sellerId } });
  if (!wallet) return { availableMinor: 0, pendingMinor: 0 };
  // safeRefresh — dashboard never breaks on a contended wallet row.
  const r = await safeRefreshWalletCache(wallet.id);
  const fresh = r.refreshed ? await db.wallet.findUnique({ where: { id: wallet.id } }) : r.cached;
  return { availableMinor: fresh?.availableMinor ?? 0, pendingMinor: fresh?.pendingMinor ?? 0 };
}

export const GET = handle(async () => {
  const { me, store } = await requireActiveSellerStore();
  const now = new Date();
  const t0 = startOfToday();
  const d7 = new Date(now.getTime() - 7 * 86400000);
  const d30 = new Date(now.getTime() - 30 * 86400000);

  // SLOW-008 (browser-audit Task 2-c) — the 30-day paid-orders query (with
  // items) used to run ALONE sequentially BEFORE the batch below; it only
  // needs store.id, so it is folded into the same Promise.all (7 queries in
  // flight instead of 1 + 6 back-to-back). The card loop moved after the
  // batch — output identical, dependencies unchanged (wallet summary reads
  // the memoized safeRefresh, not these rows).
  const [paidOrders, lowStock, latestOrders, unfulfilled, refundRequests, pendingProducts, wallet, openAfterSales, cancelledOrders, processedRefunds] = await Promise.all([
    db.order.findMany({
      // TS1117 fix (R2-UI): the two `paidAt` keys were merged — Prisma ANDs the
      // conditions, so this is behavior-identical to the previous duplicate key.
      where: { storeId: store.id, paidAt: { not: null, gte: d30 } },
      include: { items: { select: { commissionMinor: true } } },
    }),
    db.productVariant.findMany({
      where: {
        isActive: true,
        stock: { lte: 100000 },
        product: { is: { storeId: store.id, status: { notIn: ["archived", "banned"] } } },
      },
      include: { product: { select: { id: true, title: true, slug: true, status: true, images: { orderBy: { sortOrder: "asc" }, take: 1, select: { url: true } } } } },
      orderBy: { stock: "asc" },
      take: 50,
    }),
    db.order.findMany({
      where: { storeId: store.id },
      include: { items: { select: { id: true } } },
      orderBy: { createdAt: "desc" },
      take: 5,
    }),
    db.order.count({ where: { storeId: store.id, status: { in: ["paid", "processing"] } } }),
    db.refund.count({ where: { order: { is: { storeId: store.id } }, status: "requested" } }),
    db.product.count({ where: { storeId: store.id, status: "pending_review" } }),
    loadWalletSummary(me.id),
    // 2026-12-11 fix — buyer-filed after-sales requests awaiting the seller's
    // decision. The old `openRefundRequests` counter only sees seller-FILED
    // Refund rows (which start life only when the seller files one), so a
    // buyer-created refund/return request never moved the dashboard needle —
    // the owner-observed "no refund request on the overview" bug.
    db.returnRequest.count({
      where: { storeId: store.id, status: { in: ["requested", "info_requested"] } },
    }),
    // 2026-12-12 — cancelled/closed order count for the overview's Pending
    // actions tile (replaces "Products in review"). Same status set as the
    // Orders page's "Cancelled" tab so the tile count always matches the
    // list it deep-links to.
    db.order.count({ where: { storeId: store.id, status: { in: ["cancelled", "closed"] } } }),
    // 2026-12-15 fix — REFUND-AWARE REVENUE CARDS (owner-observed bug:
    // approving the NM-104080 refund left "Last 7 days" at RM13,358 / 305
    // orders — the cards were refund-blind). Folded into the same batch; the
    // order relation filter mirrors the paid-orders window so the two always
    // cover the same cohort.
    db.refund.findMany({
      where: { status: "processed", order: { storeId: store.id, paidAt: { not: null, gte: d30 } } },
      select: { orderId: true, amountMinor: true, commissionReversalMinor: true },
    }),
  ]);

  const cards: Record<string, SellerDashboardCard> = { today: { ...EMPTY }, "7d": { ...EMPTY }, "30d": { ...EMPTY } };
  const inWindow = (paidAt: Date, from: Date) => paidAt >= from;

  // REFUND NETTING — per-order, as-of-now cohort view: each card counts the
  // orders PAID in its window, netted against every refund already PROCESSED
  // on those orders (money that actually went back to the buyer; approved-
  // but-unprocessed refunds don't move money yet, matching the Insights tab's
  // "processed refunds only" convention). Refund rows are grouped per order so
  // partial refunds (admin partials, return refunds) net against revenue too.
  const refundsByOrder = new Map<string, { amountMinor: number; commissionReversalMinor: number }>();
  for (const r of processedRefunds) {
    const acc = refundsByOrder.get(r.orderId) ?? { amountMinor: 0, commissionReversalMinor: 0 };
    acc.amountMinor += r.amountMinor;
    acc.commissionReversalMinor += r.commissionReversalMinor;
    refundsByOrder.set(r.orderId, acc);
  }
  // Cancelled/closed orders are not sales (the refund that cancelled them is
  // the money event; the Pending-actions tile keeps the cancellation visible).
  const isStanding = (status: string) => status !== "cancelled" && status !== "closed";

  for (const o of paidOrders) {
    if (!isStanding(o.status)) continue;
    const paidAt = o.paidAt as Date;
    const commission = o.items.reduce((s, i) => s + i.commissionMinor, 0);
    const refunded = refundsByOrder.get(o.id);
    const revenue = o.totalMinor - (refunded?.amountMinor ?? 0);
    const commissionNet = commission - (refunded?.commissionReversalMinor ?? 0);
    const windows: [string, boolean][] = [
      ["today", inWindow(paidAt, t0)],
      ["7d", inWindow(paidAt, d7)],
      ["30d", true],
    ];
    for (const [key, hit] of windows) {
      if (!hit) continue;
      cards[key].orders += 1;
      cards[key].revenueMinor += revenue;
      cards[key].commissionMinor += commissionNet;
      cards[key].netMinor += revenue - commissionNet;
    }
  }

  const payload: SellerDashboardData = {
    cards: { today: cards.today, "7d": cards["7d"], "30d": cards["30d"] },
    // R2-UI — e-wallet snapshot (available + pending from ledger truth).
    wallet,
    lowStock: lowStock
      .filter((v) => v.stock <= v.lowStockThreshold)
      .slice(0, 10)
      .map((v) => ({
        id: v.id,
        name: v.name,
        optionValue: v.optionValue,
        sku: v.sku,
        stock: v.stock,
        lowStockThreshold: v.lowStockThreshold,
        productId: v.product.id,
        productTitle: v.product.title,
        imageUrl: v.product.images[0]?.url ?? null,
      })),
    latestOrders: latestOrders.map((o) => ({
      id: o.id,
      orderNumber: o.orderNumber,
      customerName: o.customerName,
      status: o.status,
      totalMinor: o.totalMinor,
      itemCount: o.items.length,
      createdAt: o.createdAt.toISOString(),
    })),
    pendingActions: {
      unfulfilledPaidOrders: unfulfilled,
      openRefundRequests: refundRequests,
      productsPendingReview: pendingProducts,
      openAfterSalesRequests: openAfterSales,
      cancelledOrders,
    },
  };
  return ok(payload);
});
