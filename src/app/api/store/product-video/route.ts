import { NextRequest } from "next/server";
import { handle, ok, ApiError } from "@/lib/api";
import { rateLimit, rateLimitKey } from "@/lib/rate-limit";
import { requireActiveSellerStore } from "@/lib/auth";
import { authorizeProductVideoUpload } from "@/lib/media/video/video-service";
import type { ProductVideoAuthorizeData } from "@/lib/types/api-contract";

// ============================================================================
// POST /api/store/product-video — Step 1 of the direct video upload flow
// (Phase 2C spec §10). The seller's browser asks HERE for an upload
// authorization; the video BYTES never pass through this server (they go
// browser → Bunny Stream tus endpoint directly).
//
// Authorization chain (spec §10 backend responsibilities 1-8):
//   seller session → active store → product ownership → format policy →
//   size policy → per-product count policy → rate limits (IP + store) →
//   provider video creation → registry registration → minimum upload facts.
//
// The response carries ONLY the per-video tus endpoint + the documented
// upload credential + the policy numbers — NEVER the Stream API key, NEVER
// the account key, NEVER another seller's video ids.
// ============================================================================

export const POST = handle(async (req: NextRequest) => {
  // Cost protection (spec §17): 6 upload authorizations per store per 10 min +
  // an IP-layer cap. Unauthorized video creation is impossible without both.
  rateLimit(req, "video-authz", 12, 10 * 60_000);

  const { store, me } = await requireActiveSellerStore();
  rateLimitKey(store.id, "video-authz-store", 6, 10 * 60_000);

  let body: { productId?: unknown; filename?: unknown; sizeBytes?: unknown; mimeType?: unknown };
  try {
    body = await req.json();
  } catch {
    throw new ApiError(400, "VALIDATION", "Request body must be JSON");
  }
  if (typeof body.productId !== "string" || body.productId.length === 0) throw new ApiError(400, "VALIDATION", "productId is required");
  if (typeof body.filename !== "string" || body.filename.length === 0 || body.filename.length > 200) {
    throw new ApiError(400, "VALIDATION", "filename is required (max 200 chars)");
  }
  if (typeof body.sizeBytes !== "number" || !Number.isFinite(body.sizeBytes) || body.sizeBytes <= 0) {
    throw new ApiError(400, "VALIDATION", "sizeBytes must be a positive number");
  }

  const authz = await authorizeProductVideoUpload({
    storeId: store.id,
    sellerUserId: me.id,
    productId: body.productId,
    filename: body.filename,
    declaredSizeBytes: Math.round(body.sizeBytes),
    mimeType: typeof body.mimeType === "string" ? body.mimeType.slice(0, 100) : null,
  });

  const data: ProductVideoAuthorizeData = {
    videoId: authz.videoId,
    tusEndpoint: authz.tusEndpoint,
    tusAuthorization: authz.tusAuthorization,
    grantExpiresInSeconds: authz.grantExpiresInSeconds,
    policy: {
      maxSizeMb: authz.policy.maxSizeMb,
      maxDurationSeconds: authz.policy.maxDurationSeconds,
      perProductLimit: authz.policy.perProductLimit,
      allowedFormats: authz.policy.allowedFormats,
    },
  };
  return ok(data);
});
