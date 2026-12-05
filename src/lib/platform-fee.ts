// ============================================================================
// PROGRESSIVE PLATFORM FEE ENGINE — 2026-12-05 business-model refactor.
// ----------------------------------------------------------------------------
// THE single authoritative pricing engine for NOMOFEE's launch model:
//
//   Stage 1: first RM100 of the eligible seller-order subtotal @ 2.00%
//   Stage 2: next RM400 (RM100.01–RM500)               @ 1.00%
//   Stage 3: everything above RM500                    @ 0.75%
//   Minimum: RM1.00 per successful SELLER ORDER (once, never per line)
//   Campaign: an active eligible FeeCampaign may CAP the fee (RM1 Days).
//
// PRINCIPLES (non-negotiable, from the master implementation prompt):
//   • The fee is calculated on EACH seller order independently — never on
//     daily/weekly/monthly/lifetime accumulated sales.
//   • Only the PORTION of the subtotal inside a tier is charged that tier's
//     rate (marginal rates — the fee never jumps at a threshold).
//   • Multiple products from the same seller in ONE seller order share the
//     single minimum fee (order-level calculation, then per-line allocation).
//   • PSP processing charges are a SEPARATE seller-borne cost — never mixed
//     with platform fee revenue (separate ledger account, separate display).
//   • Backend is the source of truth: checkout, admin simulator, seller
//     pricing preview and reporting ALL call the functions in this module.
//   • Pricing is VERSIONED (PlatformFeeConfig). Orders freeze the config
//     version + full calculation in their snapshots; historical records are
//     never recomputed.
//
// Integration contract with lib/commission.ts: when an active PlatformFeeConfig
// exists, `computeOrderCommissions` computes the order-level progressive fee
// via this module and allocates it across items (proportional to eligible
// base, remainder to the largest line). The Option B invariant
//   Σ sellerNet + Σ commission + Σ affiliatePool === order total
// is PRESERVED UNCHANGED (PSP charges are settled in the ledger, not in item
// snapshots). Fee holidays still force a full 0% waiver (min fee skipped).
// ============================================================================

import { db } from "./db";
import { divHalfUp } from "./money";
import { toJson } from "./json";

// ----------------------------------------------------------------------------
// Types
// ----------------------------------------------------------------------------

/** One progressive tier. `uptoMinor` is the CUMULATIVE upper bound of the
 *  stage in minor units (e.g. 10000 = RM100). `null` = final open-ended tier. */
export type FeeStage = {
  uptoMinor: number | null;
  /** Percentage for the portion inside this tier, e.g. 2, 1, 0.75. */
  percent: number;
};

export type PlatformFeeConfigDTO = {
  id: string;
  version: number;
  name: string;
  stages: FeeStage[];
  minFeeMinor: number;
  isActive: boolean;
  effectiveFrom: Date;
  effectiveTo: Date | null;
};

export type FeeCampaignDTO = {
  id: string;
  name: string;
  description: string | null;
  startsAt: Date;
  endsAt: Date;
  feeCapMinor: number;
  sellerGroup: string;
  sellerIds: string[];
  categoryIds: string[];
};

export type PlatformFeeResult = {
  /** Final platform fee for the seller order (minor units). */
  feeMinor: number;
  /** Fee BEFORE any campaign cap (i.e. standard progressive fee incl. min). */
  standardFeeMinor: number;
  /** True when the RM1 minimum lifted the raw progressive calculation. */
  minApplied: boolean;
  /** True when an active campaign capped the fee below the standard fee. */
  campaignApplied: boolean;
  /** Standard fee − final fee (the promotional discount granted). */
  campaignSavingsMinor: number;
  campaignId: string | null;
  campaignName: string | null;
  /** Per-tier contribution breakdown (minor units, parts sum EXACTLY to raw). */
  stageParts: { uptoMinor: number | null; percent: number; portionMinor: number; feeMinor: number }[];
  /** Effective fee rate on the eligible subtotal (percent, e.g. 5 → 5.00%). */
  effectivePercent: number;
};

export const DEFAULT_LAUNCH_STAGES: FeeStage[] = [
  { uptoMinor: 10_000, percent: 2 },
  { uptoMinor: 50_000, percent: 1 },
  { uptoMinor: null, percent: 0.75 },
];

export const DEFAULT_MIN_FEE_MINOR = 100; // RM 1.00

// ----------------------------------------------------------------------------
// Config loading (60 s cache — same TTL family as seller-terms / settings)
// ----------------------------------------------------------------------------

let configCache: { at: number; value: PlatformFeeConfigDTO | null } | null = null;
const CONFIG_CACHE_TTL_MS = 60_000;

