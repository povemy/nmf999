"use client";

// ============================================================================
// src/components/media/media-image.tsx — PHASE 2C (2026-12-22).
// ----------------------------------------------------------------------------
// The reusable responsive-image component (spec §8). For MANAGED media URLs
// it renders a native <picture> with AVIF → WebP → original sources and a
// width-descriptor srcset + sizes attribute; for everything else (external
// https, /api/img placeholders, repository static assets, unprocessed
// uploads, legacy rows) it renders the original <img> UNCHANGED — nothing
// breaks, nothing is rewritten.
//
// VARIANT LOOKUP WITHOUT N+1 (spec §8): a module-level batching resolver
// collects every src mounted in a tick, POSTs ONE /api/media/resolve request
// (per page-load group, not per image) and caches answers client-side for the
// session. No per-image queries, no waterfall.
//
// Deliberately NOT the Next.js <Image> optimizer: the platform serves its own
// optimized variants through the storage/CDN layer (spec §8 forbids double
// optimizing). Lazy by default; `priority` opts into eager + no fade-in.
// ============================================================================

import { useEffect, useRef, useState } from "react";
import { cn } from "@/lib/utils";

export type MediaImageProps = {
  /** The URL the business row stores — the ONLY identity this component
   *  needs. Managed URLs gain variants; everything else renders as-is. */
  src: string;
  alt: string;
  /** Responsive sizes attribute (CSS viewport widths where the image renders). */
  sizes?: string;
  /** Intrinsic dimensions when the caller knows them (CLS guard before the
   *  resolver answers; the resolver's answer wins once it lands). */
  width?: number;
  height?: number;
  /** Above-the-fold hero images — eager + high priority fetch. */
  priority?: boolean;
  className?: string;
  style?: React.CSSProperties;
  /** Prop passthroughs the integration surfaces need (dragging, cursor…). */
  draggable?: boolean;
  onLoad?: () => void;
  onError?: () => void;
};

type Resolution = {
  variants: { url: string; width: number; format: string }[];
  width: number | null;
  height: number | null;
};

/* --------------------------------------------------- module-level resolver */

const cache = new Map<string, Resolution | null>();
let pending: { urls: Set<string>; timer: ReturnType<typeof setTimeout> | null; inflight: Promise<void> | null } = {
  urls: new Set(),
  timer: null,
  inflight: null,
};

async function flush(): Promise<void> {
  const urls = Array.from(pending.urls);
  pending.urls = new Set();
  pending.timer = null;
  const uncached = urls.filter((u) => !cache.has(u));
  for (const u of urls) {
    if (!cache.has(u)) cache.set(u, null as unknown as Resolution); // in-flight placeholder
  }
  if (uncached.length === 0) return;
  try {
    const res = await fetch("/api/media/resolve", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ urls: uncached }),
    });
    if (res.ok) {
      const json = (await res.json()) as { data?: { resolutions?: Record<string, Resolution | null> } };
      const resolutions = json.data?.resolutions ?? (json as { resolutions?: Record<string, Resolution | null> }).resolutions;
      if (resolutions) {
        for (const [url, r] of Object.entries(resolutions)) cache.set(url, r ?? null);
        for (const u of Object.keys(cache)) {
          // swap placeholder nulls that now have answers
          if (cache.get(u) === null && resolutions[u] !== undefined) cache.set(u, resolutions[u] ?? null);
        }
      }
    }
  } catch {
    // Network failure: fall back to rendering the original everywhere —
    // optimization is never worth a broken image.
    for (const u of uncached) cache.set(u, null);
  }
}

function requestResolve(src: string): Promise<Resolution | null> {
  if (!src || !(src.startsWith("/") || /^https:\/\//i.test(src))) {
    return Promise.resolve(null);
  }
  if (cache.has(src)) {
    return Promise.resolve(cache.get(src) ?? null);
  }
  pending.urls.add(src);
  cache.set(src, null as unknown as Resolution);
  if (pending.timer == null) {
    pending.timer = setTimeout(() => {
      pending.inflight = flush();
    }, 30);
  }
  return new Promise((resolve) => {
    const check = (): void => {
      const hit = cache.get(src);
      if (hit != null || (pending.urls.size === 0 && pending.timer == null)) {
        resolve(hit ?? null);
      } else {
        setTimeout(check, 40);
      }
    };
    setTimeout(check, 40);
  });
}

/** TEST-ONLY: drop the client resolver cache. */
export function __clearMediaImageCacheForTests(): void {
  cache.clear();
  pending = { urls: new Set(), timer: null, inflight: null };
}

/* -------------------------------------------------------------- component */

export function MediaImage({
  src,
  alt,
  sizes,
  width,
  height,
  priority = false,
  className,
  style,
  draggable,
  onLoad,
  onError,
}: MediaImageProps) {
  const [resolution, setResolution] = useState<Resolution | null>(null);
  const [broken, setBroken] = useState(false);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    let active = true;
    void requestResolve(src).then((r) => {
      if (active) setResolution(r);
    });
    return () => {
      active = false;
      mounted.current = false;
    };
  }, [src]);

  const avif = resolution?.variants.filter((v) => v.format === "avif" && v.width > 0) ?? [];
  const webp = resolution?.variants.filter((v) => v.format === "webp" && v.width > 0) ?? [];
  const hasSources = avif.length + webp.length > 0;

  const srcsetFor = (list: Resolution["variants"]): string =>
    list
      .slice()
      .sort((a, b) => a.width - b.width)
      .map((v) => `${v.url} ${v.width}w`)
      .join(", ");

  const intrinsicW = resolution?.width ?? width;
  const intrinsicH = resolution?.height ?? height;

  if (broken) {
    // Broken-image fallback (spec §8): a quiet muted box with the alt text —
    // never a layout jump, never a broken-icon glyph.
    return (
      <span
        role="img"
        aria-label={alt}
        className={cn("flex items-center justify-center bg-muted text-muted-foreground", className)}
        style={style}
      >
        <span className="px-2 text-center text-[10px] leading-tight">{alt}</span>
      </span>
    );
  }

  const img = (
    <img
      src={src}
      alt={alt}
      sizes={sizes}
      width={intrinsicW}
      height={intrinsicH}
      loading={priority ? "eager" : "lazy"}
      fetchPriority={priority ? "high" : "auto"}
      decoding={priority ? "sync" : "async"}
      draggable={draggable}
      className={className}
      style={style}
      onLoad={onLoad}
      onError={() => {
        setBroken(true);
        onError?.();
      }}
    />
  );

  if (!hasSources) return img;

  return (
    <picture>
      {avif.length > 0 ? <source type="image/avif" srcSet={srcsetFor(avif)} sizes={sizes ?? "100vw"} /> : null}
      {webp.length > 0 ? <source type="image/webp" srcSet={srcsetFor(webp)} sizes={sizes ?? "100vw"} /> : null}
      {img}
    </picture>
  );
}
