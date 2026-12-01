"use client";
// ============================================================================
// Market-home client fetcher (work order 14) — request COALESCING so the
// homepage and the header (categories) share ONE /api/market/home request per
// load instead of two. In-flight promise sharing: concurrent mounts during
// initial render dedupe.
//
// SLOW-001/SLOW-004 (browser-audit fix) — a settled-response SNAPSHOT with a
// freshness window. The market view used to be destroyed on every view switch
// (AnimatePresence keyed swap) and remounted with an empty state → skeleton →
// full network round-trip on EVERY re-entry (breadcrumb "Market", "NOMOFEE
// home", post-sign-out landing: 1.1–1.5 s each). Now the last payload is kept
// module-level: a re-entry inside the TTL window paints INSTANTLY with zero
// network; past the TTL the stale snapshot still paints immediately while ONE
// background request revalidates and notifies subscribers (stale-while-
// revalidate — the flash-deal countdowns are live client-side, so a short
// staleness window is visually invisible). The GET also rides the browser HTTP
// cache now (the route sends Cache-Control: public, max-age=15, SWR=45 — the
// fetchJson default "no-store" used to defeat it).
// ============================================================================
import { fetchJson } from "./ui-bits";
// HomePayload is derived from the contract's MarketHomeData (GET /api/market/home).
import type { HomePayload } from "./home/types";

const FRESH_MS = 30_000;

let inflight: Promise<HomePayload> | null = null;
let snapshot: HomePayload | null = null;
let snapshotAt = 0;

type Sub = (d: HomePayload) => void;
const subs = new Set<Sub>();

/** Subscribe to background revalidations (the market view repaints when the
 *  stale-while-revalidate round-trip lands). Returns an unsubscribe fn. */
export function subscribeMarketHome(fn: Sub): () => void {
  subs.add(fn);
  return () => {
    subs.delete(fn);
  };
}

function notify(d: HomePayload) {
  for (const fn of subs) fn(d);
}

export function fetchMarketHome(): Promise<HomePayload> {
  if (inflight) return inflight; // coalesce concurrent mounts
  if (snapshot && Date.now() - snapshotAt < FRESH_MS) {
    // Fresh snapshot — no network at all (same paint as the first load).
    return Promise.resolve(snapshot);
  }
  const revalidate = fetchJson<HomePayload>("/api/market/home", { cache: "default" })
    .then((d) => {
      snapshot = d;
      snapshotAt = Date.now();
      return d;
    })
    .finally(() => {
      // Release immediately after settle — later navigations re-fetch.
      inflight = null;
    });
  inflight = revalidate;
  if (snapshot) {
    // Stale-while-revalidate: paint the OLD payload now, swap in the fresh one
    // the moment it lands (subscribers repaint; failures keep the stale paint).
    revalidate.then(notify).catch(() => {});
    return Promise.resolve(snapshot);
  }
  return revalidate;
}
