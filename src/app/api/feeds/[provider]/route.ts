import { db } from "@/lib/db";
import { effectiveThresholdMinor, loadAdsTierConfig } from "@/lib/ad-events/config";
import { tierForPrice, tierLabel } from "@/lib/ad-events/units";
import { verifyFeedToken } from "@/lib/ad-events/feed-token";

export const dynamic = "force-dynamic";

// GET /api/feeds/[provider]?store=<slug>&token=<sig>          — vendor feed
// GET /api/feeds/[provider]?platform=1&token=<sig>[&preferUnconnected=1]
//                                                             — platform feed
//
// Catalog feeds (workplan T-P2-FEED-1 / T-P2-TIER-1 / T-P5-CAT-1):
//   • provider: meta (RSS 2.0 XML), tiktok (JSON), google (Merchant XML)
//   • every item carries the SAME product id the canonical events use (D5)
//     and custom_label_0 = "tier-a" | "tier-b" (price-only tiers, D14)
//   • feeds stay COMPLETE & truthful — exclusion happens in Ads-Manager
//     product sets / listing groups / TikTok catalog filters, never here
//   • token = HMAC-SHA256(secret, "feed:" + scope) — see lib/ad-events/feed-token.ts
//     (FEED_TOKEN_SECRET env; IMPORT_TOKEN_ENC_KEY-derived sandbox fallback)
//   • platform feed spans ALL live stores, tier-a items first; with
//     preferUnconnected=1 (auction guard D11) it excludes stores that run
//     their own enabled ad pixels — platform discovery ads then soft-prefer
//     vendors NOMOFEE is not competing against in retargeting.
//
// Errors: 404 unknown provider/store · 403 missing/invalid token · 204 empty.

const PROVIDERS = new Set(["meta", "tiktok", "google"]);
const MAX_ITEMS = 500;

type FeedItem = {
  productId: string;
  title: string;
  description: string;
  storeSlug: string;
  storeName: string;
  productSlug: string;
  priceMinor: number;
  inStock: boolean;
  imageUrl: string | null;
  tier: "A" | "B";
  categoryName: string | null;
  updatedAt: Date;
};

function majorString(minor: number): string {
  return (minor / 100).toFixed(2);
}

