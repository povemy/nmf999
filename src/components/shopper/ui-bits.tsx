"use client";
// ============================================================================
// Shopper surface — shared UI bits, types + cart plumbing (Task 2-e).
// All money values are integer minor units; always format via formatMinor.
// Task 10/11 rebuild: shipment-event timeline (StatusTimeline) + ViewProofButton
// (POD photo dialog) shared by the buyer order detail / purchases surfaces.
// ============================================================================
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { formatMinor } from "@/lib/money";
import { deviceHeaders, syncCartToken } from "@/lib/session-client";
import { apiUrl } from "@/lib/config/runtime-config";
import { signalSessionExpired } from "@/lib/session-events";
import type { ApiPageMeta } from "@/lib/types/api-contract";
import { useApp } from "@/lib/app-store";
import { fontStack, nameSizePx, priceSizePx, fontLinkHref, type CardStyleTokens } from "@/lib/fonts";
// PHASE 2C — the platform's responsive image component (AVIF/WebP variants
// for managed URLs; everything else renders unchanged).
import { MediaImage } from "@/components/media/media-image";
import {
  AlertTriangle,
  Bike,
  Camera,
  ClipboardCheck,
  Eye,
  Heart,
  Home,
  Loader2,
  MapPin,
  PackageCheck,
  PackageOpen,
  Minus,
  Plus,
  RotateCcw,
  ShoppingBag,
  ShoppingCart,
  Star,
  StarHalf,
  Truck,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { toast } from "sonner";
import { cn } from "@/lib/utils";

// ---------------------------------------------------------------------------
// Shopper state-machine view + nav context (shared by all shopper views)
// ---------------------------------------------------------------------------

export type ShopperView =
  | { name: "market" }
  | { name: "category"; categorySlug: string; label?: string }
  | { name: "search"; q: string; sort?: "relevance" | "newest" | "price_asc" | "price_desc" | "popular"; deals?: boolean }
  | { name: "storefront"; slug: string }
  | { name: "pdp"; slug: string; pSlug: string }
  | { name: "checkout" }
  | { name: "pay"; ref: string }
  | { name: "order-status"; orderNumber: string }
  | { name: "orders" }
  | { name: "lookup" }
  | { name: "messages"; threadId?: string }
  | { name: "store-page"; slug: string; pageSlug: string }
  | { name: "generate" }
  | { name: "me"; tab?: string }
  | { name: "affiliate"; tab?: string }
  | { name: "aff-showcase"; slug: string; linkCode?: string }
  | { name: "aff-collection"; slug: string; linkCode?: string };

export type ShopperCtx = {
  nav: (v: ShopperView) => void;
  /** Pop the internal history stack (back navigation on every page). */
  back: () => void;
  /** Open the global cart drawer; pass the store slug to load that seller's
   *  customized cart experience (Shopify-style auto-open after add-to-cart). */
  openCart: (storeSlug?: string) => void;
};

export function openProduct(ctx: ShopperCtx, p: { storeSlug: string; slug: string }) {
  // SLOW-002 (browser-audit fix) — start the PDP payload fetch at CLICK time
  // so the network overlaps the view transition instead of starting after it;
  // the mounted PdpView consumes the same in-flight promise and paints from
  // warm data (first-visit ~1.55 s → ~0.3 s). Dynamic import keeps this module
  // free of a static circular dependency (the PDP module imports this one)
  // and is a no-op once the chunk is resident.
  void import("./pdp")
    .then((m) => m.prefetchPdp(p.storeSlug, p.slug))
    .catch(() => {});
  ctx.nav({ name: "pdp", slug: p.storeSlug, pSlug: p.slug });
}

// ---------------------------------------------------------------------------
// Types (match /api/market/**, /api/sf/**, /api/cart, /api/orders/lookup)
// ---------------------------------------------------------------------------

export type ProductCardT = {
  id: string;
  slug: string;
  title: string;
  priceMinor: number;
  compareAtPriceMinor: number | null;
  /** Cheapest ACTIVE variant id (desktop homepage work order) — powers the
   *  quick add-to-cart affordance. Optional/absent on legacy payloads: the
   *  client simply hides quick-add then. The cart API re-validates the
   *  variant, stock and MOQ on every add — this is never a purchase promise. */
  variantId?: string | null;
  /** Advisory sold-out flag (Q1) — optional so legacy payloads degrade to the
   *  normal card (never badge an unknown as sold out). false = EVERY active
   *  variant is at zero stock; the PDP/cart remain the transactional truth. */
  inStock?: boolean;
  imageUrl: string;
  storeName: string;
  storeSlug: string;
  ratingAvg: number;
  ratingCount: number;
  /** Raw impressions (buyer work order — replaces the "sold" figure on
   *  cards). Optional for legacy payloads; 0 renders as "0 views". */
  viewCount?: number;
  salesCount: number;
  categoryName: string | null;
};

/** Compact impression count — 999 → "999", 1,200 → "1.2K", 100,000 → "100K",
 *  1,500,000 → "1.5M" (buyer work order example: 100K eye-icon). */
export function formatViewCount(n: number | null | undefined): string {
  const v = Math.max(0, Math.floor(n ?? 0));
  if (v < 1000) return String(v);
  if (v < 1_000_000) {
    const k = v / 1000;
    return `${k >= 100 ? Math.round(k) : Math.round(k * 10) / 10}K`;
  }
  const m = v / 1_000_000;
  return `${m >= 100 ? Math.round(m) : Math.round(m * 10) / 10}M`;
}

export type StoreCardT = {
  id: string;
  name: string;
  slug: string;
  tagline: string | null;
  logoUrl: string | null;
  bannerUrl: string | null;
  productCount: number;
};

export type CategoryT = {
  id: string;
  name: string;
  slug: string;
  imageUrl?: string | null;
  children: { id: string; name: string; slug: string }[];
};

export type CartItemT = {
  id: string;
  variantId: string;
  productId: string;
  title: string;
  productSlug: string;
  variantLabel: string;
  unitPriceMinor: number;
  compareAtPriceMinor: number | null;
  qty: number;
  stock: number;
  /** Seller-set minimum order quantity for this item (client-side clamp). */
  moq: number;
  lineTotalMinor: number;
  imageUrl: string;
  storeId: string;
  storeSlug: string;
  storeName: string;
  /** Buyer's checkout selection — unchecked lines stay in the cart. */
  selected: boolean;
};

export type CartStoreT = {
  storeId: string;
  storeSlug: string;
  storeName: string;
  itemCount: number;
  subtotalMinor: number;
};

export type CartT = {
  id: string | null;
  storeId: string | null;
  storeSlug: string | null;
  storeName: string | null;
  /** PHASE 2.2 guest checkout restoration — the guest cart's token, echoed by
   *  the server ONLY for guest-owned carts (null for account carts). Mirrored
   *  into the X-Cart-Token header identity via syncCartToken so the client
   *  always addresses the cart the server just returned. */
  token?: string | null;
  stores?: CartStoreT[];
  items: CartItemT[];
};

export type LookupResultT = {
  orderNumber: string;
  status: string;
  totalMinor: number;
  storeName: string;
  storeId?: string;
  storeSlug?: string;
  createdAt: string;
  items: { title: string; qty: number; variantLabel?: string | null; unitPriceMinor?: number; lineTotalMinor?: number; imageUrl?: string | null }[];
  history: { toStatus: string; createdAt: string }[];
};

// ---------------------------------------------------------------------------
// Buyer order detail (GET /api/me/orders/[orderNumber]) + shipment timeline
// types (Task 10/11). All optional except the lookup core — the guest lookup
// payload (/api/orders/lookup) satisfies OrderDetailT too, so one render path
// can serve both and upgrade itself when the account detail arrives.
// ---------------------------------------------------------------------------

export type ShipmentEventT = {
  id?: string;
  status: string;
  description: string | null;
  location: string | null;
  occurredAt: string;
  proofImageUrl?: string | null;
};

export type ShipmentT = {
  status: string;
  providerId?: string;
  courierName: string | null;
  awbNumber: string | null;
  labelUrl?: string | null;
  etaFrom?: string | null;
  etaTo?: string | null;
  bookedAt?: string | null;
  deliveredAt?: string | null;
  events: ShipmentEventT[];
};

export type OrderDetailT = LookupResultT & {
  currency?: string;
  subtotalMinor?: number;
  discountMinor?: number;
  shippingMinor?: number;
  taxMinor?: number;
  customerName?: string | null;
  customerEmail?: string | null;
  customerPhone?: string | null;
  customerNote?: string | null;
  shippingAddress?: { line1?: string; city?: string; state?: string; postcode?: string } | null;
  paymentProvider?: string | null;
  paidAt?: string | null;
  shippedAt?: string | null;
  deliveredAt?: string | null;
  receivedAt?: string | null;
  completedAt?: string | null;
  trackingNumber?: string | null;
  shipment?: ShipmentT | null;
  shipmentStatus?: string | null;
  shippingCourierName?: string | null;
  dispute?: { id: string; reason: string; status: string; resolution?: string | null; createdAt: string } | null;
  /** After-sales requests (refund/return/exchange) — present on the account
   *  detail payload (2026-12-11); optional so guest lookup rows still fit. */
  requests?: {
    id: string;
    type: string;
    effectiveType: "refund" | "return" | "exchange";
    status: string;
    reason: string | null;
    createdAt: string;
    respondedAt: string | null;
    resolvedAt: string | null;
    responseDueAt: string | null;
    resolutionNote: string | null;
  }[];
  /** Refund records (amount/status/processedAt) — present on the account
   *  detail payload (2026-12-12 finance audit Gap 4); optional so guest
   *  lookup rows still fit. */
  refunds?: {
    id: string;
    amountMinor: number;
    status: string;
    reason: string | null;
    requestedBy: string;
    processedAt: string | null;
    createdAt: string;
  }[];
};

// ---------------------------------------------------------------------------
// fetch helper — unwraps the {data} | {error} envelope
// ---------------------------------------------------------------------------

export class ApiFail extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(apiUrl(url), {
    cache: "no-store",
    ...init,
    // Device identity headers (cart + shopper token) — keeps guest state working
    // where cookies are unavailable (cross-site iframe preview panels).
    headers: { ...deviceHeaders(), ...(init?.headers ?? {}) },
  });
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    /* non-json */
  }
  const b = body as { data?: T; error?: { code?: string; message?: string } } | null;
  if (!res.ok || !b || b.error) {
    // 401 → the shopper session is gone (signed out elsewhere / expired /
    // revoked). Signal app-root to re-check identity; guests stay guests.
    if (res.status === 401) signalSessionExpired();
    throw new ApiFail(res.status, b?.error?.code ?? "ERROR", b?.error?.message ?? `Request failed (${res.status})`);
  }
  return (b.data ?? ({} as T)) as T;
}