function parseStages(stagesJson: string): FeeStage[] {
  try {
    const raw = JSON.parse(stagesJson) as FeeStage[];
    if (!Array.isArray(raw) || raw.length === 0) return DEFAULT_LAUNCH_STAGES;
    return raw
      .map((s) => ({ uptoMinor: s.uptoMinor == null ? null : Math.max(0, Math.floor(s.uptoMinor)), percent: Number(s.percent) }))
      .filter((s) => Number.isFinite(s.percent) && s.percent >= 0 && s.percent <= 100)
      .sort((a, b) => {
        if (a.uptoMinor == null) return 1;
        if (b.uptoMinor == null) return -1;
        return a.uptoMinor - b.uptoMinor;
      });
  } catch {
    return DEFAULT_LAUNCH_STAGES;
  }
}

/** The active progressive pricing config, or null when the platform is still
 *  running on the legacy percent/fixed CommissionSetting model (rollback path
 *  + historical compatibility). At most one row is active by admin contract. */
export async function getActivePlatformFeeConfig(): Promise<PlatformFeeConfigDTO | null> {
  const now = Date.now();
  if (configCache && now - configCache.at < CONFIG_CACHE_TTL_MS) return configCache.value;
  const row = await db.platformFeeConfig.findFirst({
    where: { isActive: true },
    orderBy: { version: "desc" },
  });
  const value: PlatformFeeConfigDTO | null = row
    ? {
        id: row.id,
        version: row.version,
        name: row.name,
        stages: parseStages(row.stagesJson),
        minFeeMinor: Math.max(0, row.minFeeMinor),
        isActive: true,
        effectiveFrom: row.effectiveFrom,
        effectiveTo: row.effectiveTo,
      }
    : null;
  configCache = { at: now, value };
  return value;
}

/** Invalidate the config cache (admin activation / deactivation). */
export function invalidatePlatformFeeConfigCache(): void {
  configCache = null;
}

// ----------------------------------------------------------------------------
// Pure progressive calculation
// ----------------------------------------------------------------------------

/** Raw progressive fee (BEFORE minimum and campaign) for an eligible subtotal.
 *  Marginal-tier math in integer minor units: each tier's portion × rate is
 *  accumulated in "minor × basis-points" then divided once by 10⁴ with
 *  half-up rounding — the final fee is rounded exactly once, consistently. */
export function rawProgressiveFeeMinor(subtotalMinor: number, stages: FeeStage[]): number {
  if (subtotalMinor <= 0 || stages.length === 0) return 0;
  let prev = 0;
  let accBps = 0; // Σ portion × bps  (minor-units × basis-points)
  for (const s of stages) {
    const cap = s.uptoMinor == null ? Number.POSITIVE_INFINITY : s.uptoMinor;
    const portion = Math.max(0, Math.min(subtotalMinor, cap) - prev);
    if (portion > 0) accBps += portion * Math.round(s.percent * 100);
    if (subtotalMinor <= cap) break;
    prev = cap;
  }
  return divHalfUp(accBps, 10_000);
}

/** Effective platform-fee percentage on the eligible subtotal (1 d.p. is
 *  caller's choice; we return full precision — display formats it). */
export function effectiveFeePercent(feeMinor: number, subtotalMinor: number): number {
  if (subtotalMinor <= 0) return 0;
  return (feeMinor / subtotalMinor) * 100;
}

/** Full platform-fee computation for one seller order.
 *  Order of operations: raw progressive → minimum → campaign cap.
 *  DEFENSIVE WINDOW GUARD: a campaign outside its [startsAt, endsAt) window
 *  is ignored — the DB resolver (getActiveFeeCampaign) pre-filters, but the
 *  pure engine re-validates so a stale/incorrectly-resolved campaign can
 *  never cap a fee (defence in depth for the money path). */
