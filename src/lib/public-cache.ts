// ============================================================================
// PUBLIC READ CACHE (Phase 2 / IMPLEMENTATION C) — tag-based data caching for
// personalization-free public routes, built on Next.js 16's official data-cache
// primitives (`unstable_cache` + `revalidateTag` from next/cache).
// ----------------------------------------------------------------------------
// POLICY (see Phase 2 report §C for the full design):
//   • Only PUBLIC, per-request-identical data is cached. NEVER: account info,
//     carts, checkout, orders, receipts, wallets, settlement, admin data, or
//     anything that reads cookies/session headers (C2 safety rule). The
//     sf/[slug] storefront view-tracker, for example, stays OUTSIDE the cached
//     function because it writes a cookie on the live response.
//   • TTLs are deliberately SHORT (30–60 s) — the consistency safety net that
//     bounds staleness even if a mutation route ever misses its invalidation
//     call. Checkout NEVER trusts cached values: it revalidates price/stock
//     transactionally inside its own READ-COMMITTED + CAS-guarded flow, so a
//     45 s-old listing price/stock display can never cause an oversell or a
//     wrong charge.
//   • Invalidation is COARSE and SIMPLE (per instruction): entity-level tags
//     ('pub:products', 'pub:stores', 'pub:market', 'pub:reviews',
//     'pub:campaigns') busted from the handful of mutation routes that change
//     the underlying data — not a distributed invalidation bus.
//
// Single-process note: the Next data cache is process-local here (standalone
// deployment, no ISR worker) — same scope as the existing in-memory limiter
// and checkout admission gate, consistent with the documented 1×1 topology.
// ============================================================================

import { unstable_cache, revalidateTag } from "next/cache";

// ============================================================================
// PART 2 / P2-CHG-A2 (2026-12-15) — CROSS-REQUEST SINGLE-FLIGHT (stampede
// guard). Measured problem: Next 16's unstable_cache dedupes revalidation per
// REQUEST store only — N concurrent COLD requests for the same key each
// execute the loader (verified live: 16 concurrent identical cold
// /api/market/products?search=<unique> requests executed the loader 16× —
// pg_stat_statements +16 calls on the loader's findMany,
// performance/p2/stampede-before.json; on a cache-miss burst after a bust the
// same fan-out hits PostgreSQL as a query storm).
// Fix: one shared in-flight PROMISE per (keyParts + args) on globalThis (the
// metrics-lib pattern — Turbopack dev splits module graphs per route, so a
// module-level Map would be per-route; globalThis makes the dedupe process-
// wide, matching the single-process data cache it protects). Concurrent
// callers of the same key await the SAME execution; the entry self-deletes on
// settle, so the map only ever holds IN-FLIGHT keys (bounded by real
// concurrent distinct cold keys; capped at 512 as a safety backstop — beyond
// that, requests just execute directly, exactly the old behaviour).
// NOTE: warm cache hits also coalesce under the shared promise — harmless
// (same value, one cache read). Multi-instance deployments: this stays
// process-local, same scope as the data cache itself (documented 1×1).
// ============================================================================
const g = globalThis as unknown as {
  __pubCacheFlights?: Map<string, Promise<unknown>>;
};
const flights = g.__pubCacheFlights ?? (g.__pubCacheFlights = new Map<string, Promise<unknown>>());
const MAX_FLIGHTS = 512;

/** Entity-level cache tags — the invalidation vocabulary. */
export const PUBLIC_CACHE_TAGS = {
  /** Any product mutation (create/update/delete/publish/price/stock-visible). */
  products: "pub:products",
  /** Any store mutation (settings/profile/theme/publish). */
  stores: "pub:stores",
  /** Marketplace home aggregates (banners, featured slots, top stores). */
  market: "pub:market",
  /** Review moderation transitions (published aggregates). */
  reviews: "pub:reviews",
  /** Campaign publish/window changes. */
  campaigns: "pub:campaigns",
} as const;

export type PublicCacheTag = (typeof PUBLIC_CACHE_TAGS)[keyof typeof PUBLIC_CACHE_TAGS];

