import { db } from "@/lib/db";
import { ok } from "@/lib/api";
import { parseJson } from "@/lib/json";
import { publicCache, PUBLIC_CACHE_TAGS } from "@/lib/public-cache";
import { loadPlatformPixels } from "@/lib/ad-events/config";

export const dynamic = "force-dynamic";

// GET /api/sf/pixels?store=<slug> — public browser-pixel configuration
// (workplan T-P2-PIX-1). Returns PIXEL IDS ONLY — never access tokens or any
// other secret (pixel ids are public in every page's HTML by definition).
//
// Response shape consumed by the client pixel-injector:
//   vendor:  [{ provider, pixelId }]  — the store's ENABLED integrations
//   platform: { meta?, tiktok?, ga4? } — the NOMOFEE platform pixel (dual-pixel)
// Consent note: the injector gates ALL firing on the nf_ad_consent cookie
// (open item O7 — full banner not built).
const CACHE_TTL_S = 60;

// Memoized loader — pixel IDs are public, per-request identical (no
// personalization), so the public-cache policy applies. Keyed by store slug.
const loadPixels = publicCache(
  async (storeSlug: string) => loadPixelsUncached(storeSlug),
  ["sf-pixels"],
  { ttl: CACHE_TTL_S, tags: [PUBLIC_CACHE_TAGS.market] },
);

async function loadPixelsUncached(storeSlug: string) {
  const store = await db.store.findUnique({
    where: { slug: storeSlug },
    select: {
      id: true,
      status: true,
      integrations: { where: { isEnabled: true, provider: { in: ["meta_pixel", "tiktok_pixel", "ga4"] } } },
    },
  });
  // Unknown store or not a live storefront → platform pixels only (the
  // dual-pixel contract applies to live surfaces; nothing leaks for dead ones).
  if (!store || store.status !== "live") {
    return { vendor: [], platform: await platformPixels() };
  }

  const vendor: { provider: "meta" | "tiktok" | "google"; pixelId: string }[] = [];
  for (const row of store.integrations) {
    const config = parseJson<Record<string, unknown>>(row.configJson, {});
    const pixelId = typeof config.pixelId === "string" ? config.pixelId.trim() : "";
    const measurementId = typeof config.measurementId === "string" ? config.measurementId.trim() : "";
    if (row.provider === "meta_pixel" && /^\d{6,}$/.test(pixelId)) vendor.push({ provider: "meta", pixelId });
    if (row.provider === "tiktok_pixel" && /^[A-Z0-9]{10,}$/i.test(pixelId)) vendor.push({ provider: "tiktok", pixelId });
    if (row.provider === "ga4" && /^G-[A-Z0-9]{6,}$/i.test(measurementId)) vendor.push({ provider: "google", pixelId: measurementId });
  }

  return { vendor, platform: await platformPixels() };
}

async function platformPixels() {
  const pixels = await loadPlatformPixels();
  return {
    meta: pixels.meta?.pixelId ?? null,
    tiktok: pixels.tiktok?.pixelId ?? null,
    ga4: pixels.ga4?.measurementId ?? null,
  };
}

export const GET = async (req: Request) => {
  const url = new URL(req.url);
  const storeSlug = (url.searchParams.get("store") ?? "").trim().slice(0, 80);

  const data = await loadPixels(storeSlug);

  // PART 2 / P2-CHG-A3: s-maxage=60 added — authorises a future shared/edge
  //  cache up to the SAME 60 s TTL the process cache already serves.
  return ok(data, { headers: { "cache-control": "public, max-age=30, s-maxage=60, stale-while-revalidate=60" } });
};