export function computePlatformFee(input: {
  subtotalMinor: number;
  config: PlatformFeeConfigDTO;
  campaign?: FeeCampaignDTO | null;
  now?: Date;
}): PlatformFeeResult {
  const now = input.now ?? new Date();
  const campaignActive =
    !!input.campaign && input.campaign.startsAt <= now && input.campaign.endsAt > now ? input.campaign : null;
  const stages = input.config.stages;
  const raw = rawProgressiveFeeMinor(input.subtotalMinor, stages);

  // stage parts (for breakdown display — sum EXACTLY to raw)
  const stageParts: PlatformFeeResult["stageParts"] = [];
  let prev = 0;
  let accBps = 0;
  const parts: { portion: number; bps: number; upto: number | null; percent: number }[] = [];
  for (const s of stages) {
    const cap = s.uptoMinor == null ? Number.POSITIVE_INFINITY : s.uptoMinor;
    const portion = Math.max(0, Math.min(input.subtotalMinor, cap) - prev);
    const bps = Math.round(s.percent * 100);
    parts.push({ portion, bps, upto: s.uptoMinor, percent: s.percent });
    accBps += portion * bps;
    if (input.subtotalMinor <= cap) break;
    prev = cap;
  }
  // exact parts: allocate the rounded raw fee across tiers proportionally,
  // remainder to the first non-zero tier (keeps Σ parts === raw exactly).
  {
    const nonzero = parts.filter((p) => p.portion > 0);
    const weights = nonzero.map((p) => p.portion * p.bps);
    const totalW = weights.reduce((s, v) => s + v, 0);
    if (totalW > 0) {
      let allocated = 0;
      nonzero.forEach((p, i) => {
        const isLast = i === nonzero.length - 1;
        const part = isLast ? raw - allocated : divHalfUp(raw * weights[i], totalW);
        allocated += part;
        stageParts.push({ uptoMinor: p.upto, percent: p.percent, portionMinor: p.portion, feeMinor: part });
      });
    }
  }

  // minimum platform fee — once per seller order
  const minApplied = raw < input.config.minFeeMinor && input.subtotalMinor > 0;
  const standardFee = Math.max(input.config.minFeeMinor, raw);

  // promotional campaign cap (e.g. RM1 Days) — NEVER below the campaign cap
  const cap = campaignActive?.feeCapMinor;
  const campaignApplied = cap != null && cap < standardFee;
  const feeMinor = campaignApplied ? cap! : standardFee;

  return {
    feeMinor,
    standardFeeMinor: standardFee,
    minApplied,
    campaignApplied,
    campaignSavingsMinor: campaignApplied ? standardFee - cap! : 0,
    campaignId: campaignApplied ? campaignActive!.id : null,
    campaignName: campaignApplied ? campaignActive!.name : null,
    stageParts,
    effectivePercent: effectiveFeePercent(feeMinor, input.subtotalMinor),
  };
}

// ----------------------------------------------------------------------------
// Campaign resolution
// ----------------------------------------------------------------------------

