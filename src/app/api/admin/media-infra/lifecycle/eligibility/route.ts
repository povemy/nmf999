import { NextRequest } from "next/server";
import { handle, ok, ApiError } from "@/lib/api";
import { requireCap } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limit";
import { deletionEligibility } from "@/lib/media/lifecycle";
import type { MediaInfraEligibilityData } from "@/lib/types/api-contract";

// ============================================================================
// GET /api/admin/media-infra/lifecycle/eligibility?assetId=… — deletion
// preflight (spec §5): the full gate list with fresh reference verification
// and the object-existence probe. Read-only (no writes); the network probes
// justify the media.infra cap + a modest rate limit.
// ============================================================================

export const dynamic = "force-dynamic";

export const GET = handle(async (req: NextRequest) => {
  rateLimit(req, "media-infra-eligibility", 60);
  await requireCap("media.infra");
  const assetId = (req.nextUrl.searchParams.get("assetId") ?? "").trim();
  if (!assetId) throw new ApiError(400, "VALIDATION", "assetId is required");
  const data = (await deletionEligibility(assetId, { fresh: true })) as MediaInfraEligibilityData;
  return ok(data);
});
