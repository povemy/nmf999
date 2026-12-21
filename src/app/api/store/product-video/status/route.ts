import { NextRequest } from "next/server";
import { handle, ok, ApiError } from "@/lib/api";
import { rateLimit } from "@/lib/rate-limit";
import { requireActiveSellerStore } from "@/lib/auth";
import { getVideoForStore } from "@/lib/media/video/video-service";
import { db } from "@/lib/db";

// ============================================================================
// GET /api/store/product-video/status?videoId=…&productId=… — the seller's
// encoding-progress poll (Phase 2C spec §15: "See encoding progress"). Every
// call re-verifies ownership (cross-store rejection); the status shown is the
// provider-synced registry state. Throttled to a polling cadence.
// ============================================================================

export const GET = handle(async (req: NextRequest) => {
  rateLimit(req, "video-status", 120, 60_000);
  const { store } = await requireActiveSellerStore();

  const url = new URL(req.url);
  const videoId = url.searchParams.get("videoId");
  const productId = url.searchParams.get("productId");

  if (videoId) {
    const video = await getVideoForStore(videoId, store.id);
    if (!video) throw new ApiError(403, "FORBIDDEN", "Video not found for your store");
    return ok({
      videos: [
        {
          id: video.id,
          status: video.status,
          encodeProgress: video.encodeProgress,
          posterUrl: video.posterUrl,
          playbackUrl: video.status === "ready" ? video.playbackUrl : null,
          failureCategory: video.failureCategory,
          failureDetail: video.failureDetail,
          durationSeconds: video.durationSeconds,
          width: video.width,
          height: video.height,
          productId: video.productId,
        },
      ],
    });
  }

  if (productId) {
    // Product-scoped listing — ownership via the store's own product.
    const product = await db.product.findFirst({ where: { id: productId, storeId: store.id }, select: { id: true } });
    if (!product) throw new ApiError(403, "FORBIDDEN", "Product not found in your store");
    const videos = await db.mediaVideo.findMany({
      where: { productId, storeId: store.id },
      orderBy: { createdAt: "desc" },
      take: 10,
      select: {
        id: true, status: true, encodeProgress: true, posterUrl: true, playbackUrl: true,
        failureCategory: true, failureDetail: true, durationSeconds: true, width: true, height: true, productId: true,
      },
    });
    return ok({
      videos: videos.map((v) => ({ ...v, playbackUrl: v.status === "ready" ? v.playbackUrl : null })),
    });
  }
  return ok({ videos: [] });
});
