// ============================================================================
// AD-RETARGETING — Ad-tier engine + break-even calculator math (decision D14:
// tiers are PRICE-ONLY by default; COGS is NEVER stored — it is an optional
// input to the vendor break-even calculator only).
//
// Pure & browser-safe: imported by the Growth & Ads calculator (client) and
// the server routes alike. No Prisma, no server-only imports. Money is Int
// minor units (MYR sen) throughout, matching platform conventions.
// ============================================================================

export type AdTier = "A" | "B";

/** Built-in default threshold: RM 30.00 (Settings can override — config.ts). */
export const DEFAULT_TIER_THRESHOLD_MINOR = 3000;

/**
 * Tier classification (price-only, D14).
 *   Tier A — price ≥ threshold → eligible for PAID campaigns.
 *   Tier B — below threshold → free channels only (email/push/in-site);
 *            enforced via feed `custom_label_0`, never by hiding products.
 */
export function tierForPrice(priceMinor: number, thresholdMinor: number): AdTier {
  if (!Number.isFinite(priceMinor) || !Number.isFinite(thresholdMinor)) return "B";
  return priceMinor >= thresholdMinor ? "A" : "B";
}

/** Feed label form (doc 03 §4–5): `custom_label_0` = "tier-a" | "tier-b". */
export function tierLabel(tier: AdTier): "tier-a" | "tier-b" {
  return tier === "A" ? "tier-a" : "tier-b";
}

/** Human one-liner for UI chips. */
export function tierDescription(tier: AdTier): string {
  return tier === "A"
    ? "Ad-ready: price at or above the platform threshold — eligible for paid retargeting campaigns."
    : "Free channels only: below the price threshold — retarget via email, push and in-site placements.";
}

// ——— Break-even calculator (doc 03 §2 illustrative math; COGS optional D14) —

export type BreakEvenInputs = {
  /** Listing price, minor units. */
  priceMinor: number;
  /** Platform/seller commission, whole percent (e.g. 2 = 2%). */
  commissionPct: number;
  /** Cost per 1000 impressions, RM (major units). */
  cpm: number;
  /** Click-through rate, whole percent (e.g. 2 = 2%). */
  ctr: number;
  /** Post-click conversion rate, whole percent (e.g. 2.5 = 2.5%). */
  cvr: number;
  /** OPTIONAL cost of goods, minor units (D14 — never stored, calculator-only). */
  cogsMinor?: number | null;
};

export type BreakEvenResult = {
  /** Ad spend per sale = (CPM/1000) × (1/CTR) × (1/CVR), minor units. */
  adCostPerSaleMinor: number;
  commissionMinor: number;
  /** price − commission (− COGS when provided). */
  netProceedsMinor: number;
  /** netProceeds − adCostPerSale. Negative = loses money per sale at these assumptions. */
  marginMinor: number;
  /** Max affordable cost per sale (= netProceeds). Compare against adCostPerSale. */
  breakEvenCpaMinor: number;
  /** Price at which margin = 0 given COGS + ad cost (null when COGS not provided). */
  breakEvenPriceMinor: number | null;
  verdict: "ad_ready" | "not_ready";
};

export function computeBreakEven(input: BreakEvenInputs): BreakEvenResult {
  const { priceMinor, commissionPct, cpm, ctr, cvr, cogsMinor } = input;
  const safeCtr = ctr > 0 ? ctr : 0.0001;
  const safeCvr = cvr > 0 ? cvr : 0.0001;
  const safeCpm = cpm >= 0 ? cpm : 0;

  // Major-unit math, then back to minor — matches how ad platforms price CPM.
  const adCostPerSaleMajor = (safeCpm / 1000) / (safeCtr / 100) / (safeCvr / 100);
  const adCostPerSaleMinor = Math.round(adCostPerSaleMajor * 100);

  const commissionMinor = Math.round((priceMinor * (Number.isFinite(commissionPct) ? commissionPct : 0)) / 100);
  const cogs = cogsMinor != null && Number.isFinite(cogsMinor) && cogsMinor > 0 ? Math.round(cogsMinor) : 0;
  const netProceedsMinor = priceMinor - commissionMinor - cogs;
  const marginMinor = netProceedsMinor - adCostPerSaleMinor;

  const breakEvenPriceMinor =
    cogs > 0
      ? Math.ceil((cogs + adCostPerSaleMinor) / (1 - (Number.isFinite(commissionPct) ? commissionPct : 0) / 100))
      : null;

  return {
    adCostPerSaleMinor,
    commissionMinor,
    netProceedsMinor,
    marginMinor,
    breakEvenCpaMinor: netProceedsMinor,
    breakEvenPriceMinor,
    verdict: marginMinor > 0 ? "ad_ready" : "not_ready",
  };
}

/** Default calculator assumptions (editable in the UI). */
export const DEFAULT_CALCULATOR_ASSUMPTIONS = {
  cpm: 6,
  ctr: 2,
  cvr: 2.5,
} as const;
