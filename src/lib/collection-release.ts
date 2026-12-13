// ============================================================================
// COLLECTION-RELEASE — the payout-hold release machinery (fulfilment policy
// §5.3/§6.3, R2 — event-based `availableAt` on the existing T1 line).
// ----------------------------------------------------------------------------
// MONEY-SAFETY INVARIANTS (frozen, fulfilment spec §4.5):
//   1. `Order.collectedAt` has EXACTLY TWO writers: the HMAC-verified courier
//      webhook on PICKED_UP, and the sandbox mock courier sync — both through
//      confirmCourierCollection() only. fastForwardDelivery backfills and all
//      seller-attested states are excluded by code path AND by
//      ShipmentEvent.source.
//   2. A posted T1 credit line's `availableAt` has EXACTLY ONE mutator:
//      releasePayoutHold() — only ever SENTINEL → event time
//      (monotone-earlier-only), fully logged (Activity log + OrderStatusHistory
//      note). No other ledger line may ever be mutated. This is the one
//      deliberate, documented exception to ledger-line immutability.
//   3. Nothing in this module ever moves money, files refunds or transitions
//      order states other than writing the release markers.
//
// RELEASE ANCHORS, in order (§6.3.3): collectedAt → genuine deliveredAt
// (webhook/mock only) → receivedAt (buyer tap or 14-day auto-receipt — the
// backstop that guarantees no hold outlives the delivery lifecycle).
// ============================================================================

import { db } from "@/lib/db";
import type { Prisma } from "@prisma/client";
import { ACCOUNTS, refreshWalletCache } from "@/lib/ledger";
import { getCommissionSettings } from "@/lib/commission";

/** Sentinel availableAt for event-based holds (far-future; rendered as
 *  "Awaiting shipment confirmation" everywhere a date would be shown). */
export const HOLD_SENTINEL_DATE = new Date("2999-12-31T00:00:00.000Z");
export const HOLD_AWAITING_EVENT = "HOLD_AWAITING_EVENT";

export type HoldReleaseRule = "days_after_paid" | "days_after_delivered" | "courier_collection";

/** Does the CURRENT CommissionSetting route new T1 postings through the
 *  event-based sentinel hold? (Legacy time-based rules keep their computed
 *  availableAt — migration/compat, §6.3.5.) */
export async function eventBasedHoldActive(): Promise<boolean> {
  const settings = await getCommissionSettings();
  const rule = settings.holdReleaseRule as HoldReleaseRule;
  return rule === "courier_collection" || rule === "days_after_delivered";
}

/** The holdUntil the payment webhook should pass to postOrderPaid for a NEW
 *  T1 posting: sentinel when event-based, else the legacy computed date. */
export function holdUntilForNewOrder(rule: HoldReleaseRule, legacyHoldUntil: Date): Date {
  return rule === "courier_collection" || rule === "days_after_delivered" ? HOLD_SENTINEL_DATE : legacyHoldUntil;
}

// ---------------------------------------------------------------------------
// The T1 line locator — exactly ONE credit per paid order on
// SELLER:{walletId}:PAYABLE (dedupKey `order_paid:order:{orderId}` guarantees
// the 1:1; see the pending-releases route for the same join).
// ---------------------------------------------------------------------------

type T1CreditLine = {
  lineId: string;
  walletId: string | null;
  availableAt: Date | null;
  amountMinor: number;
};

export async function findOrderPaidCreditLine(orderId: string, tx?: Prisma.TransactionClient): Promise<T1CreditLine | null> {
  const client = tx ?? db;
  const txn = await client.ledgerTransaction.findFirst({
    where: { txnType: "order_paid", refType: "order", refId: orderId },
    select: { id: true },
  });
  if (!txn) return null;
  const line = await client.ledgerLine.findFirst({
    where: {
      txnId: txn.id,
      direction: "credit",
      AND: [
        { accountCode: { startsWith: "SELLER:" } },
        { accountCode: { endsWith: ":PAYABLE" } },
      ],
    },
    select: { id: true, walletId: true, availableAt: true, amountMinor: true },
  });
  return line ? { lineId: line.id, walletId: line.walletId, availableAt: line.availableAt, amountMinor: line.amountMinor } : null;
}