/** Like fetchJson but also returns the paged meta envelope. */
export async function fetchEnvelope<T>(
  url: string,
  init?: RequestInit
): Promise<{ data: T; meta?: ApiPageMeta }> {
  const res = await fetch(apiUrl(url), {
    cache: "no-store",
    ...init,
    headers: { ...deviceHeaders(), ...(init?.headers ?? {}) },
  });
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    /* non-json */
  }
  const b = body as { data?: T; meta?: ApiPageMeta; error?: { code?: string; message?: string } } | null;
  if (!res.ok || !b || b.error) {
    if (res.status === 401) signalSessionExpired();
    throw new ApiFail(res.status, b?.error?.code ?? "ERROR", b?.error?.message ?? `Request failed (${res.status})`);
  }
  return { data: (b.data ?? ({} as T)) as T, meta: b.meta };
}

export function postJson<T>(url: string, payload: unknown, headers?: Record<string, string>): Promise<T> {
  return fetchJson<T>(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(headers ?? {}) },
    body: JSON.stringify(payload),
  });
}

export function patchJson<T>(url: string, payload: unknown): Promise<T> {
  return fetchJson<T>(url, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

export function deleteJson<T>(url: string): Promise<T> {
  return fetchJson<T>(url, { method: "DELETE" });
}

// ---------------------------------------------------------------------------
// Cart plumbing — "sm-cart-updated" window event keeps every badge in sync.
// ---------------------------------------------------------------------------

export const CART_EVENT = "sm-cart-updated";

export function notifyCartUpdated() {
  if (typeof window !== "undefined") window.dispatchEvent(new Event(CART_EVENT));
}

// ---------------------------------------------------------------------------
// Order-bucket plumbing — "nomofee:orders-changed" keeps every Me-hub badge
// (To Pay / To Ship / To Receive / To Rate) in sync the instant an order
// changes bucket anywhere on the device (cancel, payment, receive) — exact
// same pattern as the cart event above. The Me-hub cache serves counts from
// a 45s-freshness store, so without this nudge the badges stay stale until a
// full page reload (owner report 2026-12-12: cancelled orders kept the To
// Ship badge alive).
// ---------------------------------------------------------------------------

export const ORDERS_EVENT = "nomofee:orders-changed";

export function notifyOrdersChanged() {
  if (typeof window !== "undefined") window.dispatchEvent(new Event(ORDERS_EVENT));
}

// ---------------------------------------------------------------------------
// Local order tracking — this device's order refs (email + orderNumber only,
// hydrated through the ownership-safe /api/orders/lookup endpoint).
// ---------------------------------------------------------------------------

export type OrderRefT = { orderNumber: string; email: string; at: number };
export const ORDER_REFS_KEY = "sm_order_refs";

export function trackOrderRef(orderNumber: string, email: string) {
  if (typeof window === "undefined") return;
  // Self-healing restore (same bug class as the shopper-shell view fix): the
  // old code parsed + filtered + wrote INSIDE one try/catch, so a corrupt or
  // wrong-shape stored value made EVERY step throw — the fresh order ref was
  // silently dropped AND the bad key stayed, so "my orders (this device)"
  // stopped tracking new orders PERMANENTLY. Treat corrupt/non-list values
  // as an empty history and still write the fresh ref — the heal replaces
  // the corrupt value with a clean list on the very first tracked order.
  let prior: OrderRefT[] = [];
  try {
    const raw: unknown = JSON.parse(window.localStorage.getItem(ORDER_REFS_KEY) ?? "[]");
    if (Array.isArray(raw)) {
      prior = raw.filter(
        (r): r is OrderRefT =>
          !!r && typeof r === "object" && typeof (r as Record<string, unknown>).orderNumber === "string" && typeof (r as Record<string, unknown>).email === "string"
      );
    }
  } catch {
    prior = []; // unparseable — healed by the write below
  }
  const clean = prior.filter((r) => r.orderNumber !== orderNumber);
  clean.unshift({ orderNumber, email: email.toLowerCase(), at: Date.now() });
  try {
    window.localStorage.setItem(ORDER_REFS_KEY, JSON.stringify(clean.slice(0, 25)));
  } catch {
    /* storage unavailable — list stays in memory for this session */
  }
}

export function readOrderRefs(): OrderRefT[] {
  if (typeof window === "undefined") return [];
  try {
    const raw: unknown = JSON.parse(window.localStorage.getItem(ORDER_REFS_KEY) ?? "[]");
    if (Array.isArray(raw)) return raw.filter((r) => r && r.orderNumber && r.email);
    // Wrong-shape value — clear it so the next tracked order starts clean.
    window.localStorage.removeItem(ORDER_REFS_KEY);
    return [];
  } catch {
    try {
      window.localStorage.removeItem(ORDER_REFS_KEY); // unparseable — same treatment
    } catch {
      /* ignore */
    }
    return [];
  }
}

/** Fetch the caller's cart and live-refresh on sm-cart-updated events + on any
 *  sign-in / sign-out change. PHASE 2.2 guest checkout restoration: carts are
 *  account-scoped for signed-in shoppers and TOKEN-keyed ("sm_cart" cookie /
 *  X-Cart-Token header) for guests — one hook serves both.
 *
 *  Task 28: cart state lives in a MODULE-LEVEL shared store, so every useCart()
 *  instance (drawer, header badge, checkout) renders from the same snapshot —
 *  one fetch per event instead of one per instance — and checkout-selection
 *  toggles can mutate it optimistically (mutateCartItems): the UI updates in
 *  the same frame the user clicks while the PATCH rides in the background.
 *  Zero network in the render path — same philosophy as the client-side
 *  Messages list filter. */
const EMPTY_CART: CartT = { id: null, storeId: null, storeSlug: null, storeName: null, items: [] };

type CartState = { cart: CartT; loading: boolean };
let cartState: CartState = { cart: EMPTY_CART, loading: true };
const CART_SERVER_STATE: CartState = { cart: EMPTY_CART, loading: true };
const cartSubs = new Set<() => void>();

function emitCart() {
  for (const fn of cartSubs) fn();
}

function subscribeCart(fn: () => void) {
  cartSubs.add(fn);
  return () => {
    cartSubs.delete(fn);
  };
}

/** Optimistically mutate the shared cart state — no network, no refetch.
 *  Consumers must keep the failure path honest: revert via mutateCartItems
 *  (guarded so it only undoes its own change) and surface a toast. */
export function mutateCartItems(mutate: (items: CartItemT[]) => CartItemT[]) {
  const cur = cartState.cart;
  if (!cur) return;
  cartState = { ...cartState, cart: { ...cur, items: mutate(cur.items) } };
  emitCart();
}

/** Adopt a server cart payload directly into the shared store (no refetch).
 *  Add-to-cart responses already carry the fresh cart — feeding it here keeps
 *  every consumer (badge, drawer, checkout) in sync in the same frame without
 *  the event-driven /api/cart refetch storm. PHASE 2.2 guest checkout
 *  restoration: a GUEST cart payload also mirrors its token into the device
 *  identity (syncCartToken), keeping the X-Cart-Token header pointed at the
 *  cart the server just returned (self-healing token rotation). */
export function applyServerCart(cart: CartT | null | undefined) {
  if (!cart) return;
  syncCartToken(cart.token);
  cartState = { cart, loading: false };
  emitCart();
}

/** Read-only snapshot of the shared cart (for non-render code paths, e.g. the
 *  drawer's stock probe building the variant-id list). */
export function cartSnapshot(): CartT {
  return cartState.cart;
}

// SLOW-001 (browser-audit fix) — cart REQUEST dedup. The module store made cart
// STATE shared (one snapshot), but every useCart() instance still fired its OWN
// GET /api/cart on mount (market header + bottom nav + cart drawer all mount in
// the same commit → cart ×3 on every load; the auth flip re-ran all three →
// ×6 for buyers; every sm-cart-updated event re-fired one per instance). The
// fetch is now module-shared too: an in-flight promise coalesces same-tick
// mounts, and a freshness window (5 s) lets later mounts skip the network when
// the snapshot is already fresh. `force` bypasses the window (auth flips,
// explicit refreshes, server-side cart changes signalled via CART_EVENT).
const CART_FRESH_MS = 5_000;
let cartInflight: Promise<void> | null = null;
let cartFreshAt = 0;

function isCartFresh(): boolean {
  return cartFreshAt > 0 && Date.now() - cartFreshAt < CART_FRESH_MS;
}

/** Shared cart refresh — see the block comment above. */
function refreshCartShared(force: boolean): Promise<void> {
  if (cartInflight) return cartInflight; // same-tick mounts/events share ONE request
  if (!force && isCartFresh()) return Promise.resolve(); // fresh snapshot — skip
  cartInflight = (async () => {
    try {
      const data = await fetchJson<{ cart: CartT }>("/api/cart");
      // PHASE 2.2: mirror an echoed GUEST cart token (account carts send null)
      // so the next request addresses the same cart the server just returned.
      syncCartToken(data.cart?.token);
      cartState = { cart: data.cart ?? EMPTY_CART, loading: false };
      cartFreshAt = Date.now();
    } catch {
      cartState = { cart: EMPTY_CART, loading: false };
      cartFreshAt = 0; // failed — let the next mount retry
    }
    emitCart();
  })().finally(() => {
    cartInflight = null; // settled — a later mount may start a new fetch
  });
  return cartInflight;
}

export function useCart() {
  const me = useApp((s) => s.me);
  const authed = Boolean(me.loaded && me.shopper);
  const { cart, loading } = useSyncExternalStore(
    subscribeCart,
    () => cartState,
    () => CART_SERVER_STATE
  );

  const refresh = useCallback(() => refreshCartShared(true), []);
  // Tracks the previous authed value ACROSS effect runs so only a genuine
  // false→true flip (sign-in: the server merges the guest cart into the
  // account) forces a refresh; a remount while already authed keeps the
  // freshness window.
  const prevAuthed = useRef<boolean | null>(null);

  useEffect(() => {
    // Show the loader only when there is nothing to paint yet — data-bearing
    // re-syncs (mounts, sign-in flips, sm-cart-updated events) stay silent so
    // no surface ever flashes a skeleton over live data.
    if (cartState.cart.items.length === 0 && !isCartFresh()) {
      cartState = { ...cartState, loading: true };
      emitCart();
    }
    const authFlip = prevAuthed.current !== authed;
    prevAuthed.current = authed;
    void refreshCartShared(authFlip); // mount → freshness window; flip → force
    // A CART_EVENT means the server cart changed (checkout, merge, restore) —
    // force a real fetch, but the shared in-flight promise still coalesces the
    // N simultaneous listener calls into ONE request.
    const onEvt = () => void refreshCartShared(true);
    window.addEventListener(CART_EVENT, onEvt);
    return () => window.removeEventListener(CART_EVENT, onEvt);
  }, [authed]);

  const count = cart.items.reduce((s, i) => s + i.qty, 0);
  const subtotal = cart.items.reduce((s, i) => s + i.lineTotalMinor, 0);
  // Selection-aware figures — only checked lines proceed to checkout.
  const selectedItems = cart.items.filter((i) => i.selected);
  const selectedCount = selectedItems.reduce((s, i) => s + i.qty, 0);
  const selectedSubtotal = selectedItems.reduce((s, i) => s + i.lineTotalMinor, 0);
  return { cart, count, subtotal, selectedCount, selectedSubtotal, loading, refresh };
}

// ---------------------------------------------------------------------------
// Seller card typography — fonts for product name/price on a seller's OWN
// storefront (Feature: product card customization). Defaults keep the
// platform look; the store payload carries cardStyle only when configured.
// ---------------------------------------------------------------------------

export type { CardStyleTokens };

/** Idempotently inject a Google Fonts stylesheet for the given font ids. */
export function ensureFontsLoaded(ids: (string | null | undefined)[]) {
  if (typeof document === "undefined") return;
  const href = fontLinkHref(ids);
  if (!href) return;
  if (!document.querySelector(`link[data-sm-fonts="${href}"]`)) {
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = href;
    link.dataset.smFonts = href;
    document.head.appendChild(link);
  }
}

// ---------------------------------------------------------------------------
// Stars
// ---------------------------------------------------------------------------

export function Stars({
  rating,
  count,
  className,
  numeric = true,
}: {
  rating: number;
  count?: number;
  className?: string;
  /** PDP makeover: call sites that show their OWN styled rating number
   *  (identity block, reviews header) pass false to avoid a duplicate. */
  numeric?: boolean;
}) {
  const full = Math.floor(rating);
  const half = rating - full >= 0.25 && rating - full < 0.75;
  const rounded = rating - full >= 0.75 ? full + 1 : full;
  return (
    <span className={cn("inline-flex items-center gap-0.5", className)} aria-label={`Rated ${rating.toFixed(1)} out of 5`}>
      {[0, 1, 2, 3, 4].map((i) =>
        i < full || (i === full && rounded > full && !half) ? (
          <Star key={i} className="h-3.5 w-3.5 fill-amber-400 text-amber-400" />
        ) : i === full && half ? (
          <span key={i} className="relative inline-flex">
            <Star className="h-3.5 w-3.5 text-muted-foreground/40" />
            <StarHalf className="h-3.5 w-3.5 absolute inset-0 fill-amber-400 text-amber-400" />
          </span>
        ) : (
          <Star key={i} className="h-3.5 w-3.5 text-muted-foreground/40" />
        )
      )}
      {numeric ? (
        <span className="text-xs text-muted-foreground ml-1 tabular-nums">
          {rating > 0 ? rating.toFixed(1) : "New"}
          {typeof count === "number" && count > 0 ? ` (${count})` : ""}
        </span>
      ) : null}
    </span>
  );
}

// ---------------------------------------------------------------------------
// ProductCard
// ---------------------------------------------------------------------------

/** Desktop homepage work order — quick actions (wishlist heart + add-to-cart)
 *  rendered ABOVE the full-card open hit-area (overlay pattern: the card body
 *  is plain markup, an invisible button covers it for open-on-click, and the
 *  action buttons sit at a higher z-index — no nested <button>, valid HTML).
 *  Visible at md+ ONLY: mobile product cards stay exactly as they were before
 *  this work order (mobile homepage is a separate work order).
 *
 *  Everything reuses EXISTING platform flows — no second cart, no second
 *  wishlist: add → POST /api/cart/items (guest token carts included; server
 *  re-validates variant/stock/MOQ and is the sole authority), heart →
 *  POST /api/me/activity LIKE (idempotent upsert; guests get the sign-in
 *  dialog with intent resume). */
function QuickCardActions({ p, mobileActions }: { p: ProductCardT; mobileActions?: "full" | "wishlist" }) {
  const me = useApp((s) => s.me);
  const openShopperAuth = useApp((s) => s.openShopperAuth);
  const [busy, setBusy] = useState(false);
  const [liked, setLiked] = useState(false);

  async function like() {
    if (!me.loaded || !me.shopper) {
      openShopperAuth(() => void like());
      return;
    }
    setLiked(true); // optimistic — the server LIKE upsert is idempotent
    try {
      await postJson("/api/me/activity", { productId: p.id, activityType: "LIKE" });
      toast.success("Saved to My Likes", { description: p.title });
    } catch {
      setLiked(false);
      toast.error("Could not save to wishlist");
    }
  }

  async function addToCart() {
    if (!p.variantId || busy) return;
    // Sold-out guard (Q1): the payload already says every active variant is at
    // zero — don't fire a POST the cart API would refuse. The card badge
    // already told the buyer why.
    if (p.inStock === false) {
      toast.info("This one is sold out", { description: "Check the product page — restocks show there first." });
      return;
    }
    setBusy(true);
    try {
      const res = await postJson<{ cart: CartT; notice: string | null }>("/api/cart/items", {
        variantId: p.variantId,
        qty: 1,
      });
      // Same-frame badge/drawer update via the shared cart store — no refetch.
      applyServerCart(res.cart);
      if (res.notice) toast.warning("Cart updated", { description: res.notice });
      else toast.success("Added to cart", { description: p.title });
    } catch (e) {
      // Same honest contract as the PDP: an invalid shopper session gets the
      // sign-in-first flow; genuine availability errors surface verbatim
      // (the cart API is the authority — it re-validates stock + MOQ).
      if (e instanceof ApiFail && (e.status === 401 || e.code === "SHOPPER_LOGIN_REQUIRED")) {
        openShopperAuth(() => void addToCart());
        return;
      }
      toast.error(e instanceof Error ? e.message : "Could not add to cart");
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      {/* wishlist heart — top-right of the image, above the open hit-area */}
      <button
        type="button"
        onClick={() => void like()}
        aria-label={liked ? `${p.title} — in your wishlist` : `Save ${p.title} to wishlist`}
        aria-pressed={liked}
        className={cn(
          "absolute right-1.5 top-1.5 z-20 h-8 w-8 max-md:h-9 max-md:w-9 items-center justify-center rounded-full border bg-background/90 shadow-sm backdrop-blur transition-all hover:scale-105",
          mobileActions ? "inline-flex" : "hidden md:inline-flex",
          liked ? "border-rose-200 text-rose-500" : "border-border text-muted-foreground hover:text-rose-500"
        )}
      >
        <Heart className={cn("h-4 w-4", liked && "fill-rose-500")} aria-hidden="true" />
      </button>

      {/* add-to-cart — full-width row under the card body (md+ by default;
          mobile when the rail opts in with "full" — reference flash-deal
          cards). Hidden when the payload carries no purchasable variant id —
          never a blind add the server would refuse. Q1: hidden when sold out
          too (the card badge explains; wishlist heart stays). */}
      {p.variantId && p.inStock !== false ? (
        <div
          className={cn(
            "relative z-20 px-2.5 pb-2.5 pt-1",
            mobileActions === "full" ? "block" : "hidden md:block"
          )}
        >
          <button
            type="button"
            onClick={() => void addToCart()}
            disabled={busy}
            aria-label={`Add ${p.title} to cart`}
            className="inline-flex h-7 max-md:h-8 min-h-[28px] w-full items-center justify-center gap-1.5 rounded-lg bg-brand-gradient text-xs font-semibold text-white shadow-sm transition-all hover:brightness-110 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-600/50 disabled:opacity-60"
          >
            {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : <ShoppingCart className="h-3.5 w-3.5" aria-hidden="true" />}
            {busy ? "Adding…" : "Add to cart"}
          </button>
        </div>
      ) : null}
    </>
  );
}

/** Eye-icon impressions tag (buyer work order) — the card's traffic signal,
 *  replacing the old “N sold” figure. Compact: 999 / 1.2K / 100K / 1.5M. */
function ViewCountTag({ count }: { count: number | null | undefined }) {
  return (
    <span
      className="inline-flex shrink-0 items-center gap-0.5 text-[10px] font-medium text-muted-foreground tabular-nums"
      aria-label={`${count ?? 0} views`}
      title={`${(count ?? 0).toLocaleString("en-MY")} views`}
    >
      <Eye className="h-3 w-3" aria-hidden="true" />
      {formatViewCount(count)}
    </span>
  );
}

/** Units-sold tag (seller store settings work order) — the seller's alternative
 *  card badge when they choose “Show number of units sold” over views. Same
 *  compact formatting as the views tag. */
function SoldCountTag({ count }: { count: number | null | undefined }) {
  return (
    <span
      className="inline-flex shrink-0 items-center gap-0.5 text-[10px] font-medium text-muted-foreground tabular-nums"
      aria-label={`${count ?? 0} sold`}
      title={`${(count ?? 0).toLocaleString("en-MY")} sold`}
    >
      <ShoppingBag className="h-3 w-3" aria-hidden="true" />
      {formatViewCount(count)}
    </span>
  );
}

/** The card badge the caller configured — views (default) or units sold. */
function CardMetricTag({ p, metric }: { p: ProductCardT; metric: "views" | "sold" }) {
  return metric === "sold" ? <SoldCountTag count={p.salesCount} /> : <ViewCountTag count={p.viewCount} />;
}

export function ProductCard({
  p,
  onOpen,
  // Task 28: vendor name no longer renders on product cards by default —
  // cards are cleaner and the seller is always one tap away (store link in
  // the cart groups, storefront header). Pass true to opt back in.
  showStore = false,
  hidePrice = false,
  cardStyle,
  quickActions = false,
  mobileActions,
  homeMode = false,
  showStars = true,
  metric = "views",
}: {
  p: ProductCardT;
  onOpen: (p: ProductCardT) => void;
  showStore?: boolean;
  hidePrice?: boolean;
  /** Seller-customized typography — only passed on the seller's own storefront. */
  cardStyle?: CardStyleTokens | null;
  /** Desktop homepage work order: render wishlist + add-to-cart quick actions
   *  (visible md+ by default). Off by default so every existing consumer
   *  (search grid, storefront, PDP related…) is unchanged. */
  quickActions?: boolean;
  /** Mobile homepage work order 2: surface the quick actions on MOBILE too.
   *  "full" = wishlist + add-to-cart (flash deals rail — reference layout);
   *  "wishlist" = heart only (trending rail). Requires quickActions. */
  mobileActions?: "full" | "wishlist";
  /** Follow-up adjustment pass: HOMEPAGE presentation — hides the star-rating
   *  row and reduces the price type by 20% (14→11px, compare-at 11→10px).
   *  Search results, storefronts and PDP keep the full card (default off). */
  homeMode?: boolean;
  /** Seller store settings work order — per-STORE toggle: rating stars on/off
   *  on that store's product cards (storefront grids pass the store config;
   *  every other surface keeps the platform default of showing stars). */
  showStars?: boolean;
  /** Seller store settings work order — which badge the card shows: "views"
   *  (Eye icon, impressions — platform default) or "sold" (units sold). */
  metric?: "views" | "sold";
}) {
  const discount =
    p.compareAtPriceMinor && p.compareAtPriceMinor > p.priceMinor
      ? Math.round(100 - (p.priceMinor / p.compareAtPriceMinor) * 100)
      : null;
  const nameCss: React.CSSProperties = cardStyle
    ? { fontFamily: fontStack(cardStyle.nameFont), fontSize: `${nameSizePx(cardStyle.nameSize)}px`, textAlign: cardStyle.nameAlign as React.CSSProperties["textAlign"] }
    : {};
  const priceCss: React.CSSProperties = cardStyle
    ? { fontFamily: fontStack(cardStyle.priceFont), fontSize: `${priceSizePx(cardStyle.priceSize)}px`, textAlign: cardStyle.priceAlign as React.CSSProperties["textAlign"] }
    : {};
  // Seller store settings work order — per-store card badge (views or sold)
  // and optional star suppression; stars hidden → badge right-aligned.
  const metricTag = <CardMetricTag p={p} metric={metric} />;
  const ratingRow = !homeMode && showStars;
  // Q1 sold-out presentation: grayscale + dimmed image, a "Sold out" badge
  // REPLACING the discount badge (irrelevant when unbuyable), and the label
  // gains a screen-reader hint. Undefined flag = legacy payload = normal card.
  const soldOut = p.inStock === false;
  const badge = soldOut ? (
    <span className="absolute top-1.5 left-1.5 rounded-full bg-slate-900/80 text-white text-[10px] font-bold px-1.5 py-0.5 backdrop-blur-sm">Sold out</span>
  ) : discount ? (
    <span className="absolute top-1.5 left-1.5 rounded-full bg-rose-600 text-white text-[10px] font-bold px-1.5 py-0.5">-{discount}%</span>
  ) : null;
  const openLabel = `${p.title} from ${p.storeName}, ${formatMinor(p.priceMinor)}${soldOut ? " — sold out" : ""}`;

  // ---- quick mode (homepage flash deals / trending rails, md+) --------------
  if (quickActions) {
    return (
      <div className="group relative text-left rounded-[8px] border bg-card shadow-soft overflow-hidden hover:shadow-md hover:border-teal-600/40 hover:-translate-y-0.5 transition-all">
        <div className="relative aspect-square overflow-hidden bg-muted">
          {/* PHASE 2C: MediaImage (managed URLs gain AVIF/WebP variant
              srcsets; placeholder/external URLs render exactly as before —
              still never next/image, which would double-optimize). */}
          <MediaImage
            src={p.imageUrl}
            alt={p.title}
            sizes="(min-width: 1024px) 220px, (min-width: 640px) 33vw, 50vw"
            className={cn("h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.04]", soldOut && "opacity-60 grayscale")}
          />
          {badge}
        </div>
        <div className="p-2.5 max-md:p-2 space-y-0.5">
          <h3 className="font-normal leading-snug line-clamp-2 min-h-[2rem] text-xs">{p.title}</h3>
          <div className="flex items-baseline gap-1.5 flex-wrap">
            <span className={cn("font-bold text-teal-700", homeMode ? "text-[11px]" : "text-sm")}>{formatMinor(p.priceMinor)}</span>
            {p.compareAtPriceMinor && p.compareAtPriceMinor > p.priceMinor ? (
              <span className={cn("text-muted-foreground line-through", homeMode ? "text-[10px]" : "text-[11px]")}>{formatMinor(p.compareAtPriceMinor)}</span>
            ) : null}
          </div>
          {showStore ? <p className="text-[11px] text-muted-foreground truncate">{p.storeName}</p> : null}
          {/* Buyer work order: the Eye-icon VIEW count replaces the "sold"
              figure — impressions (raw PDP loads), a magnet for sellers to
              drive traffic, not a sales claim. Seller store settings work
              order: the store may swap the badge to units sold / hide stars. */}
          {ratingRow ? (
            <div className="flex items-center justify-between gap-1 pt-0.5">
              <Stars rating={p.ratingAvg} />
              {metricTag}
            </div>
          ) : (
            <div className="pt-0.5 text-right">{metricTag}</div>
          )}
        </div>
        {/* full-card open hit-area (sits BELOW the quick-action buttons).
            Sold-out cards STILL open the PDP: the buyer can see details,
            reviews and the restock-adjacent related rail — that is the
            conversion path, not a dead end. */}
        <button
          type="button"
          onClick={() => onOpen(p)}
          className="absolute inset-0 z-10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-teal-600/50 rounded-[8px]"
          aria-label={openLabel}
        />
        <QuickCardActions p={p} mobileActions={mobileActions} />
      </div>
    );
  }

  return (
    <button
      type="button"
      onClick={() => onOpen(p)}
      className="group text-left rounded-[8px] border bg-card shadow-soft overflow-hidden hover:shadow-md hover:border-teal-600/40 hover:-translate-y-0.5 transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-600/50"
      aria-label={openLabel}
    >
      <div className="relative aspect-square overflow-hidden bg-muted">
        {/* PHASE 2C: MediaImage — managed URLs gain AVIF/WebP variant srcsets;
            placeholder/external URLs render exactly as before. */}
        <MediaImage
          src={p.imageUrl}
          alt={p.title}
          sizes="(min-width: 1024px) 220px, (min-width: 640px) 33vw, 50vw"
          className={cn("h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.04]", soldOut && "opacity-60 grayscale")}
        />
        {badge}
      </div>
      <div className="p-2.5 max-md:p-2 space-y-0.5">
        <h3 className={cn("font-normal leading-snug line-clamp-2 min-h-[2rem]", !cardStyle && "text-xs")} style={nameCss}>{p.title}</h3>
        {!hidePrice ? (
          <div className="flex items-baseline gap-1.5 flex-wrap" style={cardStyle?.priceAlign === "center" ? { justifyContent: "center" } : cardStyle?.priceAlign === "right" ? { justifyContent: "flex-end" } : undefined}>
            <span className={cn("font-bold text-teal-700", !cardStyle && (homeMode ? "text-[11px]" : "text-sm"))} style={priceCss}>{formatMinor(p.priceMinor)}</span>
            {p.compareAtPriceMinor && p.compareAtPriceMinor > p.priceMinor ? (
              <span className={cn("text-muted-foreground line-through", !cardStyle && (homeMode ? "text-[10px]" : "text-[11px]"))}>{formatMinor(p.compareAtPriceMinor)}</span>
            ) : null}
          </div>
        ) : null}
        {showStore ? <p className="text-[11px] text-muted-foreground truncate">{p.storeName}</p> : null}
        {ratingRow ? (
          <div className="flex items-center justify-between gap-1 pt-0.5">
            <Stars rating={p.ratingAvg} />
            {metricTag}
          </div>
        ) : (
          <div className="pt-0.5 text-right">{metricTag}</div>
        )}
      </div>
    </button>
  );
}

export function ProductGridSkeleton({ n = 12 }: { n?: number }) {
  return (
    <div className="grid grid-cols-2 gap-2.5 sm:gap-3 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6">
      {Array.from({ length: n }).map((_, i) => (
        <div key={i} className="space-y-2">
          <Skeleton className="aspect-square rounded-xl" />
          <Skeleton className="h-3.5 w-4/5" />
          <Skeleton className="h-3.5 w-2/5" />
        </div>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------
// QtyStepper
// ---------------------------------------------------------------------------

export function QtyStepper({
  value,
  onChange,
  min = 1,
  max = 99,
  small = false,
  xs = false,
}: {
  value: number;
  onChange: (v: number) => void;
  min?: number;
  max?: number;
  small?: boolean;
  /** Cart-drawer minimalist size (Task 29): 24px buttons, 11px digits. */
  xs?: boolean;
}) {
  const btn = xs ? "h-6 w-6" : small ? "h-8 w-8" : "h-10 w-10";
  const icon = xs ? "h-3 w-3" : "h-3.5 w-3.5";
  const field = xs ? "w-6" : small ? "w-8" : "w-10";
  return (
    <div className={cn("inline-flex items-center border", xs ? "rounded-md" : "rounded-lg")} role="group" aria-label="Quantity">
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className={cn(btn, "rounded-r-none")}
        disabled={value <= min}
        onClick={() => onChange(Math.max(min, value - 1))}
        aria-label="Decrease quantity"
      >
        <Minus className={icon} />
      </Button>
      <span
        className={cn(
          "flex items-center justify-center font-semibold tabular-nums",
          xs ? "w-6 text-[11px]" : "text-sm",
          field
        )}
        aria-live="polite"
      >
        {value}
      </span>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className={cn(btn, "rounded-l-none")}
        disabled={value >= max}
        onClick={() => onChange(Math.min(max, value + 1))}
        aria-label="Increase quantity"
      >
        <Plus className={icon} />
      </Button>
    </div>
  );
}

// ---------------------------------------------------------------------------
// EmptyState
// ---------------------------------------------------------------------------

export function EmptyState({
  icon: Icon = PackageOpen,
  title,
  hint,
  action,
}: {
  icon?: typeof PackageOpen;
  title: string;
  hint?: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="flex flex-col items-center justify-center gap-3 py-16 px-6 text-center">
      <div className="rounded-full bg-muted p-6">
        <Icon className="h-10 w-10 text-muted-foreground" />
      </div>
      <h3 className="text-base font-semibold">{title}</h3>
      {hint ? <p className="text-sm text-muted-foreground max-w-sm">{hint}</p> : null}
      {action}
    </div>
  );
}

// ---------------------------------------------------------------------------
// ViewProofButton — shared POD affordance: opens a dialog with the courier's
// proof-of-delivery photo (proofImageUrl from the DELIVERED shipment event).
// ---------------------------------------------------------------------------

export function ViewProofButton({
  url,
  label = "View proof",
  compact = false,
}: {
  url: string;
  label?: string;
  /** compact → smaller chip used inside timeline rows */
  compact?: boolean;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={() => setOpen(true)}
        className={cn(
          "gap-1.5 border-teal-700/40 text-teal-800 hover:bg-teal-50",
          compact ? "h-7 min-h-[28px] px-2 text-[11px]" : "min-h-[36px] px-3 text-xs"
        )}
        aria-haspopup="dialog"
      >
        <Camera className="h-3.5 w-3.5" aria-hidden />
        {label}
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>Proof of delivery</DialogTitle>
            <DialogDescription>Captured by the courier when your parcel was delivered.</DialogDescription>
          </DialogHeader>
          {/* POD photos are data-URLs / same-origin placeholder images — plain <img>, never next/image */}
          <img
            src={url}
            alt="Proof of delivery photo captured by the courier"
            className="max-h-[60vh] w-full rounded-lg border bg-muted object-contain"
          />
        </DialogContent>
      </Dialog>
    </>
  );
}

// ---------------------------------------------------------------------------
// Shipment tracking timeline (Shopee-style, Task 10/11) — vertical event log
// from shipment.events: icon + status + description + location + time, newest
// first; the DELIVERED row carries the View-proof affordance when a POD photo
// exists. The older order-flow progress stepper lives below as
// OrderFlowTimeline (both are exported).
// ---------------------------------------------------------------------------

const SHIPMENT_EVENT_ICON: Record<string, typeof Truck> = {
  BOOKED: ClipboardCheck,
  PICKED_UP: PackageCheck,
  IN_TRANSIT: Truck,
  OUT_FOR_DELIVERY: Bike,
  DELIVERED: Home,
  EXCEPTION: AlertTriangle,
  RETURNED: RotateCcw,
};

const SHIPMENT_EVENT_LABEL: Record<string, string> = {
  BOOKED: "Label created",
  PICKED_UP: "Picked up by courier",
  IN_TRANSIT: "In transit",
  OUT_FOR_DELIVERY: "Out for delivery",
  DELIVERED: "Delivered",
  EXCEPTION: "Delivery exception",
  RETURNED: "Returned to sender",
};

export function shipmentEventLabel(s: string): string {
  return SHIPMENT_EVENT_LABEL[s] ?? s.replace(/_/g, " ").toLowerCase();
}

export function StatusTimeline({ events, className }: { events: ShipmentEventT[]; className?: string }) {
  if (!events || events.length === 0) return null;
  const ordered = [...events].reverse(); // newest first, Shopee-style
  return (
    <ol className={cn("space-y-0", className)} aria-label="Shipment tracking timeline">
      {ordered.map((e, i) => {
        const Icon = SHIPMENT_EVENT_ICON[e.status] ?? PackageCheck;
        const isLatest = i === 0;
        const hasProof = e.status === "DELIVERED" && !!e.proofImageUrl;
        return (
          <li key={e.id ?? `${e.status}-${e.occurredAt}-${i}`} className="relative flex gap-3 pb-6 last:pb-0">
            {i < ordered.length - 1 ? (
              <span className="absolute bottom-0 left-[15px] top-9 w-px bg-border" aria-hidden />
            ) : null}
            <span
              className={cn(
                "relative z-10 flex h-8 w-8 shrink-0 items-center justify-center rounded-full border-2",
                isLatest ? "border-teal-600 bg-teal-600 text-white shadow-sm" : "border-teal-600/25 bg-teal-50 text-teal-700"
              )}
            >
              <Icon className="h-4 w-4" aria-hidden />
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <p className={cn("text-sm leading-6", isLatest ? "font-bold text-foreground" : "font-semibold text-muted-foreground")}>
                  {shipmentEventLabel(e.status)}
                </p>
                {hasProof && e.proofImageUrl ? <ViewProofButton url={e.proofImageUrl} compact /> : null}
              </div>
              {e.description ? <p className="text-xs leading-snug text-muted-foreground">{e.description}</p> : null}
              <p className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-muted-foreground">
                {e.location ? (
                  <span className="inline-flex items-center gap-1">
                    <MapPin className="h-3 w-3" aria-hidden />
                    {e.location}
                  </span>
                ) : null}
                <span>{fmtDateTime(e.occurredAt)}</span>
              </p>
            </div>
          </li>
        );
      })}
    </ol>
  );
}

// ---------------------------------------------------------------------------
// Order status timeline (order-flow progress stepper, shared by order-status
// + lookup views) — named OrderFlowTimeline to free `StatusTimeline` for the
// shipment-event log above.
// ---------------------------------------------------------------------------

const FLOW = ["payment_pending", "paid", "processing", "shipped", "delivered", "received", "completed"];

const STATUS_LABEL: Record<string, string> = {
  payment_pending: "Awaiting payment",
  paid: "Payment confirmed",
  processing: "Being prepared",
  shipped: "Shipped",
  delivered: "Delivered",
  received: "Received",
  completed: "Completed",
  cancelled: "Cancelled",
  refunded: "Refunded",
  partially_refunded: "Partially refunded",
};

export function statusLabel(s: string): string {
  return STATUS_LABEL[s] ?? s.replace(/_/g, " ");
}

export function StatusBadge({ status }: { status: string }) {
  const tone =
    status === "received" || status === "delivered" || status === "completed"
      ? "bg-emerald-100 text-emerald-800 border-emerald-200"
      : status === "cancelled" || status === "refunded"
        ? "bg-rose-100 text-rose-800 border-rose-200"
        : status === "payment_pending" || status === "failed"
          ? "bg-amber-100 text-amber-800 border-amber-200"
          : "bg-teal-100 text-teal-800 border-teal-200";
  return (
    <span className={cn("inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-semibold", tone)}>
      {statusLabel(status)}
    </span>
  );
}

export function OrderFlowTimeline({ history, current }: { history: { toStatus: string; createdAt: string }[]; current: string }) {
  const special = ["cancelled", "refunded", "partially_refunded"].includes(current);
  const reachedAt = new Map<string, string>();
  for (const h of history) reachedAt.set(h.toStatus, h.createdAt);
  const flow = special ? [] : FLOW;
  // "received"/"completed" are real flow steps now — no index remapping needed.
  const currentIdx = flow.indexOf(current);

  return (
    <ol className="space-y-0" aria-label="Order status timeline">
      {flow.map((step, i) => {
        const done = currentIdx >= i && currentIdx !== -1;
        const ts = reachedAt.get(step);
        const isLast = i === flow.length - 1;
        return (
          <li key={step} className="relative flex gap-3 pb-5 last:pb-0">
            {!isLast ? <span className={cn("absolute left-[9px] top-5 bottom-0 w-px", done ? "bg-teal-600" : "bg-border")} /> : null}
            <span
              className={cn(
                "relative z-10 mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full border-2",
                done ? "border-teal-600 bg-teal-600" : "border-muted-foreground/30 bg-background"
              )}
            >
              {done ? (
                <svg viewBox="0 0 10 8" className="h-2.5 w-2.5 fill-none stroke-white" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                  <path d="M1 4l2.5 2.5L9 1" />
                </svg>
              ) : null}
            </span>
            <div className="min-w-0">
              <p className={cn("text-sm font-medium leading-5", done ? "text-foreground" : "text-muted-foreground")}>
                {statusLabel(step)}
              </p>
              {ts ? (
                <p className="text-xs text-muted-foreground">{new Date(ts).toLocaleString("en-MY", { dateStyle: "medium", timeStyle: "short" })}</p>
              ) : null}
            </div>
          </li>
        );
      })}
      {special ? (
        <li className="flex items-center gap-2">
          <StatusBadge status={current} />
          <span className="text-xs text-muted-foreground">This order was closed with status above.</span>
        </li>
      ) : null}
    </ol>
  );
}

// ---------------------------------------------------------------------------
// misc
// ---------------------------------------------------------------------------

export function dateShort(iso: string | Date | null | undefined): string {
  if (!iso) return "";
  return new Date(iso).toLocaleDateString("en-MY", { day: "numeric", month: "short", year: "numeric" });
}

/** "12 Oct 2026, 2:56 pm" — used by chat timestamps. */
export function fmtDateTime(iso: string | Date | null | undefined): string {
  if (!iso) return "";
  return new Intl.DateTimeFormat("en-MY", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Kuala_Lumpur" }).format(new Date(iso));
}

export function discountPercent(price: number, compareAt: number | null | undefined): number | null {
  if (compareAt && compareAt > price) return Math.round(100 - (price / compareAt) * 100);
  return null;
}