/**
 * Wrap a personalization-free data loader in the Next data cache.
 * VERIFIED against the installed next@16.4.3 source: the returned function's
 * ARGUMENTS are part of the cache key (`invocationKey = fixedKey-JSON.stringify(args)`),
 * so per-request variance rides on the call args (route + shape identify the
 * fixed part). Cached values are JSON-serialized (Dates → ISO strings) —
 * output-equivalent to the uncached path because Response.json serializes
 * Dates identically. Create the wrapper at MODULE scope (the function's source
 * string is part of the fixed key — per-request wrappers never hit cache).
 * The wrapped function must be PURE: no cookie reads/writes, no request
 * context, no side-effect writes (analytics tracking stays at the call site).
 */
export function publicCache<TArgs extends unknown[], T>(
  fn: (...args: TArgs) => Promise<T>,
  keyParts: string[],
  opts: { ttl?: number; tags: PublicCacheTag[] }
): (...args: TArgs) => Promise<T> {
  const cached = unstable_cache(fn, ["pub", ...keyParts], {
    revalidate: opts.ttl ?? 30,
    tags: opts.tags,
  });
  // Single-flight wrapper (P2-CHG-A2): same flight key vocabulary as Next's
  // invocation key (keyParts + JSON args) — concurrent same-key calls share
  // ONE loader execution.
  return (...args: TArgs): Promise<T> => {
    const flightKey = `${keyParts.join("/")}|${safeJsonArgs(args)}`;
    const existing = flights.get(flightKey);
    if (existing) return existing as Promise<T>;
    if (flights.size >= MAX_FLIGHTS) return cached(...args);
    const p = cached(...args).finally(() => {
      flights.delete(flightKey);
    }) as Promise<T>;
    flights.set(flightKey, p);
    return p;
  };
}

/** Stable JSON for flight keys (arguments are already bounded/normalised at
 *  call sites; JSON.stringify of Date objects would differ from Next's key
 *  derivation — callers pass only strings/numbers/booleans here). */
function safeJsonArgs(args: unknown[]): string {
  try {
    return JSON.stringify(args);
  } catch {
    return args.map((a) => String(a)).join(",");
  }
}

/** Bust one or more entity tags (call AFTER a successful mutation commit).
 *  Next 16.4.3 API: revalidateTag(tag, profile). Profile semantics VERIFIED
 *  LIVE against the installed source + behaviour: "max" gives
 *  stale-while-revalidate (one stale serve, then fresh); `{ expire: 0 }` maps
 *  to the immediate-expiry branch (dynamic-rendering.js:
 *  `cacheLife?.expire === 0 → pathWasRevalidated`) — the next request
 *  re-fetches fresh data. */
export function bustPublicCache(...tags: PublicCacheTag[]): void {
  for (const t of tags) revalidateTag(t, { expire: 0 });
}

/**
 * Fail-safe variant for MUTATION routes: cache invalidation must never turn a
 * successful DB mutation into a 500 (a missed bust self-heals within the TTL
 * — the documented safety net). Use this inside route handlers.
 */
export function bustPublicCacheSafe(...tags: PublicCacheTag[]): void {
  try {
    bustPublicCache(...tags);
  } catch {
    /* TTL is the safety net — never fail a mutation over invalidation */
  }
}

/**
 * PHASE 2.1 (§9-A): bust the products tag after STOCK-MUTATING paths that are
 * not seller/admin mutations (those already bust via their own routes):
 *   • checkout commit (CAS stock decrement + salesCount bump)
 *   • expiry-sweep restock (failed/expired reservations released)
 *   • refund-related restock, cancellation restock (TTL safety net covers the
 *     rare paths; call this when a clean seam exists)
 * Displayed stock on public pages stays appropriately current (seconds, not
 * 45 s) while checkout keeps its authoritative transactional revalidation.
 */
export function bustPublicProductCache(): void {
  bustPublicCacheSafe(PUBLIC_CACHE_TAGS.products, PUBLIC_CACHE_TAGS.market);
}
