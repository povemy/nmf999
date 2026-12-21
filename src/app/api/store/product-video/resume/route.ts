import { NextRequest } from "next/server";
import { handle, ok, ApiError } from "@/lib/api";
import { rateLimit } from "@/lib/rate-limit";
import { requireActiveSellerStore } from "@/lib/auth";
import { refreshUploadGrant } from "@/lib/media/video/video-service";

// ============================================================================
// POST /api/store/product-video/resume — ownership-re-verified upload-grant
// refresh (Phase 2C spec §10 step 9/10: resume after interruption). Only the
// OWNING store's seller can ask about a video; cross-store video ids are
// 403. Returns fresh tus facts for the SAME video — arbitrary video ids are
// never accepted (the id must exist in OUR registry under this store).
// ============================================================================

export const POST = handle(async (req: NextRequest) => {
  rateLimit(req, "video-resume", 30, 60_000);
  const { store } = await requireActiveSellerStore();

  let body: { videoId?: unknown };
  try {
    body = await req.json();
  } catch {
    throw new ApiError(400, "VALIDATION", "Request body must be JSON");
  }
  if (typeof body.videoId !== "string" || body.videoId.length === 0) throw new ApiError(400, "VALIDATION", "videoId is required");

  const grant = await refreshUploadGrant({ videoId: body.videoId, storeId: store.id });
  return ok(grant);
});
