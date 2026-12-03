// ============================================================================
// AD-RETARGETING — server-side outbound adapter (workplan T-P2-OUT-1, with the
// TikTok and GA4 adapters of T-P3-OUT-1 / T-P4-OUT-1 sharing this pipeline).
//
// Architecture (docs/ad-retargeting/05 + 07):
//   • Browser pixels fire ONLY base code + PageView — every CONTENT event is
//     delivered exactly once HERE, keyed by a stable event_id:
//       vendor deliveries  → event_id = canonical eventId (AnalyticsEvent dedupKey)
//       platform deliveries → event_id = "nfp:" + eventId (own namespace, T-P5-PIX-1)
//     so platform-side browser/server dedup is guaranteed by construction and
//     idempotent webhook redeliveries converge (Meta/TikTok dedup on event_id).
//   • Dual pixel (doc 02): each event fans out to the VENDOR's connected
//     providers AND the NOMOFEE platform pixels.
//   • Honest contract (workplan §9): a provider with a pixel id but NO access
//     token logs `skipped_no_token` — nothing is sent, nothing is faked.
//   • NEVER throws and NEVER blocks the caller — same advisory contract as
//     the analytics queue (ad delivery must not break the request it rides on).
//
// Emission points wired today (see 07-rebuild-progress §1):
//   queue flush live-wire → product_viewed / added_to_cart / checkout_started
//   payment post-commit  → order_completed (both group + legacy webhook paths)
//   market search route  → search (platform scope)
//   added_to_wishlist    → translator-ready; NO emission point yet (no
//                          wishlist feature exists — deferred honestly).
// ============================================================================

import crypto from "node:crypto";
import { db } from "@/lib/db";
import { parseJson } from "@/lib/json";
import {
  ga4ClientId,
  translateCanonicalEvent,
  type AdPlatform,
  type CanonicalEvent,
  type IdentityHashes,
} from "./canonical";
import { loadPlatformPixels } from "./config";

// ——— PII hashing (server-only; canonical.ts stays pure) ————————————————————

function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

function normalizePhone(phone: string): string {
  return phone.replace(/[^\d]/g, "");
}

/** Hashed identity fields for translation — raw PII never reaches a payload. */
export function buildIdentityHashes(event: CanonicalEvent): IdentityHashes {
  const hashes: IdentityHashes = {};
  if (event.email && event.email.includes("@")) hashes.em = sha256Hex(normalizeEmail(event.email));
  if (event.phone) {
    const digits = normalizePhone(event.phone);
    if (digits.length >= 7) hashes.ph = sha256Hex(digits);
  }
  if (event.externalId) hashes.externalId = sha256Hex(event.externalId);
  return hashes;
}

/** Translated payload with hashed identity — used by the test-event preview. */
export function previewTranslatedPayload(event: CanonicalEvent, platform: AdPlatform) {
  return translateCanonicalEvent(event, platform, buildIdentityHashes(event));
}

// ——— Provider credentials ——————————————————————————————————————————————————

type VendorProvider = { platform: AdPlatform; pixelId: string; token?: string };

/** Enabled vendor integrations for a store, normalized to platform credentials. */
async function loadVendorProviders(storeId: string): Promise<VendorProvider[]> {
  const rows = await db.storeIntegration.findMany({
    where: { storeId, isEnabled: true, provider: { in: ["meta_pixel", "tiktok_pixel", "ga4"] } },
  });
  const out: VendorProvider[] = [];
  for (const row of rows) {
    const config = parseJson<Record<string, unknown>>(row.configJson, {});
    const pixelId = typeof config.pixelId === "string" ? config.pixelId.trim() : "";
    const measurementId = typeof config.measurementId === "string" ? config.measurementId.trim() : "";
    const token = typeof config.accessToken === "string" && config.accessToken.trim() ? config.accessToken.trim() : undefined;
    const apiSecret = typeof config.apiSecret === "string" && config.apiSecret.trim() ? config.apiSecret.trim() : undefined;
    if (row.provider === "meta_pixel" && /^\d{6,}$/.test(pixelId)) {
      out.push({ platform: "meta", pixelId, token });
    } else if (row.provider === "tiktok_pixel" && /^[A-Z0-9]{10,}$/i.test(pixelId)) {
      out.push({ platform: "tiktok", pixelId, token });
    } else if (row.provider === "ga4" && /^G-[A-Z0-9]{6,}$/i.test(measurementId)) {
      out.push({ platform: "google", pixelId: measurementId, token: apiSecret });
    }
  }
  return out;
}