function parseIdList(json: string): string[] {
  try {
    const arr = JSON.parse(json || "[]");
    return Array.isArray(arr) ? arr.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/** The active, time-eligible FeeCampaign for a seller order (or null).
 *  Matching: isActive AND startsAt ≤ now < endsAt (UTC instants — the admin
 *  UI creates rows from Asia/Kuala_Lumpur local times; storage is exact
 *  instants so expiry is deterministic regardless of server timezone).
 *  Eligibility: sellerGroup "all" OR seller listed; category filter (when
 *  set) matches when ANY item category of the order is included. */
export async function getActiveFeeCampaign(input: {
  sellerId: string;
  categoryIds?: (string | null | undefined)[];
  now?: Date;
}): Promise<FeeCampaignDTO | null> {
  const now = input.now ?? new Date();
  const rows = await db.feeCampaign.findMany({
    where: { isActive: true, startsAt: { lte: now }, endsAt: { gt: now } },
    orderBy: { startsAt: "desc" },
    take: 5,
  });
  const categoryIds = (input.categoryIds ?? []).filter((c): c is string => typeof c === "string" && c.length > 0);
  for (const row of rows) {
    const sellerIds = parseIdList(row.sellerIdsJson);
    const eligibleSeller = row.sellerGroup !== "sellers" || sellerIds.includes(input.sellerId);
    if (!eligibleSeller) continue;
    const cats = parseIdList(row.categoryIdsJson);
    const eligibleCategory = cats.length === 0 || categoryIds.some((c) => cats.includes(c));
    if (!eligibleCategory) continue;
    return {
      id: row.id,
      name: row.name,
      description: row.description,
      startsAt: row.startsAt,
      endsAt: row.endsAt,
      feeCapMinor: row.feeCapMinor,
      sellerGroup: row.sellerGroup,
      sellerIds,
      categoryIds: cats,
    };
  }
  return null;
}

/** Best current campaign for a seller (store-level visibility — pricing
 *  preview banner / seller dashboard), ignoring category specifics. */
export async function getActiveFeeCampaignForSeller(sellerId: string, now?: Date): Promise<FeeCampaignDTO | null> {
  return getActiveFeeCampaign({ sellerId, now });
}

// ----------------------------------------------------------------------------
// PSP cost separation (estimates — display only; actuals come from provider)
// ----------------------------------------------------------------------------

/** Admin-configured estimated PSP rates per payment method. NEVER invented by
 *  the platform: an empty schedule means "no reliable provider pricing data"
 *  and every estimate display must degrade to an explanatory note. */
export type PspFeeEstimates = {
  /** method key (from lib/payment-methods.ts) → { percent, fixedMinor } */
  methods: Record<string, { percent: number; fixedMinor: number }>;
  /** Optional default estimate when method unknown/not selected. */
  default?: { percent: number; fixedMinor: number } | null;
  note?: string;
};

export const PSP_FEE_ESTIMATES_SETTING_KEY = "psp.fee_estimates";

export async function getPspFeeEstimates(): Promise<PspFeeEstimates> {
  const row = await db.setting.findUnique({ where: { key: PSP_FEE_ESTIMATES_SETTING_KEY } });
  if (!row) return { methods: {}, default: null };
  try {
    const parsed = JSON.parse(row.valueJson) as PspFeeEstimates;
    return { methods: parsed.methods ?? {}, default: parsed.default ?? null, note: parsed.note };
  } catch {
    return { methods: {}, default: null };
  }
}

export async function savePspFeeEstimates(estimates: PspFeeEstimates): Promise<void> {
  await db.setting.upsert({
    where: { key: PSP_FEE_ESTIMATES_SETTING_KEY },
    create: { key: PSP_FEE_ESTIMATES_SETTING_KEY, valueJson: toJson(estimates) },
    update: { valueJson: toJson(estimates) },
  });
}

/** Estimated PSP charge for a given amount. Returns null when no reliable
 *  estimate exists (no schedule configured) — callers MUST then show the
 *  "separately calculated" note instead of any number. */
export function estimatePspFeeMinor(
  amountMinor: number,
  schedule: PspFeeEstimates,
  methodKey?: string | null
): number | null {
  const rule = (methodKey && schedule.methods[methodKey]) || schedule.default || null;
  if (!rule) return null;
  const percentPart = divHalfUp(amountMinor * Math.round(rule.percent * 100), 10_000);
  return percentPart + rule.fixedMinor;
}

// ----------------------------------------------------------------------------
// Seller pricing preview (single source of truth for the seller UI panel)
// ----------------------------------------------------------------------------

export type PricingPreview = {
  /** Seller-order subtotal used for the estimate (price × qty). */
  orderSubtotalMinor: number;
  /** Progressive stage breakdown of the STANDARD fee. */
  stages: PlatformFeeResult["stageParts"];
  /** Raw progressive fee before minimum (RM amount for transparency). */
  rawFeeMinor: number;
  minFeeMinor: number;
  minApplied: boolean;
  /** Final NOMOFEE platform fee for this order estimate. */
  platformFeeMinor: number;
  /** Effective NOMOFEE platform rate on the subtotal (percent). */
  effectivePercent: number;
  /** Active campaign info (null when none). */
  campaign: { id: string; name: string; description: string | null; feeCapMinor: number; savingsMinor: number; endsAt: string } | null;
  /** Standard fee that would apply without the campaign (for "you save" copy). */
  standardFeeMinor: number;
  /** PSP estimate — null when no reliable provider pricing is configured. */
  pspEstimateMinor: number | null;
  pspEstimateAvailable: boolean;
  pspNote: string;
  /** Estimated seller proceeds BEFORE PSP charges (subtotal − platform fee). */
  sellerProceedsBeforePspMinor: number;
  /** Estimated seller proceeds AFTER estimated PSP charges (null ⇒ no estimate). */
  sellerProceedsAfterPspMinor: number | null;
  feeConfigVersion: number | null;
  /** True when the platform still runs legacy percent pricing (preview falls back). */
  legacyMode: boolean;
};

export async function buildPricingPreview(input: {
  priceMinor: number;
  qty: number;
  sellerId: string;
  now?: Date;
}): Promise<PricingPreview> {
  const qty = Math.max(1, Math.floor(input.qty));
  const subtotal = Math.max(0, Math.floor(input.priceMinor)) * qty;
  const now = input.now ?? new Date();

  const config = await getActivePlatformFeeConfig();
  const estimates = await getPspFeeEstimates();

  if (!config) {
    // Legacy percent pricing still active — the preview reports the honest
    // fallback (no progressive numbers) so the UI never shows invented math.
    const pspEstimateMinor = estimatePspFeeMinor(subtotal, estimates, null);
    return {
      orderSubtotalMinor: subtotal,
      stages: [],
      rawFeeMinor: 0,
      minFeeMinor: 0,
      minApplied: false,
      platformFeeMinor: 0,
      effectivePercent: 0,
      campaign: null,
      standardFeeMinor: 0,
      pspEstimateMinor,
      pspEstimateAvailable: pspEstimateMinor != null,
      pspNote: PSP_NOTE_NO_SCHEDULE,
      sellerProceedsBeforePspMinor: subtotal,
      sellerProceedsAfterPspMinor: pspEstimateMinor != null ? subtotal - pspEstimateMinor : null,
      feeConfigVersion: null,
      legacyMode: true,
    };
  }

  const campaign = await getActiveFeeCampaignForSeller(input.sellerId, now);
  const fee = computePlatformFee({ subtotalMinor: subtotal, config, campaign, now });
  const pspEstimateMinor = estimatePspFeeMinor(subtotal, estimates, null);
  const proceedsBeforePsp = Math.max(0, subtotal - fee.feeMinor);

  return {
    orderSubtotalMinor: subtotal,
    stages: fee.stageParts,
    rawFeeMinor: fee.stageParts.reduce((s, p) => s + p.feeMinor, 0),
    minFeeMinor: config.minFeeMinor,
    minApplied: fee.minApplied,
    platformFeeMinor: fee.feeMinor,
    effectivePercent: fee.effectivePercent,
    campaign:
      fee.campaignApplied && campaign
        ? {
            id: campaign.id,
            name: campaign.name,
            description: campaign.description,
            feeCapMinor: campaign.feeCapMinor,
            savingsMinor: fee.campaignSavingsMinor,
            endsAt: campaign.endsAt.toISOString(),
          }
        : null,
    standardFeeMinor: fee.standardFeeMinor,
    pspEstimateMinor,
    pspEstimateAvailable: pspEstimateMinor != null,
    pspNote: estimates.methods && (Object.keys(estimates.methods).length > 0 || estimates.default) ? PSP_NOTE_ESTIMATE : PSP_NOTE_NO_SCHEDULE,
    sellerProceedsBeforePspMinor: proceedsBeforePsp,
    sellerProceedsAfterPspMinor: pspEstimateMinor != null ? Math.max(0, proceedsBeforePsp - pspEstimateMinor) : null,
    feeConfigVersion: config.version,
    legacyMode: false,
  };
}

export const PSP_NOTE_NO_SCHEDULE =
  "Payment processing is charged separately by your payment provider. Final processing costs depend on the payment method and are deducted from your settlement.";
export const PSP_NOTE_ESTIMATE =
  "Estimated processing charge only — your ACTUAL processing cost is confirmed by the payment provider and may differ. Processing charges are separate from the NOMOFEE platform fee.";

/** Human phrase for terms display ("2% on first RM100, 1% next RM400, 0.75% above — min RM1 per order"). */
export function platformFeePhrase(config: PlatformFeeConfigDTO | null): string {
  if (!config) return "";
  const parts = config.stages.map((s, i) => {
    const rate = `${s.percent}%`;
    if (i === 0) return `${rate} on the first RM${(s.uptoMinor! / 100).toFixed(0)}`;
    if (s.uptoMinor == null) return `${rate} above RM${(config.stages[i - 1].uptoMinor! / 100).toFixed(0)}`;
    return `${rate} on the next RM${((s.uptoMinor - (config.stages[i - 1].uptoMinor ?? 0)) / 100).toFixed(0)}`;
  });
  return `${parts.join(", ")} — minimum RM${(config.minFeeMinor / 100).toFixed(2)} per order`;
}

// ----------------------------------------------------------------------------
// Validation (admin API)
// ----------------------------------------------------------------------------

export function validateStages(stages: FeeStage[]): { ok: boolean; error?: string } {
  if (!Array.isArray(stages) || stages.length === 0) return { ok: false, error: "At least one pricing stage is required" };
  let prev = 0;
  for (let i = 0; i < stages.length; i++) {
    const s = stages[i];
    if (!Number.isFinite(s.percent) || s.percent < 0 || s.percent > 100) return { ok: false, error: `Stage ${i + 1}: percent must be 0–100` };
    const isLast = i === stages.length - 1;
    if (isLast) {
      if (s.uptoMinor != null) return { ok: false, error: "The final stage must be open-ended (no upper bound)" };
    } else {
      if (s.uptoMinor == null) return { ok: false, error: "Only the final stage may be open-ended" };
      if (!Number.isInteger(s.uptoMinor) || s.uptoMinor <= prev) return { ok: false, error: `Stage ${i + 1}: cumulative upper bound must be an increasing amount` };
      prev = s.uptoMinor;
    }
  }
  if (stages[0].uptoMinor != null && stages[0].uptoMinor <= 0) return { ok: false, error: "The first stage must start above RM0" };
  return { ok: true };
}
