// ============================================================================
// SHIPPING RESERVE — order-specific state helpers for the three-way buyer
// payment allocation (spec: NOMOFEE MANDATORY THREE-WAY BUYER PAYMENT
// ALLOCATION, 2026-12-14).
//
// The LEDGER remains the source of truth; the ShippingReserve DB row is the
// queryable state projection (allocated/consumed/refunded/released/remaining)
// that consumers (booking reconciliation, the RRC refund core, payout guards,
// admin surfaces, the watchdog) read instead of re-scanning ledger lines.
//
// LEGACY CONTRACT: orders captured BEFORE the cutover have no reserve row —
// their buyer-funded shipping sits folded inside seller payable (immutable
// Option B journals). Every helper here treats "no row" as legacy and keeps
// the legacy money path; nothing is backfilled (spec §14).
// ============================================================================
import { db } from "@/lib/db";
import type { Prisma } from "@prisma/client";

export type ShippingReserveRow = {
  id: string;
  orderId: string;
  orderNumber: string;
  walletId: string;
  allocatedMinor: number;
  consumedMinor: number;
  refundedMinor: number;
  releasedMinor: number;
  shortfallMinor: number;
  status: string;
};

/** Remaining buyer-funded shipping money still held for the order.
 *  EQUATION (spec §13.4): remaining = allocated − consumed − refunded.
 *  `releasedMinor` is DESCRIPTIVE ONLY — the unused buffer (quoted − actual)
 *  flows back out of the CONSUMED amount (T-EP2/-R close the diff inside
 *  the clearing leg), never on top of it; subtracting it here would
 *  double-count and drive the remaining negative (regression-caught). */
export function reserveRemaining(r: Pick<ShippingReserveRow, "allocatedMinor" | "consumedMinor" | "refundedMinor">): number {
  return Math.max(0, r.allocatedMinor - r.consumedMinor - r.refundedMinor);
}

/** Derive the coarse lifecycle status from the counters (single source). */
export function reserveStatus(r: Pick<ShippingReserveRow, "allocatedMinor" | "consumedMinor" | "refundedMinor" | "releasedMinor">): string {
  const remaining = reserveRemaining(r);
  if (remaining === 0) return "closed";
  if (r.consumedMinor > 0) return "partially_consumed";
  return "reserved";
}

/**
 * Create the order's reserve row — called INSIDE the payment-capture
 * transaction, right after T1 posted, ONLY when the frozen snapshot's
 * buyer-funded shipping is > 0. Idempotent on orderId (unique): a replayed
 * webhook must never mint a second row (T1's dedup makes it unreachable
 * anyway; the upsert shape is the backstop). Zero-shipping orders get NO row —
 * a fabricated reserve for free/coupon/seller-borne shipping is forbidden
 * (spec §2.3).
 */
export async function ensureShippingReserve(
  tx: Prisma.TransactionClient,
  input: {
    orderId: string;
    orderNumber: string;
    walletId: string;
    buyerShippingMinor: number;
    paymentGroupRef?: string | null;
    provider?: string | null;
  }
): Promise<ShippingReserveRow | null> {
  if (input.buyerShippingMinor <= 0) return null;
  await tx.shippingReserve.upsert({
    where: { orderId: input.orderId },
    create: {
      orderId: input.orderId,
      orderNumber: input.orderNumber,
      walletId: input.walletId,
      paymentGroupRef: input.paymentGroupRef ?? null,
      provider: input.provider ?? null,
      allocatedMinor: input.buyerShippingMinor,
    },
    update: {}, // idempotent replay: keep the original row untouched
  });
  const row = await tx.shippingReserve.findUnique({ where: { orderId: input.orderId } });
  return row ? toRow(row) : null;
}

/**
 * Decompose a refund amount against the frozen snapshot + the reserve state:
 * how much of the refund is BUYER-FUNDED SHIPPING money (funded from the
 * order's SHIPPING_RESERVE) versus merchandise (seller share)?
 *
 * Rule (spec §8.2, §8.5): the merchandise component is capped by the
 * REMAINING refundable merchandise value (Σ lineSubtotal − refunded, the same
 * frozen-snapshot base the process core already allocates against); anything
 * the refund amount lays BEYOND that base is the shipping component, capped at
 * the reserve's remaining balance. Effects:
 *   • Full refund RM37 (29 merch + 8 shipping): merch 29, shipping 8 →
 *     DR SHIPPING_RESERVE 8, seller debited only 28 (their net entitlement).
 *   • Partial RM10: all merchandise, shipping 0 — a partial merchandise refund
 *     NEVER touches the reserve unless the amount provably includes shipping.
 *   • Reserve exhausted (booking consumed it): shipping component 0 → the
 *     whole amount rides the seller side exactly like today (post-consumption
 *     shipping refunds are the seller's contractual obligation, per policy).
 *   • Legacy order (no row): zero — byte-compatible legacy behavior.
 */