// ——— Platform senders ——————————————————————————————————————————————————————

const SEND_TIMEOUT_MS = 8_000;
const SUMMARY_MAX = 400;

type DeliveryOutcome = { status: "sent" | "failed" | "skipped_no_token"; responseSummary?: string };

async function sendToMeta(pixelId: string, token: string, event: CanonicalEvent): Promise<DeliveryOutcome> {
  try {
    const payload = translateCanonicalEvent(event, "meta", buildIdentityHashes(event));
    const res = await fetch(`https://graph.facebook.com/v18.0/${pixelId}/events?access_token=${encodeURIComponent(token)}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ data: [payload] }),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    const text = await res.text();
    return res.ok
      ? { status: "sent", responseSummary: text.slice(0, SUMMARY_MAX) || "2xx" }
      : { status: "failed", responseSummary: `HTTP ${res.status}: ${text.slice(0, 300)}` };
  } catch (e) {
    return { status: "failed", responseSummary: `network: ${e instanceof Error ? e.message : String(e)}`.slice(0, SUMMARY_MAX) };
  }
}

async function sendToTiktok(token: string, event: CanonicalEvent): Promise<DeliveryOutcome> {
  try {
    const payload = translateCanonicalEvent(event, "tiktok", buildIdentityHashes(event));
    const res = await fetch("https://business-api.tiktok.com/open_api/v1.3/event/track/", {
      method: "POST",
      headers: { "content-type": "application/json", "Access-Token": token },
      body: JSON.stringify({ event_source: "web", data: [payload] }),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    const text = await res.text();
    return res.ok
      ? { status: "sent", responseSummary: text.slice(0, SUMMARY_MAX) || "2xx" }
      : { status: "failed", responseSummary: `HTTP ${res.status}: ${text.slice(0, 300)}` };
  } catch (e) {
    return { status: "failed", responseSummary: `network: ${e instanceof Error ? e.message : String(e)}`.slice(0, SUMMARY_MAX) };
  }
}

async function sendToGa4(measurementId: string, apiSecret: string, event: CanonicalEvent): Promise<DeliveryOutcome> {
  try {
    const payload = translateCanonicalEvent(event, "google", {});
    const res = await fetch(
      `https://www.google-analytics.com/mp/collect?measurement_id=${encodeURIComponent(measurementId)}&api_secret=${encodeURIComponent(apiSecret)}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ client_id: ga4ClientId(event), events: [payload] }),
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      },
    );
    // MP answers 2xx with an EMPTY body on success.
    return res.ok ? { status: "sent", responseSummary: `HTTP ${res.status}` } : { status: "failed", responseSummary: `HTTP ${res.status}` };
  } catch (e) {
    return { status: "failed", responseSummary: `network: ${e instanceof Error ? e.message : String(e)}`.slice(0, SUMMARY_MAX) };
  }
}

// ——— Delivery (with AdDeliveryLog bookkeeping) ————————————————————————————

