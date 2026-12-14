// ============================================================================
// SETTLEMENT POLICY — payment-routing hardening Phase 5 (spec §1.1)
// ============================================================================
// NOMOFEE's three explicit, configurable settlement modes. The architecture
// SUPPORTS all three; the OPERATING mode is a business decision recorded in
// Setting `settlement.policy.mode` (default "platform_managed" — the current
// rails: T1 hold → wallet maturity → platform-managed payout pipeline):
//
//   MODE A "psp_split"        — Standard PSP split settlement (intended
//   production default once the Curlec Route merchant agreement + seller
//   onboarding exist): the PSP settles sellers externally; T7
//   postProviderSellerSettlement mirrors CONFIRMED provider transfer evidence
//   and — by debiting SELLER:PAYABLE — removes the same entitlement from the
//   internally withdrawable balance (anti-double-payment by construction).
//
//   MODE B "delivery_gated"   — Delivery-gated seller transfer (sandbox /
//   selected arrangements): T1 credits carry hold sentinels; release happens
//   on collection/delivery anchors (collection-release.ts) with the
//   /api/cron/settlement-maturity worker as the maturity backstop.
//
//   MODE C "platform_managed" — Platform-managed payout: entitlement
//   matures in the wallet; withdrawals run the /api/store/payouts request →
//   admin approve (T3) → mark-paid (T4) pipeline.
//
// The mode is SNAPSHOTTED onto each Order at capture time (frozen per order —
// an order never mixes modes, so a provider-settled entitlement can never
// ALSO become freely withdrawable internally).
// ============================================================================

import { db } from "@/lib/db";
import { parseJson } from "@/lib/json";

export const SETTLEMENT_MODE_SETTING_KEY = "settlement.policy.mode";
export const SETTLEMENT_DISPUTE_WINDOW_DAYS_KEY = "settlement.dispute_window_days";

export type SettlementMode = "psp_split" | "delivery_gated" | "platform_managed";

export const SETTLEMENT_MODES: SettlementMode[] = ["psp_split", "delivery_gated", "platform_managed"];

/** The operating settlement mode (Setting read; default platform_managed). */
export async function resolveSettlementMode(): Promise<SettlementMode> {
  const row = await db.setting.findUnique({ where: { key: SETTLEMENT_MODE_SETTING_KEY } });
  const v = parseJson<string>(row?.valueJson, "");
  return (SETTLEMENT_MODES as string[]).includes(v) ? (v as SettlementMode) : "platform_managed";
}

/** Delivery-gated dispute window (days after verified delivery before the
 *  maturity worker may release; default 3 — mirrors the after-sales SLA). */
export async function settlementDisputeWindowDays(): Promise<number> {
  const row = await db.setting.findUnique({ where: { key: SETTLEMENT_DISPUTE_WINDOW_DAYS_KEY } });
  const v = parseJson<number>(row?.valueJson, 3);
  return Number.isFinite(v) && v >= 0 && v <= 60 ? Math.floor(v) : 3;
}

/** Stamp the active mode onto every order of a payment group at capture time
 *  (inside the caller's transaction — the snapshot is frozen with the money). */
export async function stampSettlementModeForGroup(
  paymentGroupId: string,
  mode: SettlementMode,
  tx: { order: { updateMany: (args: { where: { paymentGroupId: string }; data: Record<string, unknown> }) => Promise<unknown> } }
): Promise<void> {
  await tx.order.updateMany({ where: { paymentGroupId }, data: { settlementMode: mode } });
}

// ---------------------------------------------------------------------------
// RM108.00 baseline reconciliation fixture (spec §4.5/§13 PHASE 1)
// ---------------------------------------------------------------------------
// Pure, provider-independent arithmetic check used by the finint business
// pillar and the smoke suite: the locked order snapshot must reconcile with
// NO unexplained residual:
//     item_subtotal_sen − discount + quoted_shipping = total_payable
//     seller_net_sen + platform_fee_sen + gateway_fee_sen = total_payable
// (Per-seller legs for a single-seller checkout; multi-seller groups
// reconcile per order under the same identities.)

export type CheckoutSnapshotReconciliation = {
  ok: boolean;
  problems: string[];
  itemSubtotalMinor: number;
  discountMinor: number;
  quotedShippingMinor: number;
  totalPayableMinor: number;
  sellerNetMinor: number;
  platformFeeMinor: number;
  gatewayFeeMinor: number;
};

export function reconcileCheckoutSnapshot(input: {
  itemSubtotalMinor: number;
  discountMinor: number;
  quotedShippingMinor: number;
  totalPayableMinor: number;
  sellerNetMinor: number;
  platformFeeMinor: number;
  gatewayFeeMinor: number;
  /** THREE-WAY ALLOCATION (2026-12-14): the buyer-funded shipping credit split
   *  into PLATFORM:SHIPPING_RESERVE at T1. When provided, the identity becomes
   *  seller + commission + shippingReserve + gatewayFee === total (spec §2.1);
   *  omitted/0 keeps the legacy Option-B identity (shipping inside sellerNet). */
  shippingReserveMinor?: number;
}): CheckoutSnapshotReconciliation {
  const problems: string[] = [];
  const gross = input.itemSubtotalMinor - input.discountMinor + input.quotedShippingMinor;
  if (gross !== input.totalPayableMinor) {
    problems.push(`gross (${input.itemSubtotalMinor} - ${input.discountMinor} + ${input.quotedShippingMinor} = ${gross}) does not equal total payable ${input.totalPayableMinor}`);
  }
  const shippingReserveMinor = Math.max(0, input.shippingReserveMinor ?? 0);
  const allocation = input.sellerNetMinor + input.platformFeeMinor + input.gatewayFeeMinor + shippingReserveMinor;
  if (allocation !== input.totalPayableMinor) {
    problems.push(`allocation (seller ${input.sellerNetMinor} + fee ${input.platformFeeMinor} + gateway ${input.gatewayFeeMinor}${shippingReserveMinor > 0 ? ` + reserve ${shippingReserveMinor}` : ""} = ${allocation}) does not equal total payable ${input.totalPayableMinor}`);
  }
  for (const [label, v] of Object.entries({
    itemSubtotal: input.itemSubtotalMinor,
    discount: input.discountMinor,
    shipping: input.quotedShippingMinor,
    total: input.totalPayableMinor,
    sellerNet: input.sellerNetMinor,
    platformFee: input.platformFeeMinor,
    gatewayFee: input.gatewayFeeMinor,
  })) {
    if (!Number.isSafeInteger(v) || v < 0) problems.push(`${label} is not a safe non-negative integer (${v})`);
  }
  return { ok: problems.length === 0, problems, ...input };
}