function xmlEscape(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function stripDescription(description: string | null, fallback: string): string {
  const text = (description ?? "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
  return (text || fallback).slice(0, 800);
}

function appOrigin(): string {
  return (process.env.PUBLIC_APP_ORIGIN || "http://localhost:3000").replace(/\/$/, "");
}

function productLink(storeSlug: string, productSlug: string): string {
  return `${appOrigin()}/?sf=${encodeURIComponent(storeSlug)}&sp=${encodeURIComponent(productSlug)}`;
}

async function loadVendorItems(storeId: string, tierEnabled: boolean, thresholds: Awaited<ReturnType<typeof loadAdsTierConfig>>): Promise<FeedItem[]> {
  const products = await db.product.findMany({
    where: { storeId, status: "active" },
    select: {
      id: true, title: true, slug: true, description: true, priceMinor: true, categoryId: true, updatedAt: true,
      images: { select: { url: true }, orderBy: { sortOrder: "asc" }, take: 1 },
      variants: { where: { isActive: true }, select: { priceMinor: true, stock: true, imageUrl: true }, orderBy: { priceMinor: "asc" } },
    },
    orderBy: { createdAt: "desc" },
    take: MAX_ITEMS,
  });
  const store = await db.store.findUnique({ where: { id: storeId }, select: { slug: true, name: true } });
  return toItems(products, store?.slug ?? "", store?.name ?? "", tierEnabled, thresholds);
}

async function loadPlatformItems(preferUnconnected: boolean, tierEnabled: boolean, thresholds: Awaited<ReturnType<typeof loadAdsTierConfig>>): Promise<FeedItem[]> {
  const [stores, connectedStoreIds] = await Promise.all([
    db.store.findMany({
      where: { status: "live" },
      select: {
        id: true, slug: true, name: true,
        products: {
          where: { status: "active" },
          select: {
            id: true, title: true, slug: true, description: true, priceMinor: true, categoryId: true, updatedAt: true,
            images: { select: { url: true }, orderBy: { sortOrder: "asc" }, take: 1 },
            variants: { where: { isActive: true }, select: { priceMinor: true, stock: true, imageUrl: true }, orderBy: { priceMinor: "asc" } },
          },
          orderBy: { createdAt: "desc" },
          take: 60,
        },
      },
    }),
    preferUnconnected
      ? db.storeIntegration.findMany({
          where: { isEnabled: true, provider: { in: ["meta_pixel", "tiktok_pixel", "ga4"] } },
          select: { storeId: true },
        })
      : Promise.resolve([] as { storeId: string }[]),
  ]);
  const exclude = new Set(connectedStoreIds.map((r) => r.storeId));
  const items: FeedItem[] = [];
  for (const store of stores) {
    if (preferUnconnected && exclude.has(store.id)) continue;
    items.push(...(await toItems(store.products, store.slug, store.name, tierEnabled, thresholds)));
  }
  // Tier-A first (platform discovery ads prefer ad-ready inventory), then by recency.
  items.sort((a, b) => (a.tier === b.tier ? b.updatedAt.getTime() - a.updatedAt.getTime() : a.tier === "A" ? -1 : 1));
  return items.slice(0, MAX_ITEMS);
}

type ProductRow = {
  id: string; title: string; slug: string; description: string | null; priceMinor: number; categoryId: string | null; updatedAt: Date;
  images: { url: string }[];
  variants: { priceMinor: number; stock: number; imageUrl: string | null }[];
};

async function toItems(products: ProductRow[], storeSlug: string, storeName: string, tierEnabled: boolean, thresholds: Awaited<ReturnType<typeof loadAdsTierConfig>>): Promise<FeedItem[]> {
  const categoryIds = [...new Set(products.map((p) => p.categoryId).filter((x): x is string => !!x))];
  const categories = categoryIds.length
    ? await db.category.findMany({ where: { id: { in: categoryIds } }, select: { id: true, name: true } })
    : [];
  const categoryName = new Map(categories.map((c) => [c.id, c.name]));
  return products.map((p) => {
    const priceMinor = p.variants[0]?.priceMinor && p.variants[0].priceMinor > 0 ? p.variants[0].priceMinor : p.priceMinor;
    const inStock = p.variants.some((v) => v.stock > 0);
    const tier = tierEnabled ? tierForPrice(priceMinor, effectiveThresholdMinor(thresholds, p.categoryId)) : "A";
    return {
      productId: p.id,
      title: p.title,
      description: stripDescription(p.description, p.title),
      storeSlug,
      storeName,
      productSlug: p.slug,
      priceMinor,
      inStock,
      imageUrl: p.images[0]?.url ?? p.variants.find((v) => v.imageUrl)?.imageUrl ?? null,
      tier,
      categoryName: p.categoryId ? categoryName.get(p.categoryId) ?? null : null,
      updatedAt: p.updatedAt,
    };
  });
}

// ——— Renderers ————————————————————————————————————————————————————————————

function renderXmlFeed(channelTitle: string, channelLink: string, channelDescription: string, items: FeedItem[]): string {
  const entries = items
    .map((item) => {
      const link = productLink(item.storeSlug, item.productSlug);
      const image = item.imageUrl ? `<g:image_link>${xmlEscape(item.imageUrl)}</g:image_link>` : "";
      const category = item.categoryName ? `<g:product_type>${xmlEscape(item.categoryName)}</g:product_type>` : "";
      return `    <item>
      <g:id>${xmlEscape(item.productId)}</g:id>
      <g:title>${xmlEscape(item.title)}</g:title>
      <g:description>${xmlEscape(item.description)}</g:description>
      <g:link>${xmlEscape(link)}</g:link>
      ${image}
      <g:condition>new</g:condition>
      <g:availability>${item.inStock ? "in stock" : "out of stock"}</g:availability>
      <g:price>${majorString(item.priceMinor)} MYR</g:price>
      <g:brand>${xmlEscape(item.storeName)}</g:brand>
      ${category}
      <g:custom_label_0>${tierLabel(item.tier)}</g:custom_label_0>
    </item>`;
    })
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:g="http://base.google.com/ns/1.0">
  <channel>
    <title>${xmlEscape(channelTitle)}</title>
    <link>${xmlEscape(channelLink)}</link>
    <description>${xmlEscape(channelDescription)}</description>
${entries}
  </channel>
</rss>`;
}

type TiktokFeedItem = {
  product_id: string;
  title: string;
  description: string;
  availability: "in stock" | "out of stock";
  price: { value: string; currency: "MYR" };
  image_link: string | null;
  brand: string;
  product_url: string;
  category: string | null;
  custom_label_0: string;
};

function renderTiktokFeed(items: FeedItem[]): { data: TiktokFeedItem[] } {
  return {
    data: items.map((item) => ({
      product_id: item.productId,
      title: item.title,
      description: item.description,
      availability: item.inStock ? ("in stock" as const) : ("out of stock" as const),
      price: { value: majorString(item.priceMinor), currency: "MYR" as const },
      image_link: item.imageUrl,
      brand: item.storeName,
      product_url: productLink(item.storeSlug, item.productSlug),
      category: item.categoryName,
      custom_label_0: tierLabel(item.tier),
    })),
  };
}

// ——— Route ———————————————————————————————————————————————————————————————

export const GET = async (req: Request, ctx: { params: Promise<{ provider: string }> }) => {
  const { provider } = await ctx.params;
  if (!PROVIDERS.has(provider)) {
    return Response.json({ error: { code: "NOT_FOUND", message: "Unknown feed provider — use meta, tiktok or google." } }, { status: 404 });
  }

  const url = new URL(req.url);
  const isPlatform = url.searchParams.get("platform") === "1";
  const preferUnconnected = url.searchParams.get("preferUnconnected") === "1";
  const token = (url.searchParams.get("token") ?? "").trim();
  const storeSlug = (url.searchParams.get("store") ?? "").trim().slice(0, 80);

  let store: { id: string; slug: string; name: string; status: string } | null = null;
  let scope: string;
  if (isPlatform) {
    scope = "platform";
  } else {
    if (!storeSlug) {
      return Response.json({ error: { code: "VALIDATION", message: "store query parameter required (or platform=1 for the platform feed)." } }, { status: 400 });
    }
    store = await db.store.findUnique({ where: { slug: storeSlug }, select: { id: true, slug: true, name: true, status: true } });
    if (!store || store.status !== "live") {
      return Response.json({ error: { code: "NOT_FOUND", message: "Store not found or not live." } }, { status: 404 });
    }
    scope = store.id;
  }

  if (!verifyFeedToken(scope, token)) {
    return Response.json({ error: { code: "FORBIDDEN", message: "Invalid or missing feed token." } }, { status: 403 });
  }

  const tierConfig = await loadAdsTierConfig();
  const items = isPlatform
    ? await loadPlatformItems(preferUnconnected, tierConfig.enabled, tierConfig)
    : await loadVendorItems(store!.id, tierConfig.enabled, tierConfig);

  if (items.length === 0) {
    return new Response(null, { status: 204 });
  }

  const origin = appOrigin();
  if (provider === "tiktok") {
    const body = renderTiktokFeed(items);
    return Response.json(body, { headers: { "cache-control": "public, max-age=300" } });
  }

  const title = isPlatform ? "NOMOFEE Platform Catalog" : `${store!.name} — NOMOFEE Catalog`;
  const link = isPlatform ? origin : `${origin}/?sf=${encodeURIComponent(store!.slug)}`;
  const description = isPlatform
    ? "All live marketplace products (tier-a first). Use the tier-a product set for paid campaigns."
    : `Live catalog for ${store!.name} on NOMOFEE.`;
  const xml = renderXmlFeed(title, link, description, items);
  return new Response(xml, {
    headers: { "content-type": "application/rss+xml; charset=utf-8", "cache-control": "public, max-age=300" },
  });
};
