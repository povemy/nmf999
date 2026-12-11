"use client";
// Task 2-d — Seller surface shared bits: fetch helpers, status chips, stat cards,
// money inputs, date formats. Mirrors admin conventions (consistent chips).
import * as React from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { format } from "date-fns";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { formatMinor, toMinor } from "@/lib/money";
import { authHeaders } from "@/lib/session-client";
import { apiUrl } from "@/lib/config/runtime-config";
import { signalSessionExpired } from "@/lib/session-events";
import type { ApiPageMeta } from "@/lib/types/api-contract";
import { Copy, Inbox } from "lucide-react";

// ---------------------------------------------------------------- shared types

export type SellerWallet = {
  id: string;
  sellerId: string;
  currency: string;
  pendingMinor: number;
  availableMinor: number;
  reservedMinor: number;
  lifetimeEarnedMinor: number;
  lifetimeCommissionMinor: number;
  createdAt: string;
  updatedAt: string;
};

export type StoreMe = {
  seller: {
    id: string;
    email: string;
    fullName: string;
    displayName: string;
    phone: string | null;
    status: string;
    kycStatus: string | null;
    riskTier: string | null;
    planCode: string | null;
    marketplaceOptIn: boolean;
    submittedAt: string | null;
    rejectReason: string | null;
    // PHASE 2.3 (C2.7) — honest email-verification state from
    // /api/store/me. Absent/null timestamp → emailVerified false (the
    // dashboard then offers the verification card).
    emailVerified: boolean;
    emailVerifiedAt: string | null;
  };
  store: {
    id: string;
    name: string;
    slug: string;
    tagline: string | null;
    logoUrl: string | null;
    bannerUrl: string | null;
    description: string | null;
    status: string;
    supportEmail: string | null;
    supportPhone: string | null;
    whatsapp: string | null;
    marketplaceOptIn: boolean;
    theme: string;
    // Seller store settings work order — storefront display + home
    // organization config (surfaced by /api/store/me for the Storefront tab).
    cardShowStars: boolean;
    cardMetric: "views" | "sold";
    homeShowFeatured: boolean;
    homeShowFresh: boolean;
    homeFeaturedFirst: boolean;
  };
  wallet: SellerWallet | null;
  onboarding: { step: string; checklist: { profile: boolean; storeIdentity: boolean; kyc: boolean; bank: boolean; products: boolean } };
  stats: { ordersCount: number; productCount: number; revenue30dMinor: number };
};

export type BankAccount = {
  id: string;
  holderName: string;
  bankName: string;
  accountNumberMasked: string;
  verified: boolean;
  createdAt: string;
};

export type SellerViewName =
  | "dashboard"
  | "insights" // Task 6 — Seller Store Insights (traffic / cart / sales / markets)
  | "imports"
  | "products"
  | "orders"
  | "seo"
  | "wallet"
  | "builder"
  | "coupons"
  | "vouchers"
  | "affiliate"
  | "growth" // Ad-retargeting — Growth & Ads (tiers, calculator, feeds, test event)
  | "integrations"
  | "messages"
  | "settings";

// ---------------------------------------------------------------- nav sub-tabs
// Consolidated nav (nav-reorg): four standalone views became tabbed sections
// inside their parent destination. The tab discriminator rides on SellerNav
// so deep links keep working exactly like the old flat views — SPA only,
// no new routes. Omitting the field renders the destination's default tab.

/** Wallet & Payouts tabs — "pending" = grace-period release schedule (R2-UI). */
export type WalletTab = "overview" | "pending";
/** Page Builder tabs — "cards" = product card style, "cart" = cart experience. */
export type BuilderTab = "pages" | "cards" | "cart";
/** Store Settings tabs — "domains" = custom domain management (SD-09),
 *  "storefront" = display + home organization (seller store settings WO). */