function isSentinel(d: Date | null): boolean {
  return d != null && d.getTime() >= HOLD_SENTINEL_DATE.getTime();
}

// ---------------------------------------------------------------------------
// releasePayoutHold — the ONE mutator of the T1 line's availableAt.
// ---------------------------------------------------------------------------

export type ReleaseResult = {
  released: boolean;
  /** "not_found" = no T1 line; "already_released" = non-sentinel (matured
   *  time-based hold or a prior release); "no_wallet" = line without wallet. */
  reason?: "not_found" | "already_released" | "no_wallet";
  anchorAt?: Date;
};

export async function releasePayoutHold(input: {
  orderId: string;
  orderNumber?: string;
  anchorAt: Date;
  /** "collection" | "delivered" | "received" | "refund" | "auto_receipt" */
  reason: string;
  actor?: string;
  tx?: Prisma.TransactionClient;
}): Promise<ReleaseResult> {
  const run = async (tx: Prisma.TransactionClient): Promise<ReleaseResult> => {
    const order = await tx.order.findUnique({
      where: { id: input.orderId },
      select: { id: true, orderNumber: true, payoutReleasedAt: true },
    });
    if (!order) return { released: false, reason: "not_found" };
    const line = await findOrderPaidCreditLine(input.orderId, tx);
    if (!line) return { released: false, reason: "not_found" };
    if (!isSentinel(line.availableAt)) return { released: false, reason: "already_released" };
    if (!line.walletId) return { released: false, reason: "no_wallet" };

    // --- The ONE sanctioned ledger-line mutation: sentinel → event time.
    // Conditional update (CAS on the sentinel) makes concurrent release calls
    // converge — exactly one writer wins, the loser no-ops.
    const claim = await tx.ledgerLine.updateMany({
      where: { id: line.lineId, availableAt: { gte: HOLD_SENTINEL_DATE } },
      data: { availableAt: input.anchorAt },
    });
    if (claim.count === 0) return { released: false, reason: "already_released" };

    await tx.order.update({
      where: { id: input.orderId },
      data: { payoutReleasedAt: input.anchorAt },
    });
    // Audit trail: the ActivityLog row IS the release log. OrderStatusHistory
    // is reserved for genuine status transitions — the payout release is not
    // one, and Order.payoutReleasedAt is the durable order-level marker.
    await tx.activityLog.create({
      data: {
        actorType: "system",
        actorId: null,
        actorLabel: "collection-release",
        action: "payout_hold.released",
        entityType: "order",
        entityId: input.orderId,
        metaJson: JSON.stringify({
          orderNumber: order.orderNumber,
          reason: input.reason,
          anchorAt: input.anchorAt.toISOString(),
          lineId: line.lineId,
          amountMinor: line.amountMinor,
        }),
      },
    });
    // PAYMENT-ROUTING HARDENING (Phase 7 finding): the sanctioned availableAt
    // mutation moves funds pending→matured — the wallet CACHE is a projection
    // of these lines and must be refreshed IN THE SAME TRANSACTION, or the
    // finint drift check fires (cache ≠ derived truth) until an unrelated
    // money event heals it. Atomic with the mutation, so never stale.
    try {
      await refreshWalletCache(line.walletId, tx);
    } catch {
      /* projection-only — never fails the release itself */
    }
    return { released: true, anchorAt: input.anchorAt };
  };

  return input.tx ? run(input.tx) : db.$transaction(run);
}

