import { NextRequest } from "next/server";
import { handle, ok, ApiError, auditAdmin } from "@/lib/api";
import { requireCap } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limit";
import { purgeAssetCdn } from "@/lib/media/cdn";
import { requirePrivilegedReAuth, readJsonBody, bodyStr } from "@/lib/media/reauth";
import type { MediaInfraCdnPurgeData } from "@/lib/types/api-contract";

// ============================================================================
// POST /api/admin/media-infra/cdn/purge — PHASE 2B targeted cache purge.
// ----------------------------------------------------------------------------
// Body: { assetId, confirm: "PURGE", reason, password, code }.
//
// SAFE TARGETING: the purge URL is ALWAYS constructed server-side from the
// asset's registry storage key + the validated configured provider hostname —
// administrators select an ASSET; arbitrary administrator-supplied URLs are
// structurally impossible here. Purge runs only for bunny/r2 assets (local
// delivery has no CDN cache) and only with the provider's OWN purge
// credentials present (Bunny account API key — separate from the Storage
// Zone password; Cloudflare token + zone id). Unconfigured purge is refused
// honestly — it is never assumed operational.
//
// PRIVILEGED: requireCap(media.infra) + MFA + CURRENT PASSWORD re-check + a
// LIVE burned TOTP step + typed "PURGE" confirmation + reason recording.
// Audited: action "media.infra.cdn_purge".
// ============================================================================

export const dynamic = "force-dynamic";

export const POST = handle(async (req: NextRequest) => {
  rateLimit(req, "media-infra-cdn-purge", 10, 600_000);
  const admin = await requireCap("media.infra");

  const body = await readJsonBody(req);
  const assetId = bodyStr(body, "assetId", "assetId");
  await requirePrivilegedReAuth(admin, body, "PURGE");

  const result: MediaInfraCdnPurgeData = await purgeAssetCdn(assetId);

  await auditAdmin({
    adminId: admin.id,
    adminEmail: admin.email,
    action: "media.infra.cdn_purge",
    entityType: "media_asset",
    entityId: assetId,
    after: { provider: result.provider, outcome: result.outcome, purgedUrls: result.purgedUrls, detail: result.detail },
  });

  if (result.outcome !== "completed") {
    throw new ApiError(502, "PURGE_FAILED", result.detail, { purgedUrls: result.purgedUrls });
  }
  return ok(result);
});
