// ============================================================================
// AD-RETARGETING — Canonical event standard + per-platform translation tables.
// Single source of truth for the 6 canonical events (decision D2) and their
// deterministic mapping to Meta Conversions API, TikTok Events API and GA4
// Measurement Protocol (originally doc 01 §3; re-specified by workplan task
// T-P0-TRK-1 after the loss of docs 01–04 — see docs/ad-retargeting/06).
//
// UNIT-PURE by design: no Prisma, no node:crypto, no fetch, no timers — safe
// to import from browser bundles (Growth & Ads translation table + payload
// previews) and from the server outbound adapter alike. PII hashing happens
// ONLY in the server adapter (src/lib/ad-events/outbound.ts); translate()
// places pre-hashed identity fields supplied by the caller.
// ============================================================================

// ——— The 6 canonical events (D2) ————————————————————————————————————————

export const CANONICAL_EVENT_NAMES = [
  "product_viewed",
  "added_to_cart",
  "checkout_started",
  "order_completed",
  "search",
  "added_to_wishlist",
] as const;

export type CanonicalEventName = (typeof CANONICAL_EVENT_NAMES)[number];

/** Zod-free runtime guard (unit-pure contract). */
export function isCanonicalEventName(value: string): value is CanonicalEventName {
  return (CANONICAL_EVENT_NAMES as readonly string[]).includes(value);
}

/**
 * The canonical event — the ONE internal shape every emission point produces
 * and every platform adapter consumes.
 *
 * `eventId` is the stable dedup anchor: server-emitted events use the
 * AnalyticsEvent dedupKey (e.g. `pv:…`, `ac:…`); platform-pixel deliveries
 * use their own `nfp:` namespace (see outbound.ts). Content events are
 * delivered exactly ONCE by the server pipeline — browser pixels fire only
 * base code + PageView — so platform-side browser/server dedup is guaranteed
 * by construction.
 */
export type CanonicalEvent = {
  eventId: string;
  name: CanonicalEventName;
  /** ISO-8601 timestamp of the underlying shopper behaviour. */
  occurredAt: string;
  storeId: string;
  storeSlug?: string;
  /** Single-item context. productId is the SAME id catalog feeds carry (D5). */
  productId?: string;
  variantId?: string;
  productName?: string;
  productSlug?: string;
  /** Monetary value in MINOR units (MYR sen). Adapters render major strings. */
  valueMinor?: number;
  qty?: number;
  currency: "MYR";
  // Raw identity — the SERVER adapter hashes email/phone/externalId before
  // translation; nothing here ever reaches a browser bundle with PII attached.
  email?: string;
  phone?: string;
  clientIp?: string;
  userAgent?: string;
  /** Pseudonymous first-party visitor id (AnalyticsEvent.visitorId). */
  externalId?: string;
  /** Meta browser cookies (read server-side off the originating request when available). */
  fbp?: string;
  fbc?: string;
  /** TikTok click id. */
  ttclid?: string;
  /** search events only. */
  searchTerm?: string;
  /** order_completed events carry the marketplace order number. */
  orderNumber?: string;
  source: "server" | "browser";
  /** vendor = the store's own pixel; platform = the NOMOFEE pixel (doc 02 dual-pixel). */
  scope: "vendor" | "platform";
};

// ——— Per-platform translation tables (doc 01 §3) ——————————————————————————

export type AdPlatform = "meta" | "tiktok" | "google";

export const AD_PLATFORMS: AdPlatform[] = ["meta", "tiktok", "google"];

export const PLATFORM_LABELS: Record<AdPlatform, string> = {
  meta: "Meta (Pixel + Conversions API)",
  tiktok: "TikTok (Pixel + Events API)",
  google: "Google (GA4 Measurement Protocol)",
};

export const META_EVENT_MAP: Record<CanonicalEventName, string> = {
  product_viewed: "ViewContent",
  added_to_cart: "AddToCart",
  checkout_started: "InitiateCheckout",
  order_completed: "Purchase",
  search: "Search",
  added_to_wishlist: "AddToWishlist",
};