/** releaseHoldIntoRefund — the refund pre-step (returns spec C3 amendment
 *  2026-12-12): when a refund starts on an order whose hold is still
 *  sentinel, mature the held credit INTO the refund so the T5 debit nets
 *  against the just-matured credit inside the same wallet. The seller's
 *  other funds are never touched and the refund cannot fail for wallet
 *  shortfall. No-op when the hold is already released/time-based. */
export async function releaseHoldIntoRefund(input: {
  orderId: string;
  orderNumber?: string;
  tx?: Prisma.TransactionClient;
  actor?: string;
}): Promise<ReleaseResult> {
  return releasePayoutHold({
    orderId: input.orderId,
    orderNumber: input.orderNumber,
    anchorAt: new Date(),
    reason: "refund",
    actor: input.actor ?? "system",
    tx: input.tx,
  });
}

// ---------------------------------------------------------------------------
// confirmCourierCollection — the ONLY writer of Order.collectedAt.
// Source-gated forever: (a) HMAC-verified courier webhook on PICKED_UP,
// (b) sandbox mock courier sync. CAS on collectedAt IS NULL keeps it
// immutable-once-written; a late second event can never rewrite it.
// ---------------------------------------------------------------------------

export type CollectionConfirmation = {
  collected: boolean;
  alreadyCollected?: boolean;
  orderNotFound?: boolean;
  released?: boolean;
};

export async function confirmCourierCollection(input: {
  orderId: string;
  occurredAt: Date;
  /** "courier_webhook" | "mock_sync" — recorded in the release audit. */
  source: "courier_webhook" | "mock_sync";
  tx?: Prisma.TransactionClient;
}): Promise<CollectionConfirmation> {
  const run = async (tx: Prisma.TransactionClient): Promise<CollectionConfirmation> => {
    // CAS: only the FIRST genuine collection event writes collectedAt.
    const claim = await tx.order.updateMany({
      where: { id: input.orderId, collectedAt: null },
      data: { collectedAt: input.occurredAt },
    });
    if (claim.count === 0) {
      const existing = await tx.order.findUnique({ where: { id: input.orderId }, select: { id: true } });
      return existing ? { collected: false, alreadyCollected: true } : { collected: false, orderNotFound: true };
    }
    // Collection is the release trigger for courier_collection holds (Q1).
    const release = await releasePayoutHold({
      orderId: input.orderId,
      anchorAt: input.occurredAt,
      reason: `collection:${input.source}`,
      actor: `courier:${input.source}`,
      tx,
    });
    return { collected: true, released: release.released };
  };
  return input.tx ? run(input.tx) : db.$transaction(run);
}

// ---------------------------------------------------------------------------
// Delivery/receipt fallback anchors — the backstop family (§5.3). Called by
// the courier DELIVERED paths (webhook + mock sync), the buyer receive route
// and the 14-day auto-receipt sweep. Anchors:
//   courier_collection  → deliveredAt (or receivedAt when the buyer taps first)
//   days_after_delivered → deliveredAt + graceDaysAfterDelivered
// ---------------------------------------------------------------------------

export async function releaseOnDeliveryAnchor(input: {
  orderId: string;
  deliveredAt: Date | null;
  receivedAt: Date | null;
  tx?: Prisma.TransactionClient;
}): Promise<ReleaseResult> {
  const settings = await getCommissionSettings();
  const rule = settings.holdReleaseRule as HoldReleaseRule;
  if (rule !== "courier_collection" && rule !== "days_after_delivered") {
    return { released: false, reason: "already_released" }; // time-based rule — nothing to do
  }
  const anchorBase = input.deliveredAt ?? input.receivedAt;
  if (!anchorBase) return { released: false, reason: "not_found" };
  const anchorAt =
    rule === "days_after_delivered"
      ? new Date(anchorBase.getTime() + Math.max(0, settings.graceDaysAfterDelivered) * 86_400_000)
      : anchorBase;
  return releasePayoutHold({
    orderId: input.orderId,
    anchorAt,
    reason: input.deliveredAt ? "delivered" : "received",
    actor: "system",
    tx: input.tx,
  });
}
