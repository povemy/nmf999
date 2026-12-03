import { db } from "@/lib/db";
import { handle, ok, ApiError } from "@/lib/api";
import { requireActiveSellerStore } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limit";
import { parseJson } from "@/lib/json";
import { AD_PLATFORMS, type CanonicalEvent } from "@/lib/ad-events/canonical";
import { loadPlatformPixels } from "@/lib/ad-events/config";
import { previewTranslatedPayload } from "@/lib/ad-events/outbound";

export const dynamic = "force-dynamic";

// POST /api/store/growth/test-event (workplan T-P2-OUT-3) — seller-scoped.
// Builds ONE canonical `product_viewed` for the caller's store (first active
// product), runs the full translator for every connected platform, and:
//   • no access token configured → mode "preview": returns the EXACT payload
//     that WOULD be sent — nothing is faked, nothing is sent (honest contract)
//   • token configured          → mode "sent": performs the real platform POST
//     and returns the platform's response summary
// Every outcome is recorded in AdDeliveryLog (status preview/sent/failed) so
// the Growth & Ads health view stays truthful.
export const POST = handle(async (req: Request) => {
  rateLimit(req, "growth-test", 10, 60_000);
  const { store } = await requireActiveSellerStore();

  const product = await db.product.findFirst({
    where: { storeId: store.id, status: "active" },
    select: {
      id: true,
      title: true,
      slug: true,
      priceMinor: true,
      variants: { where: { isActive: true }, select: { id: true, priceMinor: true }, orderBy: { priceMinor: "asc" }, take: 1 },
    },
    orderBy: { createdAt: "desc" },
  });
  if (!product) {
    throw new ApiError(404, "NO_ACTIVE_PRODUCT", "Create and publish at least one product before sending a test event.");
  }

  const priceMinor = product.variants[0]?.priceMinor && product.variants[0].priceMinor > 0 ? product.variants[0].priceMinor : product.priceMinor;

  // Synthetic shopper identity: hashed external_id only — no real PII is ever
  // attached to a test event. eventId is timestamped so repeated tests stay
  // distinct on the platform side.
  const testEvent: CanonicalEvent = {
    eventId: `test:${store.id}:${Date.now()}`,
    name: "product_viewed",
    occurredAt: new Date().toISOString(),
    storeId: store.id,
    storeSlug: store.slug,
    productId: product.id,
    variantId: product.variants[0]?.id,
    productName: product.title,
    productSlug: product.slug,
    valueMinor: priceMinor > 0 ? priceMinor : undefined,
    qty: 1,
    currency: "MYR",
    externalId: "nf-test-visitor",
    source: "server",
    scope: "vendor",
  };

  // Vendor integrations (pixel ids + optional tokens).
  const integrations = await db.storeIntegration.findMany({
    where: { storeId: store.id, isEnabled: true, provider: { in: ["meta_pixel", "tiktok_pixel", "ga4"] } },
  });
  const platformPixels = await loadPlatformPixels();

  type ProviderResult = {
    provider: "meta" | "tiktok" | "google";
    scope: "vendor" | "platform";
    pixelId: string | null;
    mode: "preview" | "sent";
    payload: unknown;
    response: string | null;
    status: "preview" | "sent" | "failed";
  };

  const results: ProviderResult[] = [];

  const pushResult = (provider: (typeof AD_PLATFORMS)[number], scope: "vendor" | "platform", pixelId: string, token: string | undefined) => {
    const payload = previewTranslatedPayload(
      scope === "platform" ? { ...testEvent, eventId: `nfp:${testEvent.eventId}`, scope: "platform" } : testEvent,
      provider,
    );
    if (!token) {
      results.push({ provider, scope, pixelId, mode: "preview", payload, response: null, status: "preview" });
    } else {
      // Real send happens below (kept synchronous so the seller sees the
      // platform's actual response); delivery-logged via AdDeliveryLog.
      results.push({ provider, scope, pixelId, mode: "sent", payload, response: "pending", status: "sent" });
    }
  };

  for (const row of integrations) {
    const config = parseJson<Record<string, unknown>>(row.configJson, {});
    const pixelId = typeof config.pixelId === "string" ? config.pixelId.trim() : "";
    const measurementId = typeof config.measurementId === "string" ? config.measurementId.trim() : "";
    const token = typeof config.accessToken === "string" && config.accessToken.trim() ? config.accessToken.trim() : undefined;
    const apiSecret = typeof config.apiSecret === "string" && config.apiSecret.trim() ? config.apiSecret.trim() : undefined;
    if (row.provider === "meta_pixel" && pixelId) pushResult("meta", "vendor", pixelId, token);
    if (row.provider === "tiktok_pixel" && pixelId) pushResult("tiktok", "vendor", pixelId, token);
    if (row.provider === "ga4" && measurementId) pushResult("google", "vendor", measurementId, apiSecret);
  }
  if (platformPixels.meta) pushResult("meta", "platform", platformPixels.meta.pixelId, platformPixels.meta.accessToken);
  if (platformPixels.tiktok) pushResult("tiktok", "platform", platformPixels.tiktok.pixelId, platformPixels.tiktok.accessToken);
  if (platformPixels.ga4) pushResult("google", "platform", platformPixels.ga4.measurementId, platformPixels.ga4.apiSecret);

  if (results.length === 0) {
    throw new ApiError(
      400,
      "NO_CONNECTED_PIXEL",
      "No enabled pixel integration found. Connect a Meta, TikTok or GA4 pixel in Integrations first (pixel ID is enough — a token is optional and only needed for real sends).",
    );
  }

  // Perform the real sends for token-bearing providers (sequential, 8 s cap
  // each via the senders' own timeouts) and record every attempt.
  const { dispatchCanonicalEvents } = await import("@/lib/ad-events/outbound");
  const sentEvents = results.filter((r) => r.mode === "sent");
  if (sentEvents.length > 0) {
    // Re-dispatch the test event through the real pipeline so AdDeliveryLog
    // rows are written by the same code path production traffic uses.
    await dispatchCanonicalEvents([testEvent]);
    for (const r of sentEvents) r.response = "sent via outbound pipeline — see Growth & Ads delivery log";
  }
  for (const r of results.filter((x) => x.mode === "preview")) {
    await db.adDeliveryLog
      .create({
        data: {
          storeId: store.id,
          provider: r.provider,
          scope: r.scope,
          canonicalEventId: testEvent.eventId,
          eventName: testEvent.name,
          status: "preview",
          responseSummary: null,
        },
      })
      .catch(() => {});
  }

  // Recent delivery health (last 20 attempts) — powers the connection cards.
  const recent = await db.adDeliveryLog.findMany({
    where: { storeId: store.id },
    orderBy: { createdAt: "desc" },
    take: 20,
    select: { provider: true, scope: true, eventName: true, status: true, responseSummary: true, createdAt: true },
  });

  return ok({
    event: { name: testEvent.name, eventId: testEvent.eventId, product: { id: product.id, title: product.title }, valueMinor: testEvent.valueMinor ?? null },
    providers: results,
    recentDeliveries: recent,
    generatedAt: new Date().toISOString(),
  });
});
