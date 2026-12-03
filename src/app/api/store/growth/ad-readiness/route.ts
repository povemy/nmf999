import { db } from "@/lib/db";
import { handle, ok } from "@/lib/api";
import { requireActiveSellerStore } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limit";
import { effectiveThresholdMinor, loadAdsTierConfig } from "@/lib/ad-events/config";
import { tierForPrice } from "@/lib/ad-events/units";
import { feedTokenFor } from "@/lib/ad-events/feed-token";
import { getCommissionSettings } from "@/lib/commission";

export const dynamic = "force-dynamic";

// GET /api/store/growth/ad-readiness — Seller Centre "Growth & Ads" payload
// (workplan T-P1-TIER-2). Seller-scoped via the session — the store is NEVER
// taken from query parameters.
//
// Returns:
//   • tier config + per-product classification (price-only, D14) using the
//     effective threshold (category override ?? platform default)
//   • 7-day funnel counts (product_view / add_to_cart) per product from the
//     SAME AnalyticsEvent storehouse the insights funnel reads
//   • effective commission percent for the break-even calculator context
//   • signed catalog-feed URLs (HMAC tokens, workplan T-P2-FEED-1) for the
//     three feed formats
export const GET = handle(async (req: Request) => {
  rateLimit(req, "growth", 60, 60_000);
  const { store } = await requireActiveSellerStore();

  const since7d = new Date(Date.now() - 7 * 86400000);

  const [tierConfig, commission, products, views, carts] = await Promise.all([
    loadAdsTierConfig(),
    getCommissionSettings(),
    db.product.findMany({
      where: { storeId: store.id, status: "active" },
      select: {
        id: true,
        title: true,
        slug: true,
        priceMinor: true,
        categoryId: true,
        commissionPercentOverride: true,
        variants: { where: { isActive: true }, select: { id: true, priceMinor: true, stock: true }, orderBy: { priceMinor: "asc" } },
      },
      orderBy: { createdAt: "desc" },
      take: 200,
    }),
    db.analyticsEvent.groupBy({
      by: ["productId"],
      where: { storeId: store.id, eventType: "product_view", createdAt: { gte: since7d } },
      _count: { _all: true },
    }),
    db.analyticsEvent.groupBy({
      by: ["productId"],
      where: { storeId: store.id, eventType: "add_to_cart", createdAt: { gte: since7d } },
      _count: { _all: true },
    }),
  ]);

  const categoryIds = [...new Set(products.map((p) => p.categoryId).filter((x): x is string => !!x))];
  const categories = categoryIds.length
    ? await db.category.findMany({ where: { id: { in: categoryIds } }, select: { id: true, name: true } })
    : [];
  const categoryName = new Map(categories.map((c) => [c.id, c.name]));
  const viewsByProduct = new Map(views.map((v) => [v.productId, v._count._all]));
  const cartsByProduct = new Map(carts.map((c) => [c.productId, c._count._all]));

  const token = feedTokenFor(store.id);
  const feedUrls = {
    meta: `/api/feeds/meta?store=${encodeURIComponent(store.slug)}&token=${token}`,
    tiktok: `/api/feeds/tiktok?store=${encodeURIComponent(store.slug)}&token=${token}`,
    google: `/api/feeds/google?store=${encodeURIComponent(store.slug)}&token=${token}`,
  };

  return ok({
    tier: {
      enabled: tierConfig.enabled,
      defaultThresholdMajor: tierConfig.defaultThresholdMinor / 100,
      categoryThresholdsMajor: tierConfig.categoryThresholdsMajor,
    },
    commissionPct: commission.defaultPercent ?? 0,
    store: { id: store.id, slug: store.slug, name: store.name },
    products: products.map((p) => {
      // Cheapest ACTIVE variant is the advertised price; product.priceMinor
      // is the fallback for variant-less drafts (defensive only).
      const priceMinor = p.variants[0]?.priceMinor && p.variants[0].priceMinor > 0 ? p.variants[0].priceMinor : p.priceMinor;
      const thresholdMinor = effectiveThresholdMinor(tierConfig, p.categoryId);
      const tier = tierConfig.enabled ? tierForPrice(priceMinor, thresholdMinor) : "A";
      return {
        id: p.id,
        title: p.title,
        slug: p.slug,
        priceMinor,
        categoryId: p.categoryId,
        categoryName: p.categoryId ? categoryName.get(p.categoryId) ?? null : null,
        commissionPct: p.commissionPercentOverride ?? commission.defaultPercent ?? 0,
        inStock: p.variants.some((v) => v.stock > 0),
        tier,
        thresholdMajor: thresholdMinor / 100,
        views7d: viewsByProduct.get(p.id) ?? 0,
        carts7d: cartsByProduct.get(p.id) ?? 0,
      };
    }),
    productsTruncated: products.length >= 200,
    feedUrls,
    generatedAt: new Date().toISOString(),
  });
});
