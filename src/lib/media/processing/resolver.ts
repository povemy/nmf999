// ============================================================================
// src/lib/media/processing/resolver.ts — PHASE 2C (2026-12-22).
// ----------------------------------------------------------------------------
// Batch variant resolution for frontend delivery (spec §8): given the list
// of image URLs a page is about to render, resolve — in ONE query — which of
// them have ready variants, and what those variants' URLs/widths are. No N+1
// per-image queries: the caller batches every image on a surface into a
// single resolve() call; this module adds a 60 s server-side memory cache so
// hot product-card pages cost zero queries after the first hit.
//
// HONEST FALLBACK (spec §8): URLs with no variants (external https, /api/img
// placeholders, repository static assets, legacy rows, unprocessed uploads)
// simply report zero variants — the MediaImage component renders the original
// URL unchanged. Nothing is rewritten, nothing breaks.
//
// The resolver NEVER returns registry internals — only delivery facts:
// public variant URLs, widths, heights and formats.
// ============================================================================

import { db } from "@/lib/db";

export type ResolvedVariants = {
  /** Source-set widths per format, ascending — plus the original as the
   *  final fallback candidate (format "original"). */
  sources: { url: string; width: number; format: string }[];
  /** Original file facts (when registered) for width/height attrs. */
  width: number | null;
  height: number | null;
};

const CACHE_TTL_MS = 60_000;
const CACHE_MAX = 500;

type CacheEntry = { at: number; value: ResolvedVariants | null };
const cache = new Map<string, CacheEntry>();

function cacheGet(url: string): CacheEntry | undefined {
  const hit = cache.get(url);
  if (!hit) return undefined;
  if (Date.now() - hit.at > CACHE_TTL_MS) {
    cache.delete(url);
    return undefined;
  }
  return hit;
}

function cacheSet(url: string, value: ResolvedVariants | null): void {
  if (cache.size >= CACHE_MAX) {
    // Cheap eviction: drop the oldest entries (Map preserves insertion order).
    const drop = Math.ceil(CACHE_MAX * 0.2);
    for (const key of cache.keys()) {
      if (cache.delete(key) && cache.size < CACHE_MAX - drop + 1) break;
    }
  }
  cache.set(url, { at: Date.now(), value });
}

/** TEST-ONLY: drop the resolver cache. */
export function __clearResolverCacheForTests(): void {
  cache.clear();
}

/** Batch-resolve variants for the URLs one page is about to render. Unknown
 *  or unprocessed URLs map to null (render-original fallback). */
export async function resolveVariantIndex(urls: string[]): Promise<Map<string, ResolvedVariants | null>> {
  const out = new Map<string, ResolvedVariants | null>();
  const misses: string[] = [];
  for (const url of urls) {
    const hit = cacheGet(url);
    if (hit !== undefined) {
      out.set(url, hit.value);
    } else {
      misses.push(url);
    }
  }
  if (misses.length > 0) {
    const rows = await db.mediaAsset.findMany({
      where: { publicUrl: { in: misses }, assetKind: "image" },
      select: {
        publicUrl: true,
        width: true,
        height: true,
        variants: {
          where: { status: "ready" },
          select: { publicUrl: true, width: true, format: true, variantName: true },
          orderBy: { width: "asc" },
        },
      },
    });
    const byUrl = new Map(rows.map((r) => [r.publicUrl, r]));
    for (const url of misses) {
      const row = byUrl.get(url);
      let value: ResolvedVariants | null = null;
      if (row && row.variants.length > 0) {
        value = {
          sources: row.variants.map((v) => ({ url: v.publicUrl, width: v.width ?? 0, format: v.format })),
          width: row.width,
          height: row.height,
        };
      } else if (row) {
        value = { sources: [], width: row.width, height: row.height };
      }
      out.set(url, value);
      cacheSet(url, value);
    }
  }
  return out;
}

/** Pick the best ordering for a <picture>: AVIF sources first, then WebP,
 *  then the original as the <img> fallback src (spec §8). Returns null when
 *  the URL has no registered variants at all (render original unchanged). */
export function picturePlan(resolved: ResolvedVariants | null, originalUrl: string): {
  avif: string[];
  webp: string[];
  srcsetCandidates: string;
  src: string;
  width: number | null;
  height: number | null;
} | null {
  if (!resolved || resolved.sources.length === 0) return null;
  const avif = resolved.sources.filter((s) => s.format === "avif").map((s) => s.url);
  const webp = resolved.sources.filter((s) => s.format === "webp").map((s) => s.url);
  if (avif.length === 0 && webp.length === 0) return null;
  const srcset = [...avif, ...webp]
    .map((url, i) => `${url} ${i + 1}x`)
    .join(", ");
  return { avif, webp, srcsetCandidates: srcset, src: originalUrl, width: resolved.width, height: resolved.height };
}
