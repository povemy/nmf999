// ============================================================================
// SHIPPING POLICY + COST RECONCILIATION — payment-routing hardening Phase 4
// ============================================================================
// Explicit, configurable fee-bearer policies (spec §4.3/§6.4) and the
// actual-vs-quoted cost reconciliation engine that posts the T-EP ledger
// recipes. NOTHING here is silently classified as platform revenue:
//   • shipping.charge_provider  — "mock" (default; legacy behaviour: the mock
//     courier is free, NO shipping postings) | "easyparcel" (master-account
//     booking: T-EP1..4 reconciliation posts per shipment)
//   • shipping.unused_policy   — "seller_credit" (default) | "platform_retain"
//     (explicit operator decision; posts to REVENUE_ADJUST — never silent)
//   • shipping.shortfall_bearer — "seller" (default) | "platform"
// Reconciliation invariants per shipment: T-EP1(quoted) + T-EP3(shortfall) −
// T-EP2(unused) − T-EP4(actual) nets the SHIPPING_CLEARING balance to ZERO.
// ============================================================================

import { db } from "@/lib/db";
import { parseJson } from "@/lib/json";
import {
  postShippingCharge,
  postShippingDiffReturn,
  postShippingSettlement,
  postShippingShortfall,
} from "@/lib/ledger";

export const SHIPPING_POLICY_KEYS = {
  chargeProvider: "shipping.charge_provider",
  unusedPolicy: "shipping.unused_policy",
  shortfallBearer: "shipping.shortfall_bearer",
  pickupPostcode: "easyparcel.pickup_postcode",
} as const;

export type ShippingChargeProvider = "mock" | "easyparcel";
export type ShippingUnusedPolicy = "seller_credit" | "platform_retain";
export type ShippingShortfallBearer = "seller" | "platform";

async function readSetting<T>(key: string, fallback: T): Promise<T> {
  const row = await db.setting.findUnique({ where: { key } });
  return parseJson<T>(row?.valueJson, fallback);
}

export async function shippingChargeProvider(): Promise<ShippingChargeProvider> {
  const v = await readSetting<string>(SHIPPING_POLICY_KEYS.chargeProvider, "mock");
  return v === "easyparcel" ? "easyparcel" : "mock";
}

export async function shippingUnusedPolicy(): Promise<ShippingUnusedPolicy> {
  const v = await readSetting<string>(SHIPPING_POLICY_KEYS.unusedPolicy, "seller_credit");
  return v === "platform_retain" ? "platform_retain" : "seller_credit";
}

export async function shippingShortfallBearer(): Promise<ShippingShortfallBearer> {
  const v = await readSetting<string>(SHIPPING_POLICY_KEYS.shortfallBearer, "seller");
  return v === "platform" ? "platform" : "seller";
}

/** Master-account pickup postcode fallback (per-seller Store.pickupPostcode wins). */
export async function platformPickupPostcode(): Promise<string> {
  const v = await readSetting<string>(SHIPPING_POLICY_KEYS.pickupPostcode, "50000");
  return /^\d{5}$/.test(v) ? v : "50000";
}

// ---------------------------------------------------------------------------
// Actual-cost reconciliation (spec §6.4 CASE 1 / CASE 2)
// ---------------------------------------------------------------------------

export type ReconcileShippingCostResult = {
  quotedMinor: number;
  actualMinor: number;
  diffMinor: number;
  postings: string[]; // recipe names posted, in order
};

/**
 * Post the complete actual-cost reconciliation for ONE shipment, idempotently
 * (every recipe dedups per shipmentId; a re-run replays to zero new lines).
 *
 *  quoted = actual : T-EP1(quoted) + T-EP4(actual) — clearing nets zero.
 *  actual < quoted : + T-EP2(quoted−actual) returns the unused amount to the
 *                    seller (default policy) — NEVER platform revenue.
 *  actual > quoted : + T-EP3(actual−quoted) collects the shortfall from the
 *                    seller (default bearer) — a legitimate receivable record,
 *                    never an artificial wallet top-up, never silently absorbed.
 */
export async function reconcileShippingCost(input: {
  shipmentId: string;
  orderNumber: string;
  walletId: string;
  quotedMinor: number;
  actualMinor: number;
  unusedPolicy?: ShippingUnusedPolicy;
  shortfallBearer?: ShippingShortfallBearer;
  tx?: import("@prisma/client").Prisma.TransactionClient;
}): Promise<ReconcileShippingCostResult> {
  const { shipmentId, orderNumber, walletId, quotedMinor, actualMinor } = input;
  if (quotedMinor <= 0) throw new Error("quotedMinor must be positive");
  if (actualMinor < 0 || !Number.isSafeInteger(actualMinor)) throw new Error("actualMinor must be a safe non-negative integer");

  const postings: string[] = [];
  // T-EP1 — consume the quoted shipping reserve into restricted clearing.
  await postShippingCharge({ shipmentId, orderNumber, walletId, amountMinor: quotedMinor, tx: input.tx, refreshCache: false });
  postings.push("T-EP1 shipping_charge");

  if (actualMinor > 0) {
    // T-EP4 — the actual courier charge paid from the master account.
    await postShippingSettlement({ shipmentId, orderNumber, amountMinor: actualMinor, tx: input.tx });
    postings.push("T-EP4 shipping_settlement");
  }

  const diffMinor = quotedMinor - actualMinor;
  if (diffMinor > 0) {
    // CASE 1 — unused shipping: explicit policy, default returns to seller.
    const policy = input.unusedPolicy ?? (await shippingUnusedPolicy());
    if (policy === "seller_credit") {
      await postShippingDiffReturn({ shipmentId, orderNumber, walletId, amountMinor: diffMinor, tx: input.tx, refreshCache: false });
      postings.push("T-EP2 shipping_diff_return");
    } else {
      // platform_retain: the operator EXPLICITLY chose retention — booked as a
      // visible platform-side journal (DR REVENUE_ADJUST contra | CR
      // SHIPPING_CLEARING — the T-EP3 platform-bearer shape), auditable and
      // NEVER silent. Clearing still nets to zero with T-EP1/T-EP4.
      await postShippingShortfall({ shipmentId, orderNumber, walletId, amountMinor: diffMinor, borneBy: "platform", tx: input.tx, refreshCache: false });
      postings.push("shipping_retained(platform_retain)");
    }
  } else if (diffMinor < 0) {
    // CASE 2 — courier shortfall: default seller-borne (legitimate debt),
    // platform-borne only by explicit operator policy.
    const bearer = input.shortfallBearer ?? (await shippingShortfallBearer());
    await postShippingShortfall({ shipmentId, orderNumber, walletId, amountMinor: -diffMinor, borneBy: bearer, tx: input.tx, refreshCache: false });
    postings.push("T-EP3 shipping_shortfall");
  }

  return { quotedMinor, actualMinor, diffMinor, postings };
}