export const TIKTOK_EVENT_MAP: Record<CanonicalEventName, string> = {
  product_viewed: "ViewContent",
  added_to_cart: "AddToCart",
  checkout_started: "InitiateCheckout",
  order_completed: "CompletePayment",
  search: "Search",
  added_to_wishlist: "AddToWishlist",
};

export const GA4_EVENT_MAP: Record<CanonicalEventName, string> = {
  product_viewed: "view_item",
  added_to_cart: "add_to_cart",
  checkout_started: "begin_checkout",
  order_completed: "purchase",
  search: "search",
  added_to_wishlist: "add_to_wishlist",
};

/** Platform standard-event name for a canonical event (UI table + adapters). */
export function platformEventName(platform: AdPlatform, name: CanonicalEventName): string {
  switch (platform) {
    case "meta":
      return META_EVENT_MAP[name];
    case "tiktok":
      return TIKTOK_EVENT_MAP[name];
    case "google":
      return GA4_EVENT_MAP[name];
  }
}

// ——— Translated payload shapes ——————————————————————————————————————————

export type MetaCapiEventPayload = {
  event_name: string;
  /** Unix seconds. */
  event_time: number;
  event_id: string;
  action_source: "website";
  event_source_url?: string;
  user_data: {
    /** sha256 of the normalized email — pre-hashed by the server adapter. */
    em?: string[];
    /** sha256 of the normalized phone — pre-hashed by the server adapter. */
    ph?: string[];
    /** sha256 of the visitor id — pre-hashed by the server adapter. */
    external_id?: string[];
    client_ip_address?: string;
    client_user_agent?: string;
    fbp?: string;
    fbc?: string;
  };
  custom_data: {
    currency: "MYR";
    /** Major-unit decimal string, e.g. "50.00". */
    value?: string;
    content_type: "product";
    content_ids?: string[];
    contents?: { id: string; quantity?: number; item_price?: string }[];
    search_string?: string;
    order_id?: string;
  };
};

export type TiktokEventPayload = {
  event: string;
  /** Unix seconds. */
  event_time: number;
  event_id: string;
  event_source?: "web";
  user: {
    /** sha256 — pre-hashed by the server adapter. */
    email?: string;
    /** sha256 — pre-hashed by the server adapter. */
    phone?: string;
    /** sha256 — pre-hashed by the server adapter. */
    external_id?: string;
    ttclid?: string;
    ip?: string;
    user_agent?: string;
  };
  properties: {
    currency: "MYR";
    /** Major-unit decimal string. */
    value?: string;
    contents?: { content_id: string; content_type: "product"; quantity?: number; price?: string }[];
    query?: string;
    order_id?: string;
  };
  page?: { url?: string; referrer?: string };
};

export type Ga4MpEventPayload = {
  name: string;
  params: {
    currency: "MYR";
    /** Major-unit decimal number. */
    value?: number;
    search_term?: string;
    transaction_id?: string;
    items?: { item_id: string; item_name?: string; price?: number; quantity?: number }[];
  };
};

/** Pre-hashed identity fields supplied by the server-side caller. */
export type IdentityHashes = {
  /** sha256 hex of the normalized email (lowercase-trimmed). */
  em?: string;
  /** sha256 hex of the normalized phone (digits, lowercase-trimmed). */
  ph?: string;
  /** sha256 hex of the visitor/external id. */
  externalId?: string;
};

function majorString(minor: number | undefined): string | undefined {
  if (minor == null || !Number.isFinite(minor)) return undefined;
  return (minor / 100).toFixed(2);
}

function unixSeconds(iso: string): number {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? Math.floor(t / 1000) : Math.floor(Date.now() / 1000);
}

function eventSourceUrl(event: CanonicalEvent): string | undefined {
  if (!event.storeSlug) return undefined;
  if (event.name === "product_viewed" && event.productSlug) {
    return `/${event.storeSlug}/${event.productSlug}`;
  }
  return `/${event.storeSlug}`;
}

/**
 * Translate ONE canonical event into a platform payload (pure, synchronous).
 * `hashes` carries server-computed sha256 identity fields — the pure module
 * never touches raw PII hashing primitives.
 */