export type SettingsTab = "general" | "domains" | "storefront";
/** Affiliate programme tabs — opt-in/rate, product enrollment, report. */
export type AffiliateTab = "program" | "products" | "report";
/** Orders view tabs — the after-sales queue ("returns") and the order-status
 *  "refunds" filter both live inside the Orders view. Riding SellerNav lets
 *  the dashboard's pending-action buttons deep-link straight to the right
 *  tab (2026-12-11 fix: "Refund requests" used to land on the default
 *  to-fulfil list, hiding the very queue it pointed at). */
export type OrderTab = "to_fulfill" | "shipped" | "done" | "cancelled" | "returns" | "complaints" | "fraud" | "refunds" | "all";

export type SellerNav = {
  view: SellerViewName;
  pageId?: string;
  orderId?: string;
  productId?: string;
  activityId?: string;
  walletTab?: WalletTab;
  builderTab?: BuilderTab;
  settingsTab?: SettingsTab;
  affiliateTab?: AffiliateTab;
  orderTab?: OrderTab;
};

// ---------------------------------------------------------------- platform terms
// Structural mirror of src/lib/seller-terms.ts PlatformTerms (the server lib
// imports Prisma and must never enter the client bundle — same pattern as
// StoreMe mirroring /api/store/me). Served by GET /api/store/terms.

export type PlatformTerms = {
  commissionPercent: number;
  commissionSource: "seller_override" | "global_default";
  fixedFeeMinor: number;
  hasFixedFee: boolean;
  minCommissionMinor: number;
  hasMinCommission: boolean;
  holdDays: number;
  holdSource: "seller_override" | "global_default";
  payoutMinMinor: number;
  moderationFirstN: number;
  // PROGRESSIVE PLATFORM PRICING (2026-12-05): optional for backward
  // compatibility with cached responses predating the refactor.
  pricingMode?: "legacy" | "progressive";
  progressivePhrase?: string | null;
  /** INTEGER basis-point stages (1% = 100 bps) — never float percents. */
  progressiveStages?: { uptoMinor: number | null; bps: number }[] | null;
  progressiveMinFeeMinor?: number | null;
  /** Server-computed worked examples (RM20/200/350/600 → standard fee +
   *  effective permille rate) from the SHARED backend engine — the client
   *  never re-implements fee math. Optional for cached pre-refactor
   *  responses. */
  progressiveExamples?: { subtotalMinor: number; feeMinor: number; effectivePermille: number }[] | null;
};

/** "8" → "8%", "8.5" → "8.5%", "12.25" → "12.25%" (max 2 decimals, no trailing zeros). */
export function fmtCommissionPercent(p: number): string {
  const rounded = Math.round(p * 100) / 100;
  return `${rounded}%`;
}

/** AUDIT-2026-12-04 (flat-fee honesty): full effective platform fee phrase —
 * percent + fixed fee per order + minimum floor, only naming the parts that
 * are actually configured. Previously every surface printed ONLY the percent
 * ("Flat 8% platform commission"), which silently hid a configured fixed
 * fee / minimum (e.g. a "RM 1 flat" configuration would have read as
 * "Flat 0% platform commission, no hidden fees"). */
export function platformFeePhrase(t: PlatformTerms | null): string {
  if (!t) return "transparent platform commission";
  // Progressive launch model (2026-12-05): the server phrase is authoritative.
  if (t.pricingMode === "progressive" && t.progressivePhrase) {
    return t.progressivePhrase;
  }
  const parts: string[] = [];
  if (t.commissionPercent > 0 || (!t.hasFixedFee && !t.hasMinCommission)) {
    parts.push(fmtCommissionPercent(t.commissionPercent));
  }
  if (t.hasFixedFee) parts.push(`+ ${formatMinor(t.fixedFeeMinor)} fixed fee per order`);
  if (t.hasMinCommission) parts.push(`(min ${formatMinor(t.minCommissionMinor)} per order)`);
  return parts.join(" ");
}

/** 7 → "7 days", 1 → "1 day", 0 → "0 days". */
export function fmtHoldDays(days: number): string {
  return `${days} day${days === 1 ? "" : "s"}`;
}

/** Hold-window phrase matching the RUNTIME rule (paidAt + holdDays):
 *  "7 days after payment" — never "after delivery" (that setting is stored
 *  but not implemented; see seller-terms.ts honesty note). */
