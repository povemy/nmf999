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
import { applyReserveConsumption, applyReserveShortfall } from "@/lib/shipping-reserve";
import {
  postShippingCharge,
  postShippingDiffReturn,
  postShippingRetained,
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
  /** THREE-WAY ALLOCATION (2026-12-14): the order id whose SHIPPING_RESERVE
   *  funds the quoted leg. When omitted (legacy fixtures/callers) the whole
   *  quoted amount is debited from SELLER:PAYABLE exactly as before. */
  orderId?: string;
  tx?: import("@prisma/client").Prisma.TransactionClient;
}): Promise<ReconcileShippingCostResult> {
  const { shipmentId, orderNumber, walletId, quotedMinor, actualMinor } = input;
  // quotedMinor === 0 is LEGAL: a free-shipping order (≥RM100 standard, freeship
  // coupon) has no buyer-funded reserve, but the courier still charges the master
  // account — reconciliation must finalize (T-EP4 + seller-borne shortfall), not
  // throw AFTER the external booking committed (3-stage audit fix: the old
  // `<= 0` rejection left the shipment stuck in PENDING_BOOKING while the courier
  // was paid, and a seller retry minted a SECOND provider booking).
  if (quotedMinor < 0 || !Number.isSafeInteger(quotedMinor)) throw new Error("quotedMinor must be a safe non-negative integer");
  if (actualMinor < 0 || !Number.isSafeInteger(actualMinor)) throw new Error("actualMinor must be a safe non-negative integer");

  // THREE-WAY ALLOCATION: source the quoted leg from the order's restricted
  // SHIPPING_RESERVE up to its remaining balance (legacy/no-row ⇒ 0 ⇒ the
  // full amount debits SELLER:PAYABLE, byte-compatible with the old model).
  const reserveRow = input.orderId
    ? await (input.tx ?? db).shippingReserve.findUnique({ where: { orderId: input.orderId } })
    : null;
  const reserveRemainingMinor = reserveRow
    ? Math.max(0, reserveRow.allocatedMinor - reserveRow.consumedMinor - reserveRow.refundedMinor)
    : 0;
  const fromReserveMinor = Math.min(quotedMinor, reserveRemainingMinor);

  const postings: string[] = [];
  // T-EP1 — consume the quoted shipping amount into restricted clearing.
  // Skipped when quoted === 0 (no reserve exists; the shortfall leg below
  // carries the actual cost so the clearing invariant still nets zero).
  if (quotedMinor > 0) {
    await postShippingCharge({ shipmentId, orderNumber, walletId, amountMinor: quotedMinor, reserveMinor: fromReserveMinor, tx: input.tx, refreshCache: false });
    postings.push(fromReserveMinor > 0 ? "T-EP1 shipping_charge(reserve-sourced)" : "T-EP1 shipping_charge");
  }

  if (actualMinor > 0) {
    // T-EP4 — the actual courier charge paid from the master account.
    await postShippingSettlement({ shipmentId, orderNumber, amountMinor: actualMinor, tx: input.tx });
    postings.push("T-EP4 shipping_settlement");
  }

  const diffMinor = quotedMinor - actualMinor;
  let releasedMinor = 0;
  if (diffMinor > 0) {
    // CASE 1 — unused shipping: explicit policy, default returns to seller.
    const policy = input.unusedPolicy ?? (await shippingUnusedPolicy());
    if (policy === "seller_credit") {
      await postShippingDiffReturn({ shipmentId, orderNumber, walletId, amountMinor: diffMinor, tx: input.tx, refreshCache: false });
      postings.push("T-EP2 shipping_diff_return");
    } else {
      // platform_retain: the operator EXPLICITLY chose retention — the surplus
      // is closed OUT of the clearing liability and recognized as platform
      // income in a visible journal (T-EP2R: DR SHIPPING_CLEARING | CR
      // REVENUE_ADJUST) — auditable and NEVER silent, never booked to the
      // seller. Clearing nets to zero with T-EP1/T-EP4 (3-stage audit fix:
      // this branch previously reused the T-EP3 shortfall shape, inverting the
      // posting direction and leaving a 2×diff residual on the clearing).
      await postShippingRetained({ shipmentId, orderNumber, walletId, amountMinor: diffMinor, tx: input.tx });
      postings.push("T-EP2R shipping_retained(platform_retain)");
    }
    // The unused buffer is no longer held for this order's shipping — book it
    // as released on the reserve state row (the money itself follows the
    // policy leg above: back to the seller, or platform-retained).
    releasedMinor = diffMinor;
  } else if (diffMinor < 0) {
    // CASE 2 — courier shortfall: default seller-borne (legitimate debt),
    // platform-borne only by explicit operator policy.
    const bearer = input.shortfallBearer ?? (await shippingShortfallBearer());
    await postShippingShortfall({ shipmentId, orderNumber, walletId, amountMinor: -diffMinor, borneBy: bearer, tx: input.tx, refreshCache: false });
    postings.push("T-EP3 shipping_shortfall");
    if (reserveRow && input.tx) {
      await applyReserveShortfall(input.tx, input.orderId!, -diffMinor);
    }
  }

  // Reserve state bookkeeping (row exists ⇒ new-model order): consumption +
  // released buffer, in the SAME transaction as the recipes above.
  if (reserveRow && input.orderId && input.tx && (fromReserveMinor > 0 || releasedMinor > 0)) {
    await applyReserveConsumption(input.tx, input.orderId, fromReserveMinor, releasedMinor);
  }

  return { quotedMinor, actualMinor, diffMinor, postings };
}