async function deliver(provider: VendorProvider, event: CanonicalEvent, scope: "vendor" | "platform"): Promise<void> {
  let outcome: DeliveryOutcome;
  if (!provider.token) {
    outcome = { status: "skipped_no_token" };
  } else {
    outcome =
      provider.platform === "meta"
        ? await sendToMeta(provider.pixelId, provider.token, event)
        : provider.platform === "tiktok"
          ? await sendToTiktok(provider.token, event)
          : await sendToGa4(provider.pixelId, provider.token, event);
  }
  try {
    await db.adDeliveryLog.create({
      data: {
        storeId: event.storeId,
        provider: provider.platform,
        scope,
        canonicalEventId: event.eventId,
        eventName: event.name,
        status: outcome.status,
        responseSummary: outcome.responseSummary ?? null,
      },
    });
  } catch {
    // Logging must never break delivery bookkeeping callers.
  }
}

// ——— Batched dispatch ——————————————————————————————————————————————————————

/**
 * Dispatch canonical events to every connected provider:
 *   vendor scope   — the store's own integrations (event_id = canonical eventId)
 *   platform scope — the NOMOFEE platform pixels (event_id = "nfp:" + eventId)
 * Provider configs are loaded ONCE per store (batch-friendly for the queue
 * live-wire); never throws; safe to call fire-and-forget.
 */
export async function dispatchCanonicalEvents(events: CanonicalEvent[]): Promise<void> {
  if (events.length === 0) return;
  try {
    const storeIds = [...new Set(events.map((e) => e.storeId))];
    const providerEntries = await Promise.all(
      storeIds.map(async (storeId) => {
        const providers = await loadVendorProviders(storeId);
        return [storeId, providers] as [string, VendorProvider[]];
      }),
    );
    const providerMap = new Map<string, VendorProvider[]>(providerEntries);
    const platformPixels = await loadPlatformPixels();

    const platformProviders: VendorProvider[] = [];
    if (platformPixels.meta) platformProviders.push({ platform: "meta", pixelId: platformPixels.meta.pixelId, token: platformPixels.meta.accessToken });
    if (platformPixels.tiktok) platformProviders.push({ platform: "tiktok", pixelId: platformPixels.tiktok.pixelId, token: platformPixels.tiktok.accessToken });
    if (platformPixels.ga4) platformProviders.push({ platform: "google", pixelId: platformPixels.ga4.measurementId, token: platformPixels.ga4.apiSecret });

    const jobs: Promise<void>[] = [];
    for (const event of events) {
      const vendors = providerMap.get(event.storeId) ?? [];
      for (const provider of vendors) {
        jobs.push(deliver(provider, { ...event, scope: "vendor" }, "vendor"));
      }
      if (platformProviders.length > 0) {
        // Platform pixel deliveries use their OWN event_id namespace (T-P5-PIX-1)
        // — Meta/TikTok treat them as distinct events from the vendor's copy.
        const platformEvent: CanonicalEvent = { ...event, eventId: `nfp:${event.eventId}`, scope: "platform" };
        for (const provider of platformProviders) {
          jobs.push(deliver(provider, platformEvent, "platform"));
        }
      }
    }
    await Promise.all(jobs);
  } catch (e) {
    console.warn("[ad-outbound] dispatch failed (advisory, never-throws):", e instanceof Error ? e.message : e);
  }
}

/** Dispatch ONE canonical event (single-event convenience wrapper). */
export function dispatchCanonicalEvent(event: CanonicalEvent): Promise<void> {
  return dispatchCanonicalEvents([event]);
}

// ——— Live-wire: AnalyticsEvent rows → canonical events (queue flush hook) ——

/**
 * Rows as they come off the analytics queue (structural subset of
 * AnalyticsEventInput — no import from queue.ts, avoiding a module cycle).
 */
export type LiveWireRow = {
  dedupKey: string;
  eventType: string;
  storeId: string;
  productId?: string | null;
  variantId?: string | null;
  shopperId?: string | null;
  visitorId?: string | null;
  qty?: number | null;
};

/** Storehouse → ad-platform event mapping (the 3 funnel events we emit server-side). */
const LIVE_WIRE_EVENT_MAP: Partial<Record<string, CanonicalEvent["name"]>> = {
  product_view: "product_viewed",
  add_to_cart: "added_to_cart",
  begin_checkout: "checkout_started",
};