export function holdAfterPayment(t: PlatformTerms | null): string {
  return t ? `${fmtHoldDays(t.holdDays)} after payment` : "after the clearing hold";
}

// ---------------------------------------------------------------- fetch helpers

type Envelope<T> = { data?: T; error?: { code: string; message: string; details?: unknown } };

/** Session Bearer header — keeps auth working where cookies are unavailable. */
function withAuth(extra?: Record<string, string>): Record<string, string> {
  return { ...authHeaders(), ...(extra ?? {}) };
}

/** A 401 means the session is gone/invalid — surface it so app-root can
 *  re-check identity and the portal auth gates take over immediately
 *  (instead of leaving a zombie dashboard behind). Throttled in the emitter. */
function noteUnauthorized(status: number): void {
  if (status === 401) signalSessionExpired();
}

export async function apiGet<T>(url: string, opts?: { signal?: AbortSignal }): Promise<T> {
  const res = await fetch(apiUrl(url), { cache: "no-store", headers: withAuth(), signal: opts?.signal });
  const body = (await res.json().catch(() => ({}))) as Envelope<T>;
  if (!res.ok || body.error) {
    noteUnauthorized(res.status);
    throw new Error(body.error?.message ?? `Request failed (${res.status})`);
  }
  return body.data as T;
}

/** Like apiGet but also returns the pagination meta when present (okPaged).
 *  Meta type is the centralized contract ApiPageMeta (single source of truth). */
export async function apiGetPaged<T>(url: string): Promise<{ rows: T; meta: ApiPageMeta | null }> {
  const res = await fetch(apiUrl(url), { cache: "no-store", headers: withAuth() });
  const body = (await res.json().catch(() => ({}))) as Envelope<T> & { meta?: ApiPageMeta };
  if (!res.ok || body.error) {
    noteUnauthorized(res.status);
    throw new Error(body.error?.message ?? `Request failed (${res.status})`);
  }
  return { rows: body.data as T, meta: body.meta ?? null };
}

