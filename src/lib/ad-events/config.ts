// ============================================================================
// AD-RETARGETING — server-side Settings loader (workplan T-P0-TRK-2).
// Reads the `ads.*` Setting keys registered in settings-registry.ts and falls
// back to built-in defaults when the rows are absent or the DB is
// unavailable — the tier engine can never hard-fail a request.
// (Server-only: imports Prisma. The pure math lives in units.ts.)
// ============================================================================

import { db } from "@/lib/db";
import { parseJson } from "@/lib/json";
import { DEFAULT_TIER_THRESHOLD_MINOR } from "./units";

export const ADS_SETTING_KEYS = {
  tierEnabled: "ads.tier.enabled",
  tierDefaultThresholdMajor: "ads.tier.defaultThresholdMajor",
  tierCategoryThresholds: "ads.tier.categoryThresholdsMajor",
  platformMetaPixelId: "ads.platform.metaPixelId",
  platformTiktokPixelId: "ads.platform.tiktokPixelId",
  platformGa4MeasurementId: "ads.platform.ga4MeasurementId",
  platformMetaAccessToken: "ads.platform.metaAccessToken",
  platformTiktokAccessToken: "ads.platform.tiktokAccessToken",
  platformGa4ApiSecret: "ads.platform.ga4ApiSecret",
} as const;

export type AdsTierConfig = {
  enabled: boolean;
  /** Minor units (sen) — derived from the MAJOR-unit Setting key × 100. */
  defaultThresholdMinor: number;
  /** categoryId → threshold in MAJOR units, exactly as stored. */
  categoryThresholdsMajor: Record<string, number>;
};

async function readSettingJson(key: string): Promise<unknown> {
  try {
    const row = await db.setting.findUnique({ where: { key } });
    if (!row) return null;
    return parseJson<unknown>(row.valueJson, null);
  } catch {
    // Settings unavailable → built-in defaults (workplan contract).
    return null;
  }
}

/**
 * Tier configuration (D14 price-only). The category override map is keyed by
 * categoryId; thresholds are stored in MAJOR units (RM) to match the admin UI.
 */
export async function loadAdsTierConfig(): Promise<AdsTierConfig> {
  const [enabledRaw, thresholdRaw, categoryRaw] = await Promise.all([
    readSettingJson(ADS_SETTING_KEYS.tierEnabled),
    readSettingJson(ADS_SETTING_KEYS.tierDefaultThresholdMajor),
    readSettingJson(ADS_SETTING_KEYS.tierCategoryThresholds),
  ]);

  const enabled = typeof enabledRaw === "boolean" ? enabledRaw : true;
  const defaultThresholdMajor =
    typeof thresholdRaw === "number" && Number.isFinite(thresholdRaw) && thresholdRaw > 0
      ? Math.floor(thresholdRaw)
      : DEFAULT_TIER_THRESHOLD_MINOR / 100;

  const categoryThresholdsMajor: Record<string, number> = {};
  if (categoryRaw != null && typeof categoryRaw === "object" && !Array.isArray(categoryRaw)) {
    for (const [k, v] of Object.entries(categoryRaw as Record<string, unknown>)) {
      if (typeof v === "number" && Number.isFinite(v) && v > 0) {
        categoryThresholdsMajor[k] = Math.floor(v);
      }
    }
  }

  return {
    enabled,
    defaultThresholdMinor: defaultThresholdMajor * 100,
    categoryThresholdsMajor,
  };
}

/** Effective threshold for a product: category override → platform default. */
export function effectiveThresholdMinor(config: AdsTierConfig, categoryId?: string | null): number {
  if (categoryId && config.categoryThresholdsMajor[categoryId]) {
    return config.categoryThresholdsMajor[categoryId] * 100;
  }
  return config.defaultThresholdMinor;
}

export type PlatformPixelConfig = {
  meta?: { pixelId: string; accessToken?: string };
  tiktok?: { pixelId: string; accessToken?: string };
  ga4?: { measurementId: string; apiSecret?: string };
};

/**
 * NOMOFEE platform pixel configuration (doc 02 dual-pixel, T-P5-PIX-1).
 * Pixel IDs are public; access tokens/api secrets are server-only.
 */
export async function loadPlatformPixels(): Promise<PlatformPixelConfig> {
  const [metaId, tiktokId, ga4Id, metaToken, tiktokToken, ga4Secret] = await Promise.all([
    readSettingJson(ADS_SETTING_KEYS.platformMetaPixelId),
    readSettingJson(ADS_SETTING_KEYS.platformTiktokPixelId),
    readSettingJson(ADS_SETTING_KEYS.platformGa4MeasurementId),
    readSettingJson(ADS_SETTING_KEYS.platformMetaAccessToken),
    readSettingJson(ADS_SETTING_KEYS.platformTiktokAccessToken),
    readSettingJson(ADS_SETTING_KEYS.platformGa4ApiSecret),
  ]);

  const out: PlatformPixelConfig = {};
  if (typeof metaId === "string" && /^\d{6,}$/.test(metaId.trim())) {
    out.meta = {
      pixelId: metaId.trim(),
      accessToken: typeof metaToken === "string" && metaToken.trim() ? metaToken.trim() : undefined,
    };
  }
  if (typeof tiktokId === "string" && /^[A-Z0-9]{10,}$/i.test(tiktokId.trim())) {
    out.tiktok = {
      pixelId: tiktokId.trim(),
      accessToken: typeof tiktokToken === "string" && tiktokToken.trim() ? tiktokToken.trim() : undefined,
    };
  }
  if (typeof ga4Id === "string" && /^G-[A-Z0-9]{6,}$/i.test(ga4Id.trim())) {
    out.ga4 = {
      measurementId: ga4Id.trim(),
      apiSecret: typeof ga4Secret === "string" && ga4Secret.trim() ? ga4Secret.trim() : undefined,
    };
  }
  return out;
}