export function translateCanonicalEvent(
  event: CanonicalEvent,
  platform: AdPlatform,
  hashes: IdentityHashes = {},
): MetaCapiEventPayload | TiktokEventPayload | Ga4MpEventPayload {
  switch (platform) {
    case "meta":
      return translateMeta(event, hashes);
    case "tiktok":
      return translateTiktok(event, hashes);
    case "google":
      return translateGa4(event);
  }
}

function translateMeta(event: CanonicalEvent, hashes: IdentityHashes): MetaCapiEventPayload {
  const userData: MetaCapiEventPayload["user_data"] = {};
  if (hashes.em) userData.em = [hashes.em];
  if (hashes.ph) userData.ph = [hashes.ph];
  if (hashes.externalId) userData.external_id = [hashes.externalId];
  if (event.clientIp) userData.client_ip_address = event.clientIp;
  if (event.userAgent) userData.client_user_agent = event.userAgent;
  if (event.fbp) userData.fbp = event.fbp;
  if (event.fbc) userData.fbc = event.fbc;

  const customData: MetaCapiEventPayload["custom_data"] = { currency: "MYR", content_type: "product" };
  const value = majorString(event.valueMinor);
  if (value != null) customData.value = value;
  if (event.productId) {
    customData.content_ids = [event.productId];
    customData.contents = [
      {
        id: event.productId,
        quantity: event.qty ?? undefined,
        item_price: majorString(event.valueMinor),
      },
    ];
  }
  if (event.searchTerm) customData.search_string = event.searchTerm;
  if (event.orderNumber) customData.order_id = event.orderNumber;

  return {
    event_name: META_EVENT_MAP[event.name],
    event_time: unixSeconds(event.occurredAt),
    event_id: event.eventId,
    action_source: "website",
    event_source_url: eventSourceUrl(event),
    user_data: userData,
    custom_data: customData,
  };
}

function translateTiktok(event: CanonicalEvent, hashes: IdentityHashes): TiktokEventPayload {
  const user: TiktokEventPayload["user"] = {};
  if (hashes.em) user.email = hashes.em;
  if (hashes.ph) user.phone = hashes.ph;
  if (hashes.externalId) user.external_id = hashes.externalId;
  if (event.ttclid) user.ttclid = event.ttclid;
  if (event.clientIp) user.ip = event.clientIp;
  if (event.userAgent) user.user_agent = event.userAgent;

  const properties: TiktokEventPayload["properties"] = { currency: "MYR" };
  const value = majorString(event.valueMinor);
  if (value != null) properties.value = value;
  if (event.productId) {
    properties.contents = [
      {
        content_id: event.productId,
        content_type: "product",
        quantity: event.qty ?? undefined,
        price: majorString(event.valueMinor),
      },
    ];
  }
  if (event.searchTerm) properties.query = event.searchTerm;
  if (event.orderNumber) properties.order_id = event.orderNumber;

  return {
    event: TIKTOK_EVENT_MAP[event.name],
    event_time: unixSeconds(event.occurredAt),
    event_id: event.eventId,
    event_source: "web",
    user,
    properties,
    page: event.storeSlug ? { url: `/${event.storeSlug}` } : undefined,
  };
}

function translateGa4(event: CanonicalEvent): Ga4MpEventPayload {
  const params: Ga4MpEventPayload["params"] = { currency: "MYR" };
  if (event.valueMinor != null && Number.isFinite(event.valueMinor)) {
    params.value = Math.round(event.valueMinor) / 100;
  }
  if (event.searchTerm) params.search_term = event.searchTerm;
  if (event.orderNumber) params.transaction_id = event.orderNumber;
  if (event.productId) {
    params.items = [
      {
        item_id: event.productId,
        item_name: event.productName,
        price: event.valueMinor != null ? Math.round(event.valueMinor) / 100 : undefined,
        quantity: event.qty ?? undefined,
      },
    ];
  }
  return { name: GA4_EVENT_MAP[event.name], params };
}

/** The GA4 MP client_id for an event (visitor id when present, server fallback otherwise). */
export function ga4ClientId(event: CanonicalEvent): string {
  return event.externalId ?? "nomofee.server";
}