export async function apiSend<T>(method: "POST" | "PATCH" | "PUT" | "DELETE", url: string, body?: unknown): Promise<T> {
  const res = await fetch(apiUrl(url), {
    method,
    headers: withAuth({ "Content-Type": "application/json" }),
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const payload = (await res.json().catch(() => ({}))) as Envelope<T>;
  if (!res.ok || payload.error) {
    noteUnauthorized(res.status);
    throw new Error(payload.error?.message ?? `Request failed (${res.status})`);
  }
  // SLOW-008/009/010 (browser-audit fix) — every successful mutation busts the
  // settled GET cache (below): a view that re-enters / remounts right after a
  // save must never paint the pre-mutation response.
  getSettled.clear();
  return payload.data as T;
}

/** Mutation wrapper: runs fn, toasts success/error, returns success boolean. */
export async function runMutation(fn: () => Promise<unknown>, successMsg: string): Promise<boolean> {
  try {
    await fn();
    toast.success(successMsg);
    return true;
  } catch (err) {
    toast.error(err instanceof Error ? err.message : "Something went wrong");
    return false;
  }
}

// ---------------------------------------------------------------- data hook

// SLOW-010 (browser-audit Task 2-c) — in-flight GET dedupe for useApi,
// mirroring the termsInflight pattern below: stacked view remounts (rapid nav
// clicks through the shell's keyed motion.div) used to stack a fresh GET per
// mount while the previous one was still in flight — every stacked GET re-ran
// the full auth chain server-side (and the ledger refresh on money routes).
// While a GET for a url is in flight, new subscribers share the SAME promise.
// Reference-counted per subscriber: the underlying fetch is aborted only when
// the LAST subscriber detaches (effect cleanup), so a remounting sibling never
// kills a live request another view still wants. Only GETs are deduped —
// apiSend mutations are never routed through this map.
type InflightGet = { ac: AbortController; refs: number; promise: Promise<unknown> };
const getInflight = new Map<string, InflightGet>();

// SLOW-008/009/010 (browser-audit fix) — SETTLED-RESPONSE cache. The seller
// shell REMOUNTS every view on each switch (keyed motion.div) and each mount
// refetched everything with cache:"no-store": wallet tab returns, order-detail
// revisits and dashboard re-entries all paid full round-trips (auth chain +
// data) every time. Successful GETs now settle here for 15 s: a remount inside
// the window paints instantly (loading skeleton never flashes), and an
// explicit refetch (useApi tick) or a changed dep always forces the network.
// Any successful apiSend clears the whole map (see above), so post-mutation
// views never inherit stale payloads. Failures and aborts are never cached —
// a later mount retries cleanly.
const GET_CACHE_MS = 15_000;
const getSettled = new Map<string, { at: number; data: unknown }>();

/** Deduped (in-flight) + settled (15 s TTL) apiGet used by useApi and
 *  fetchStoreMe — see the block comments above. */
function sharedApiGet<T>(url: string, opts?: { force?: boolean; signal?: AbortSignal }): Promise<T> {
  if (!opts?.force) {
    const hit = getSettled.get(url);
    if (hit && Date.now() - hit.at < GET_CACHE_MS) return Promise.resolve(hit.data as T);
  }
  let entry = getInflight.get(url);
  if (!entry) {
    // First subscriber owns the network request; the master controller lives
    // on the entry so the LAST detach (not the first) can cancel it.
    const ac = new AbortController();
    const created: InflightGet = {
      ac,
      refs: 0,
      promise: apiGet<T>(url, { signal: ac.signal })
        .then((d) => {
          // Success settles into the short-TTL cache. The settled promise
          // never rejects (data-only), so cache consumers cannot inherit an
          // error state.
          getSettled.set(url, { at: Date.now(), data: d });
          return d;
        })
        .finally(() => {
          // Settled — stop sharing: a later mount must start a fresh GET.
          if (getInflight.get(url) === created) getInflight.delete(url);
        }),
    };
    getInflight.set(url, created);
    entry = created;
  }
  const pinned = entry;
  if (opts?.signal) {
    pinned.refs += 1;
    const sig = opts.signal;
    sig.addEventListener(
      "abort",
      () => {
        // A different entry may already own the url (settled + refetched) —
        // never decrement someone else's counter.
        if (getInflight.get(url) !== pinned) return;
        pinned.refs -= 1;
        if (pinned.refs <= 0) {
          getInflight.delete(url);
          pinned.ac.abort(); // last listener gone — cancel the in-flight GET
        }
      },
      { once: true }
    );
  }
  return pinned.promise as Promise<T>;
}

/** SLOW-008 — /api/store/me is requested by BOTH the shell (refreshStoreMe)
 *  and the dashboard (useApi) on every seller entry — two full requests that
 *  each pay the auth chain and the (memoized) ledger refresh. Routing the
 *  shell's call through the shared getter collapses the pair into ONE
 *  in-flight request, and view re-entries inside the TTL paint from the
 *  settled cache. `force` is for post-mutation refreshes (settings saves). */
export function fetchStoreMe(force = false): Promise<StoreMe> {
  return sharedApiGet<StoreMe>("/api/store/me", { force });
}

export function useApi<T>(url: string | null, deps: unknown[] = []) {
  const [data, setData] = useState<T | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  // Settled-cache awareness (SLOW-008/009/010): the FIRST effect run for this
  // hook instance may paint from the 15 s cache; any LATER re-run with a
  // changed dep signature (url, deps or an explicit refetch tick) forces the
  // network — e.g. the order-detail shipping quote keyed by a silent
  // shipmentTick must never inherit the settled pre-mutation response.
  const prevRunKey = useRef<string | null>(null);

  useEffect(() => {
    if (!url) return;
    let alive = true;
    // SLOW-010 (Task 2-c) — one AbortController per effect run, aborted in
    // the cleanup: an unmounting view cancels its request (or detaches from
    // the shared one) instead of leaving it running; the `alive` guard keeps
    // the abort error out of setError.
    const ac = new AbortController();
    const runKey = `${url}|${JSON.stringify(deps)}|${tick}`;
    const firstRun = prevRunKey.current === null;
    const rerun = !firstRun && prevRunKey.current !== runKey;
    prevRunKey.current = runKey;
     
    setLoading(true);
    sharedApiGet<T>(url, { signal: ac.signal, force: rerun })
      .then((d) => {
        if (alive) {
          setData(d);
          setError(null);
        }
      })
      .catch((e: unknown) => alive && setError(e instanceof Error ? e.message : "Failed to load"))
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
      ac.abort();
    };
  }, [url, tick, ...deps]);

  const refetch = useCallback(() => setTick((t) => t + 1), []);
  return { data, loading, error, refetch, setData };
}

// ---------------------------------------------------------------- terms hook

/** Module-level terms cache + in-flight dedupe: every seller view that needs
 *  platform parameters (dashboard, wallet, orders, settings, onboarding)
 *  shares ONE request per 60 s window instead of one per component mount.
 *  A view switch never re-fires while the cache is warm; a failed fetch
 *  clears nothing (components keep their graceful generic copy). */
const TERMS_TTL_MS = 60_000;
let termsCache: { at: number; data: PlatformTerms } | null = null;
let termsInflight: Promise<PlatformTerms> | null = null;

export function useSellerTerms(): { terms: PlatformTerms | null; loading: boolean } {
  const [terms, setTerms] = useState<PlatformTerms | null>(termsCache ? termsCache.data : null);

  useEffect(() => {
    const cached = termsCache;
    if (cached && Date.now() - cached.at < TERMS_TTL_MS) {
       
      setTerms(cached.data);
      return;
    }
    if (!termsInflight) {
      termsInflight = apiGet<PlatformTerms>("/api/store/terms")
        .then((d) => {
          termsCache = { at: Date.now(), data: d };
          return d;
        })
        .finally(() => {
          termsInflight = null;
        });
    }
    let alive = true;
    termsInflight
      .then((d) => {
        if (alive) setTerms(d);
      })
      .catch(() => {
        /* keep graceful generic copy — never break a view over terms */
      });
    return () => {
      alive = false;
    };
  }, []);

  return { terms, loading: terms === null };
}

// ---------------------------------------------------------------- status chip

const STATUS_STYLES: Record<string, string> = {
  // positive — soft mint tints
  active: "bg-emerald-50 text-emerald-700 border-emerald-200/70",
  live: "bg-emerald-50 text-emerald-700 border-emerald-200/70",
  paid: "bg-emerald-50 text-emerald-700 border-emerald-200/70",
  completed: "bg-emerald-50 text-emerald-700 border-emerald-200/70",
  delivered: "bg-emerald-50 text-emerald-700 border-emerald-200/70",
  received: "bg-emerald-50 text-emerald-700 border-emerald-200/70",
  approved: "bg-emerald-50 text-emerald-700 border-emerald-200/70",
  verified: "bg-emerald-50 text-emerald-700 border-emerald-200/70",
  issued: "bg-emerald-50 text-emerald-700 border-emerald-200/70",
  success: "bg-emerald-50 text-emerald-700 border-emerald-200/70",
  succeeded: "bg-emerald-50 text-emerald-700 border-emerald-200/70",
  done: "bg-emerald-50 text-emerald-700 border-emerald-200/70",
  // in-progress / attention — amber
  processing: "bg-amber-50 text-amber-700 border-amber-200/70",
  shipped: "bg-amber-50 text-amber-700 border-amber-200/70",
  pending_review: "bg-amber-50 text-amber-700 border-amber-200/70",
  verifying: "bg-amber-50 text-amber-700 border-amber-200/70",
  onboarding: "bg-amber-50 text-amber-700 border-amber-200/70",
  requested: "bg-amber-50 text-amber-700 border-amber-200/70",
  processing_payout: "bg-amber-50 text-amber-700 border-amber-200/70",
  // neutral — slate
  draft: "bg-slate-100 text-slate-600 border-slate-200/70",
  pending: "bg-slate-100 text-slate-600 border-slate-200/70",
  payment_pending: "bg-slate-100 text-slate-600 border-slate-200/70",
  requires_payment: "bg-slate-100 text-slate-600 border-slate-200/70",
  // warning money — amber (in-flight refunds)
  refunding: "bg-amber-50 text-amber-700 border-amber-200/70",
  partially_refunded: "bg-amber-50 text-amber-700 border-amber-200/70",
  // negative — rose
  refunded: "bg-rose-50 text-rose-600 border-rose-200/70",
  cancelled: "bg-rose-50 text-rose-600 border-rose-200/70",
  rejected: "bg-rose-50 text-rose-600 border-rose-200/70",
  banned: "bg-rose-50 text-rose-600 border-rose-200/70",
  failed: "bg-rose-50 text-rose-600 border-rose-200/70",
  archived: "bg-rose-50 text-rose-600 border-rose-200/70",
  suspended: "bg-rose-50 text-rose-600 border-rose-200/70",
  terminated: "bg-rose-50 text-rose-600 border-rose-200/70",
  closed: "bg-rose-50 text-rose-600 border-rose-200/70",
};

const STATUS_LABELS: Record<string, string> = {
  payment_pending: "Unpaid",
  pending_review: "In review",
  partially_refunded: "Partly refunded",
  received: "Buyer received",
};

export function StatusChip({ status, className }: { status: string | null | undefined; className?: string }) {
  const s = (status ?? "unknown").toLowerCase();
  return (
    <Badge variant="outline" className={cn("border font-semibold capitalize", STATUS_STYLES[s] ?? "bg-slate-100 text-slate-600 border-slate-200/70", className)}>
      {STATUS_LABELS[s] ?? s.replace(/_/g, " ")}
    </Badge>
  );
}

// ---------------------------------------------------------------- small parts

export function StatCard({
  label,
  value,
  sub,
  icon,
  tone,
  onClick,
}: {
  label: string;
  value: string;
  /** Task 6 — widened to ReactNode so Insights cards can pass delta chips
   *  (spans/badges) as the sub line; plain strings keep working. */
  sub?: React.ReactNode;
  icon?: React.ReactNode;
  tone?: "default" | "warn" | "bad";
  /** R2-UI — optional click target (e.g. Pending → release schedule). When
   *  provided the card renders as an accessible button (keyboard Enter/Space,
   *  focus ring); visuals stay identical when omitted. */
  onClick?: () => void;
}) {
  const interactive = typeof onClick === "function";
  return (
    <div
      className={cn(
        "rounded-xl border border-slate-200/80 bg-card p-4 shadow-soft-card",
        interactive &&
          "cursor-pointer transition-colors hover:bg-teal-50/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500 focus-visible:ring-offset-2"
      )}
      role={interactive ? "button" : undefined}
      tabIndex={interactive ? 0 : undefined}
      onClick={interactive ? onClick : undefined}
      onKeyDown={
        interactive
          ? (e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                onClick();
              }
            }
          : undefined
      }
    >
      <div className="flex items-center justify-between gap-2">
        <p className="text-[11px] font-bold uppercase tracking-wider text-slate-400">{label}</p>
        {icon ? (
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-teal-50 text-teal-700">{icon}</span>
        ) : null}
      </div>
      <p
        className={cn(
          "mt-2 text-2xl font-extrabold tracking-tight text-slate-900 tabular-nums",
          tone === "bad" && "text-rose-600",
          tone === "warn" && "text-amber-600"
        )}
      >
        {value}
      </p>
      {sub ? <p className="mt-1 text-xs text-slate-400">{sub}</p> : null}
    </div>
  );
}