export async function decomposeRefundShipping(input: {
  orderId: string;
  refundAmountMinor: number;
  /** Receipted return-fee allowance folded into the refund amount (top-up) —
   *  seller-funded off-gateway money, NOT shipping: excluded from the
   *  overage before the shipping component is derived. */
  feeAllowanceMinor?: number;
  /** Frozen item snapshot (lineSubtotalMinor + refundedMinor per item). */
  items: { lineSubtotalMinor: number; refundedMinor: number }[];
  tx?: Prisma.TransactionClient;
}): Promise<{ shippingReserveMinor: number; merchandiseMinor: number; reserve: ShippingReserveRow | null }> {
  const client = input.tx ?? db;
  const reserve = await client.shippingReserve.findUnique({ where: { orderId: input.orderId } });
  if (!reserve) return { shippingReserveMinor: 0, merchandiseMinor: input.refundAmountMinor, reserve: null };
  const remainingMerch = input.items.reduce((s, it) => s + Math.max(0, it.lineSubtotalMinor - it.refundedMinor), 0);
  const feeAllowance = Math.max(0, input.feeAllowanceMinor ?? 0);
  const merchandiseMinor = Math.min(input.refundAmountMinor, remainingMerch);
  const shippingReserveMinor = Math.min(
    Math.max(0, input.refundAmountMinor - feeAllowance - merchandiseMinor),
    reserveRemaining(reserve)
  );
  return { shippingReserveMinor, merchandiseMinor, reserve: toRow(reserve) };
}

/** Book the reserve-sourced refund portion (called inside the refund tx,
 *  after the T5 posting) — idempotent-safe under the refund's own claim CAS:
 *  only the winner of the status CAS reaches here for a given refund. */
export async function applyReserveRefund(
  tx: Prisma.TransactionClient,
  orderId: string,
  shippingReserveMinor: number
): Promise<void> {
  if (shippingReserveMinor <= 0) return;
  await tx.shippingReserve.update({
    where: { orderId },
    data: { refundedMinor: { increment: shippingReserveMinor } },
  });
  await refreshReserveStatus(tx, orderId);
}

/** Book reserve consumption (T-EP1 reserve-sourced portion) + the released
 *  buffer (T-EP2/-R unused amount) — called inside the booking reconciliation
 *  transaction after the recipes posted. */
export async function applyReserveConsumption(
  tx: Prisma.TransactionClient,
  orderId: string,
  consumedMinor: number,
  releasedMinor: number
): Promise<void> {
  if (consumedMinor <= 0 && releasedMinor <= 0) return;
  const data: { consumedMinor?: { increment: number }; releasedMinor?: { increment: number } } = {};
  if (consumedMinor > 0) data.consumedMinor = { increment: consumedMinor };
  if (releasedMinor > 0) data.releasedMinor = { increment: releasedMinor };
  await tx.shippingReserve.update({ where: { orderId }, data });
  await refreshReserveStatus(tx, orderId);
}

/** Book a courier shortfall collected on top of the reserve (T-EP3). */
export async function applyReserveShortfall(
  tx: Prisma.TransactionClient,
  orderId: string,
  shortfallMinor: number
): Promise<void> {
  if (shortfallMinor <= 0) return;
  await tx.shippingReserve.update({ where: { orderId }, data: { shortfallMinor: { increment: shortfallMinor } } });
  await refreshReserveStatus(tx, orderId);
}

async function refreshReserveStatus(tx: Prisma.TransactionClient, orderId: string): Promise<void> {
  const row = await tx.shippingReserve.findUnique({ where: { orderId } });
  if (!row) return;
  await tx.shippingReserve.update({
    where: { orderId },
    data: { status: reserveStatus(row) },
  });
}

function toRow(r: {
  id: string; orderId: string; orderNumber: string; walletId: string;
  allocatedMinor: number; consumedMinor: number; refundedMinor: number;
  releasedMinor: number; shortfallMinor: number; status: string;
}): ShippingReserveRow {
  return {
    id: r.id, orderId: r.orderId, orderNumber: r.orderNumber, walletId: r.walletId,
    allocatedMinor: r.allocatedMinor, consumedMinor: r.consumedMinor, refundedMinor: r.refundedMinor,
    releasedMinor: r.releasedMinor, shortfallMinor: r.shortfallMinor, status: r.status,
  };
}
