import { handle, ok } from "@/lib/api";
import { requireActiveSellerStore } from "@/lib/auth";
import { getActivePlatformFeeConfig, getActiveFeeCampaignForSeller, platformFeePhrase } from "@/lib/platform-fee";

// ============================================================================
// GET /api/store/pricing/status (requireActiveSellerStore)
// Seller dashboard pricing banner: which pricing model is live, its human
// phrase, and whether an RM1-DAYS-style campaign is currently running for
// THIS seller (with what the seller saves). Lightweight — no price math.
// ============================================================================

export const GET = handle(async () => {
  const { me } = await requireActiveSellerStore();
  const [config, campaign] = await Promise.all([
    getActivePlatformFeeConfig(),
    getActiveFeeCampaignForSeller(me.id),
  ]);
  return ok({
    mode: config ? "progressive" : "legacy",
    feeConfigVersion: config?.version ?? null,
    phrase: config ? platformFeePhrase(config) : null,
    minFeeMinor: config?.minFeeMinor ?? null,
    campaign: campaign
      ? {
          id: campaign.id,
          name: campaign.name,
          description: campaign.description,
          feeCapMinor: campaign.feeCapMinor,
          endsAt: campaign.endsAt.toISOString(),
        }
      : null,
  });
});