export function EmptyState({ title, hint, icon }: { title: string; hint?: string; icon?: React.ReactNode }) {
  return (
    <div className="flex flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-slate-300 p-10 text-center">
      <div className="text-slate-400">{icon ?? <Inbox className="h-8 w-8" />}</div>
      <p className="text-sm font-semibold text-slate-900">{title}</p>
      {hint ? <p className="max-w-sm text-xs text-slate-400">{hint}</p> : null}
    </div>
  );
}

export function RowsSkeleton({ rows = 4, className }: { rows?: number; className?: string }) {
  return (
    <div className={cn("space-y-2", className)}>
      {Array.from({ length: rows }).map((_, i) => (
        <Skeleton key={i} className="h-12 w-full rounded-xl" />
      ))}
    </div>
  );
}

export function CardsSkeleton({ count = 3 }: { count?: number }) {
  return (
    <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
      {Array.from({ length: count }).map((_, i) => (
        <Skeleton key={i} className="h-28 w-full rounded-xl" />
      ))}
    </div>
  );
}

/** RM input: displays a decimal string, reports minor units.
 *  CURSOR FIX (2026-12-05): while the user types, the canonical "1.00"
 *  formatting must NOT replace the in-progress text ("1", "12.", "12.5") —
 *  that reformat moved the caret to the end after every keystroke. The
 *  lastReportedRef echo-guard skips the sync effect for values that
 *  originated from THIS input; genuine external updates (form reset,
 *  programmatic change) still sync through. */
