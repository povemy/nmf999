// ============================================================================
// PLATFORM FEE — PURE CLIENT-SAFE CORE (2026-12-06 fee-infographic split).
// ----------------------------------------------------------------------------
// The progressive-fee INTEGER math (stages, raw fee, effective rate, exact
// per-tier parts) extracted VERBATIM from src/lib/platform-fee.ts into a
// module with ZERO Prisma/db imports so CLIENT components can import the
// SAME single-source-of-truth engine (seller dashboard fee explorer, admin
// simulator UIs…) without dragging the server bundle into the browser.
//
// CONTRACT: the algorithm here is a verbatim lift of the audited money-path
// code (2026-12-05 audit) — integer minor units, integer bps, round_half_up.
// platform-fee.ts re-exports these symbols, so every existing server import
// keeps working unchanged. Any change to fee math happens HERE and flows to
// both sides — there is still exactly ONE implementation.
// ============================================================================

import { divHalfUp } from "./money";

/** One progressive tier. `uptoMinor` is the CUMULATIVE upper bound of the
 *  stage in minor units (e.g. 10000 = RM100). `null` = final open-ended tier.
 *  `bps` is the INTEGER basis-point rate for the portion inside this tier
 *  (1% = 100 bps, 0.75% = 75 bps) — never a float percent. */
export type FeeStage = {
  uptoMinor: number | null;
  bps: number;
};

export type StagePart = { uptoMinor: number | null; bps: number; portionMinor: number; feeMinor: number };

/** Raw progressive fee on the eligible subtotal — Σ portion × tier bps,
 *  rounded half-up once at the end. Marginal rates: only the portion of the
 *  subtotal inside each tier is charged that tier's rate. */
export function rawProgressiveFeeMinor(subtotalMinor: number, stages: FeeStage[]): number {
  if (subtotalMinor <= 0 || stages.length === 0) return 0;
  let prev = 0;
  let accBps = 0; // Σ portion × bps  (minor-units × basis-points, exact integer)
  for (const s of stages) {
    const cap = s.uptoMinor == null ? Number.POSITIVE_INFINITY : s.uptoMinor;
    const portion = Math.max(0, Math.min(subtotalMinor, cap) - prev);
    if (portion > 0) accBps += portion * s.bps;
    if (subtotalMinor <= cap) break;
    prev = cap;
  }
  return divHalfUp(accBps, 10_000);
}

/** Effective platform-fee rate on the eligible subtotal as INTEGER basis
 *  points: round_half_up(fee × 10⁴ / subtotal). RM20/RM1 → 500 (5.00%). */
export function effectiveFeeBps(feeMinor: number, subtotalMinor: number): number {
  if (subtotalMinor <= 0) return 0;
  return divHalfUp(feeMinor * 10_000, subtotalMinor);
}

/** Effective platform-fee rate in per-mille-of-percent INTEGER units for
 *  3-decimal display: round_half_up(fee × 10⁵ / subtotal).
 *  RM600/RM6.75 → 1125 → "1.125%" (formatPermille). Pure integer math. */
export function effectiveFeePermille(feeMinor: number, subtotalMinor: number): number {
  if (subtotalMinor <= 0) return 0;
  return divHalfUp(feeMinor * 100_000, subtotalMinor);
}

/** Exact per-tier breakdown of a computed raw fee: allocates the ROUNDED
 *  raw fee across tiers proportionally to their integer weights
 *  (portion × bps), remainder to the last non-zero tier — Σ parts === raw
 *  EXACTLY (verbatim lift of the computePlatformFee allocation block). */
export function stagePartsExact(subtotalMinor: number, stages: FeeStage[], rawFeeMinor: number): StagePart[] {
  const stageParts: StagePart[] = [];
  let prev = 0;
  const parts: { portion: number; bps: number; upto: number | null }[] = [];
  for (const s of stages) {
    const cap = s.uptoMinor == null ? Number.POSITIVE_INFINITY : s.uptoMinor;
    const portion = Math.max(0, Math.min(subtotalMinor, cap) - prev);
    parts.push({ portion, bps: s.bps, upto: s.uptoMinor });
    if (subtotalMinor <= cap) break;
    prev = cap;
  }
  const nonzero = parts.filter((p) => p.portion > 0);
  const weights = nonzero.map((p) => p.portion * p.bps); // integer weights
  const totalW = weights.reduce((s, v) => s + v, 0);
  if (totalW > 0) {
    let allocated = 0;
    nonzero.forEach((p, i) => {
      const isLast = i === nonzero.length - 1;
      const part = isLast ? rawFeeMinor - allocated : divHalfUp(rawFeeMinor * weights[i], totalW);
      allocated += part;
      stageParts.push({ uptoMinor: p.upto, bps: p.bps, portionMinor: p.portion, feeMinor: part });
    });
  }
  return stageParts;
}
