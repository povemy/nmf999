import { NextRequest } from "next/server";
import { handle, ok, ApiError } from "@/lib/api";
import { rateLimit } from "@/lib/rate-limit";
import { requireActiveSellerStore } from "@/lib/auth";
import { markUploadCompleted } from "@/lib/media/video/video-service";

// ============================================================================
// POST /api/store/product-video/complete — the browser signals the tus upload
// finished; the backend marks "uploaded" and immediately re-fetches provider
// truth (spec §11: never ready before provider confirmation). The status the
// seller sees is the PROVIDER's word, not a browser claim.
// ============================================================================

export const POST = handle(async (req: NextRequest) => {
  rateLimit(req, "video-complete", 30, 60_000);
  const { store } = await requireActiveSellerStore();

  let body: { videoId?: unknown };
  try {
    body = await req.json();
  } catch {
    throw new ApiError(400, "VALIDATION", "Request body must be JSON");
  }
  if (typeof body.videoId !== "string" || body.videoId.length === 0) throw new ApiError(400, "VALIDATION", "videoId is required");

  const res = await markUploadCompleted({ videoId: body.videoId, storeId: store.id });
  return ok(res);
});