export function MoneyInput({
  valueMinor,
  onChangeMinor,
  placeholder,
  className,
  id,
}: {
  valueMinor: number | null;
  onChangeMinor: (minor: number) => void;
  placeholder?: string;
  className?: string;
  id?: string;
}) {
  const [text, setText] = useState<string>(valueMinor == null ? "" : (valueMinor / 100).toFixed(2));
  const lastReportedRef = useRef<number>(valueMinor ?? 0);
  useEffect(() => {
    // Echo of our own report (parent round-trips m → "m.00" → m) — keep the
    // user's in-progress text and caret position untouched.
    if ((valueMinor ?? 0) === lastReportedRef.current) return;
    lastReportedRef.current = valueMinor ?? 0;
    setText(valueMinor == null ? "" : (valueMinor / 100).toFixed(2));
  }, [valueMinor]);
  return (
    <div className={cn("relative", className)}>
      <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-sm text-muted-foreground">RM</span>
      <Input
        id={id}
        inputMode="decimal"
        className="pl-10"
        placeholder={placeholder ?? "0.00"}
        value={text}
        onChange={(e) => {
          const v = e.target.value.replace(/[^0-9.]/g, "");
          setText(v);
          const minor = toMinor(v);
          lastReportedRef.current = minor;
          onChangeMinor(minor);
        }}
      />
    </div>
  );
}

