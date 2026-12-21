import { NextRequest } from "next/server";
import { handle, ok, ApiError } from "@/lib/api";
import { rateLimit } from "@/lib/rate-limit";
import { db } from "@/lib/db";
import type { PublicProductVideoData } from "@/lib/types/api-contract";

// ============================================================================
// GET /api/public/product-video?productId=… — buyer-side video facts
// (Phase 2C spec §15). PUBLISHED products with a READY video only — product
// drafts never expose unpublished videos, and no video is exposed before the
// provider confirmed processing. The response is delivery facts only
// (playback + poster + duration); ownership/status internals stay private.
// ============================================================================

export const GET = handle(async (req: NextRequest) => {
  rateLimit(req, "public-video", 120, 60_000);
  const productId = new URL(req.url).searchParams.get("productId");
  if (!productId) throw new ApiError(400, "VALIDATION", "productId is required");

  const product = await db.product.findFirst({
    where: { id: productId, status: "published" },
    select: { id: true },
  });
  if (!product) {
    // Unknown/draft/removed product → NO video facts, same shape as "none":
    // the player renders nothing (no draft leak, no existence oracle).
    return ok<PublicProductVideoData | null>(null);
  }

  const video = await db.productVideo.findFirst({
    where: { productId },
    orderBy: { position: "asc" },
    select: {
      mediaVideo: {
        select: { playbackUrl: true, posterUrl: true, durationSeconds: true, status: true },
      },
    },
  });
  const mv = video?.mediaVideo;
  if (!mv || mv.status !== "ready" || !mv.playbackUrl) {
    return ok<PublicProductVideoData | null>(null);
  }
  return ok<PublicProductVideoData>({
    playbackUrl: mv.playbackUrl,
    posterUrl: mv.posterUrl,
    durationSeconds: mv.durationSeconds,
  });
});
