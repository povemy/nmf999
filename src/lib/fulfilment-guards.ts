// ============================================================================
// FULFILMENT GUARDS — the seller-side transition protections for the
// fulfilment commitment policy (fulfilment spec §4.2.4, edge H).
// ----------------------------------------------------------------------------
// 1. assertNoCancellationFreeze — while a missed-fulfilment cancellation
//    request sits in `admin_review`, ALL THREE seller transitions
//    (fulfill / ship / deliver) reject with 409 CANCELLATION_UNDER_REVIEW.
//    Once the buyer's delayed-order cancel request is with the admin, the
//    seller cannot bypass the review by racing the order forward — no seller
//    interface or direct API call can reactivate the lock (owner prompt §4).
// 2. stampFulfilmentDueAt — the seller's public 1-working-day commitment
//    clock (immutable-once-written): WD+N(min(fulfilledAt, shippedAt)). The
//    min() closes the skip-Processing loophole (assertShippable allows
//    shipping straight from `paid`).
// 3. casTransition — CAS-guarded seller status transitions. The conditional
//    updateMany makes the buyer's C1 self-cancel CAS and the seller's
//    transition serialize on the order row: whichever commits first wins,
//    the loser re-reads and answers honestly (the previous unconditional
//    transitionOrder update could overwrite a fresh `cancelled` state).
// ============================================================================

import { db } from "@/lib/db";
import type { Prisma } from "@prisma/client";
import { ApiError } from "@/lib/api";
import { computeFulfilmentDueAt, loadFulfilmentPolicyConfig } from "@/lib/fulfilment-policy";

/** 409 CANCELLATION_UNDER_REVIEW when a cancel-type request is open under
 *  platform review (`admin_review`) or mediation (`escalated`) on the order
 *  (the freeze, edge H). Call BEFORE any seller transition.
 *
 *  C-02 fix: the freeze used to match `admin_review` ONLY — a buyer escalating
 *  the request rewrote the status to `escalated`, which silently LIFTED the
 *  freeze mid-mediation and let the seller ship the very order under cancel
 *  review. Both mediation states now freeze. */
export async function assertNoCancellationFreeze(orderId: string): Promise<void> {
  const open = await db.returnRequest.findFirst({
    where: { orderId, type: "cancel", status: { in: ["admin_review", "escalated"] } },
    select: { id: true },
  });
  if (open) {
    throw new ApiError(
      409,
      "CANCELLATION_UNDER_REVIEW",
      "A cancellation request for this order is under NOMOFEE review — order actions are frozen until it is resolved"
    );
  }
}

/** Stamp Order.fulfilmentDueAt when NULL (immutable-once-written) from the
 *  min(fulfilledAt, shippedAt) anchor. Call after any write that sets either
 *  timestamp. Best-effort by design: the fulfilment-watch sweep also heals
 *  NULL clocks on its ticks. */
export async function stampFulfilmentDueAt(orderId: string, tx?: Prisma.TransactionClient): Promise<Date | null> {
  const client = tx ?? db;
  const order = await client.order.findUnique({
    where: { id: orderId },
    select: { fulfilmentDueAt: true, fulfilledAt: true, shippedAt: true },
  });
  if (!order) return null;
  if (order.fulfilmentDueAt) return order.fulfilmentDueAt;
  const anchor = [order.fulfilledAt, order.shippedAt].filter((d): d is Date => d != null).sort((a, b) => a.getTime() - b.getTime())[0];
  if (!anchor) return null;
  const cfg = await loadFulfilmentPolicyConfig();
  const due = computeFulfilmentDueAt(anchor, cfg);
  // CAS on NULL keeps the write-once guarantee under races.
  await client.order.updateMany({
    where: { id: orderId, fulfilmentDueAt: null },
    data: { fulfilmentDueAt: due },
  });
  return due;
}

/**
 * CAS-guarded seller transition: flips the order from ANY of `fromStatuses`
 * to `toStatus` (+ timestamps) and writes the history row — but ONLY if the
 * order is still in a `fromStatuses` state at write time. Returns the fresh
 * status, or null when the CAS lost (caller re-reads and answers honestly).
 */
export async function casTransition(input: {
  orderId: string;
  fromStatuses: string[];
  toStatus: string;
  actor: string;
  note: string;
  timestamps?: Partial<Record<"fulfilledAt" | "shippedAt" | "deliveredAt", Date>>;
  extraData?: Record<string, unknown>;
  tx?: Prisma.TransactionClient;
}): Promise<string | null> {
  const run = async (tx: Prisma.TransactionClient): Promise<string | null> => {
    const claim = await tx.order.updateMany({
      where: { id: input.orderId, status: { in: input.fromStatuses } },
      data: { status: input.toStatus, ...input.timestamps, ...(input.extraData ?? {}) },
    });
    if (claim.count === 0) return null;
    const fresh = await tx.order.findUnique({ where: { id: input.orderId }, select: { status: true } });
    await tx.orderStatusHistory.create({
      data: {
        orderId: input.orderId,
        fromStatus: input.fromStatuses.length === 1 ? input.fromStatuses[0]! : null,
        toStatus: input.toStatus,
        actor: input.actor,
        note: input.note,
      },
    });
    return fresh?.status ?? input.toStatus;
  };
  return input.tx ? run(input.tx) : db.$transaction(run);
}