/** Bounds ad-API load per flush tick; excess rows are skipped (counted, logged). */
const LIVE_WIRE_CAP = 25;

/**
 * Called (fire-and-forget) by the analytics queue flush with the rows it just
 * persisted. Duplicate flushes are harmless: the canonical eventId is the row's
 * dedupKey and Meta/TikTok dedup on (pixel, event_id) — re-sends converge
 * platform-side by construction.
 */
export async function dispatchCanonicalFromRows(rows: LiveWireRow[]): Promise<void> {
  try {
    const mapped = rows
      .filter((r) => LIVE_WIRE_EVENT_MAP[r.eventType] && r.dedupKey)
      .slice(0, LIVE_WIRE_CAP);
    if (mapped.length === 0) return;
    const skipped = rows.filter((r) => LIVE_WIRE_EVENT_MAP[r.eventType]).length - mapped.length;
    if (skipped > 0) {
      console.warn(`[ad-outbound] live-wire cap: ${skipped} eligible rows skipped this tick`);
    }

    const storeIds = [...new Set(mapped.map((r) => r.storeId))];
    const productIds = [...new Set(mapped.map((r) => r.productId).filter((x): x is string => !!x))];
    const shopperIds = [...new Set(mapped.map((r) => r.shopperId).filter((x): x is string => !!x))];

    const [stores, products, shoppers] = await Promise.all([
      db.store.findMany({ where: { id: { in: storeIds } }, select: { id: true, slug: true } }),
      db.product.findMany({
        where: { id: { in: productIds } },
        select: {
          id: true,
          title: true,
          slug: true,
          priceMinor: true,
          variants: { where: { isActive: true }, select: { id: true, priceMinor: true }, orderBy: { priceMinor: "asc" } },
        },
      }),
      shopperIds.length > 0
        ? db.shopperUser.findMany({ where: { id: { in: shopperIds } }, select: { id: true, email: true, phone: true } })
        : Promise.resolve([] as { id: string; email: string; phone: string }[]),
    ]);

    const storeMap = new Map<string, string>(stores.map((s) => [s.id, s.slug] as [string, string]));
    const productMap = new Map<string, (typeof products)[number]>(products.map((p) => [p.id, p] as [string, (typeof products)[number]]));
    const shopperMap = new Map<string, (typeof shoppers)[number]>(shoppers.map((s) => [s.id, s] as [string, (typeof shoppers)[number]]));

    const events: CanonicalEvent[] = mapped.map((row) => {
      const product = row.productId ? productMap.get(row.productId) : undefined;
      const variant = product
        ? (row.variantId ? product.variants.find((v) => v.id === row.variantId) : undefined) ?? product.variants[0]
        : undefined;
      const shopper = row.shopperId ? shopperMap.get(row.shopperId) : undefined;
      const valueMinor = variant?.priceMinor && variant.priceMinor > 0 ? variant.priceMinor : product?.priceMinor;
      return {
        eventId: row.dedupKey,
        name: LIVE_WIRE_EVENT_MAP[row.eventType]!,
        occurredAt: new Date().toISOString(),
        storeId: row.storeId,
        storeSlug: storeMap.get(row.storeId),
        productId: row.productId ?? undefined,
        variantId: row.variantId ?? undefined,
        productName: product?.title,
        productSlug: product?.slug,
        valueMinor: valueMinor && valueMinor > 0 ? valueMinor : undefined,
        qty: row.qty ?? undefined,
        currency: "MYR" as const,
        email: shopper?.email,
        phone: shopper?.phone ?? undefined,
        externalId: row.visitorId ?? undefined,
        source: "server" as const,
        scope: "vendor" as const,
      };
    });

    await dispatchCanonicalEvents(events);
  } catch (e) {
    console.warn("[ad-outbound] live-wire failed (advisory):", e instanceof Error ? e.message : e);
  }
}