// ---------------------------------------------------------------- dates

export function fmtDate(v: string | Date | null | undefined): string {
  if (!v) return "—";
  try {
    return format(new Date(v), "d MMM yyyy");
  } catch {
    return "—";
  }
}

export function fmtDateTime(v: string | Date | null | undefined): string {
  if (!v) return "—";
  try {
    return format(new Date(v), "d MMM yyyy, HH:mm");
  } catch {
    return "—";
  }
}

export function ageOf(v: string | Date | null | undefined): string {
  if (!v) return "—";
  const ms = Date.now() - new Date(v).getTime();
  const mins = Math.floor(ms / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

// ---------------------------------------------------------------- copy button

export function CopyButton({ text, label }: { text: string; label?: string }) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      className="h-8 gap-1 px-2 text-xs"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          toast.success("Copied to clipboard");
        } catch {
          toast.error("Could not copy");
        }
      }}
    >
      <Copy className="h-3.5 w-3.5" />
      {label ?? "Copy"}
    </Button>
  );
}

/** Debounced callback ref helper (used by the builder autosave). */
export function useDebouncedCallback<A extends unknown[]>(fn: (...args: A) => void, delayMs: number) {
  const fnRef = useRef(fn);
  useEffect(() => {
    fnRef.current = fn;
  });
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancel = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  }, []);
  const run = useCallback(
    (...args: A) => {
      cancel();
      timer.current = setTimeout(() => fnRef.current(...args), delayMs);
    },
    [cancel, delayMs]
  );
  useEffect(() => cancel, [cancel]);
  return { run, cancel };
}

export { formatMinor, toMinor };
