"use client";

// ============================================================================
// src/components/media/product-video-player.tsx — PHASE 2C (2026-12-22).
// ----------------------------------------------------------------------------
// Buyer-facing product video (spec §15 BUYER EXPERIENCE). Renders on the
// product detail page UNDER the image gallery:
//   • Fetches the PUBLIC product-video endpoint — which only answers for
//     PUBLISHED products with a provider-READY video (drafts never expose;
//     nothing is exposed before Bunny Stream confirms processing).
//   • Poster + play affordance first; the embed player iframe (Bunny's
//     official adaptive player — HLS, responsive bitrate) loads ONLY after a
//     real user interaction — no autoplay with sound, no large player
//     scripts on initial page load, no layout shift for products without a
//     video (the whole block renders nothing until facts exist).
//   • Portrait + landscape both keep aspect (16:9 frame, object-contain
//     letterboxing), responsive widths, loading + failure states honest.
// ============================================================================

import { useEffect, useState } from "react";
import { PlayCircle, XCircle } from "lucide-react";
import { fetchJson } from "@/components/shopper/ui-bits";
import type { PublicProductVideoData } from "@/lib/types/api-contract";

type State =
  | { phase: "hidden" } // no facts yet / no video
  | { phase: "poster"; video: PublicProductVideoData }
  | { phase: "playing"; video: PublicProductVideoData }
  | { phase: "error" };

export function ProductVideoPlayer({ productId }: { productId: string }) {
  const [state, setState] = useState<State>({ phase: "hidden" });

  useEffect(() => {
    let active = true;
    void fetchJson<PublicProductVideoData | null>(
      `/api/public/product-video?productId=${encodeURIComponent(productId)}`
    )
      .then((video) => {
        if (!active) return;
        if (video && video.playbackUrl) {
          setState({ phase: "poster", video });
        } else {
          setState({ phase: "hidden" });
        }
      })
      .catch(() => {
        if (active) setState({ phase: "error" });
      });
    return () => {
      active = false;
    };
  }, [productId]);

  if (state.phase === "hidden") return null;

  if (state.phase === "error") {
    // Quiet, honest failure state — never blocks the rest of the PDP.
    return (
      <div className="flex items-center gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700 dark:border-rose-900 dark:bg-rose-950/30 dark:text-rose-300">
        <XCircle className="h-4 w-4" /> Video could not be loaded.
      </div>
    );
  }

  const { video } = state;

  return (
    <section aria-label="Product video" className="space-y-1.5">
      <p className="text-xs font-semibold text-muted-foreground">Product video</p>
      <div className="relative aspect-video overflow-hidden rounded-xl border bg-black md:rounded-2xl">
        {state.phase === "poster" ? (
          <button
            type="button"
            onClick={() => setState({ phase: "playing", video })}
            className="group absolute inset-0 h-full w-full"
            aria-label="Play product video"
          >
            {video.posterUrl ? (
              <img src={video.posterUrl} alt="Video poster" className="h-full w-full object-cover opacity-90 transition-opacity group-hover:opacity-100" loading="lazy" />
            ) : null}
            <span className="absolute inset-0 flex items-center justify-center bg-black/30 transition-colors group-hover:bg-black/20">
              <PlayCircle className="h-14 w-14 text-white/90 drop-shadow transition-transform group-hover:scale-105" />
            </span>
            {video.durationSeconds ? (
              <span className="absolute bottom-2 right-2 rounded-md bg-black/70 px-2 py-0.5 text-[11px] font-semibold text-white tabular-nums">
                {Math.floor(video.durationSeconds / 60)}:{String(Math.floor(video.durationSeconds % 60)).padStart(2, "0")}
              </span>
            ) : null}
          </button>
        ) : (
          // Bunny's official embedded adaptive player (HLS). Loads ONLY after
          // interaction (spec §15: no autoplay with sound, no unnecessary
          // player scripts on page load). Sandbox CSP frame-ancestors stays
          // permissive for previews; production hardening is an activation
          // requirement (see the delivery report).
          <iframe
            src={video.playbackUrl}
            title="Product video player"
            className="absolute inset-0 h-full w-full"
            allow="autoplay; fullscreen; picture-in-picture; encrypted-media"
            allowFullScreen
            loading="lazy"
          />
        )}
      </div>
    </section>
  );
}
