import { db } from "@/lib/db";
import { logActivity } from "@/lib/api";

// ============================================================================
// AUTOMATED BASELINE FRAUD PROTECTION (2026-12-11 audit, Part 2 §4).
// ----------------------------------------------------------------------------
// The audit found Order.riskFlagsJson was a DEAD column — nothing ever wrote
// or read it — while the business model requires an automated BASELINE of
// risk indicators on every confirmed payment (manual seller-requested
// investigations remain the exception path, not the rule).
//
// DESIGN CONTRACT — deliberately conservative:
//   • RECORD ONLY. This module never changes order state, never touches money,
//     never blocks or slows the payment path. It appends indicators to
//     Order.riskFlagsJson and writes one ActivityLog row per flagged order.
//   • NON-THROWING. evaluateOrderRisk swallows its own errors — a broken
//     indicator must never break a payment confirmation. Callers run it in
//     the webhook's POST-COMMIT fan-out (never inside the money tx).
//   • IDEMPOTENT-SAFE. Redelivered webhooks are answered before the post-
//     commit fan-out runs (the claim-miss early return), so each payment
//     confirms exactly once; the flag-dedupe by flag name is a backstop.
//   • BASELINE ONLY. Three conservative, explainable rules — no ML, no
//     blocking thresholds. Anything deeper belongs to a seller-requested
//     FraudReport investigation (disputes.manage queue).
// ============================================================================

export type RiskFlag = {
  flag: string;
  detail: string;
  at: string;
};

/** RM2,000+ single order — large enough to deserve a human glance. */
const HIGH_VALUE_MINOR = 200_000;
/** 3+ paid orders from the same buyer within 15 minutes (incl. this one). */
const VELOCITY_WINDOW_MS = 15 * 60_000;
const VELOCITY_THRESHOLD = 3;
/** New account (<24h) spending RM500+. */
const NEW_BUYER_MINOR = 50_000;
const NEW_BUYER_WINDOW_MS = 24 * 60 * 60_000;

/** Parse an order's existing risk flags (malformed/legacy values read as []). */
function parseFlags(raw: string | null | undefined): RiskFlag[] {
  try {
    const parsed = JSON.parse(raw ?? "[]");
    return Array.isArray(parsed) ? (parsed as RiskFlag[]) : [];
  } catch {
    return [];
  }
}

/**
 * Evaluate the baseline risk rules for a just-CONFIRMED order and record any
 * triggered indicators. Fire-and-forget by contract — see module header.
 */
export async function evaluateOrderRisk(order: {
  id: string;
  orderNumber: string;
  customerEmail: string;
  shopperId: string | null;
  totalMinor: number;
}): Promise<void> {
  try {
    const now = new Date();
    const triggered: RiskFlag[] = [];

    // Rule 1 — high-value order.
    if (order.totalMinor >= HIGH_VALUE_MINOR) {
      triggered.push({
        flag: "high_value_order",
        detail: `Order total RM${(order.totalMinor / 100).toFixed(2)} ≥ RM${(HIGH_VALUE_MINOR / 100).toFixed(0)} threshold`,
        at: now.toISOString(),
      });
    }

    // Rule 2 — buyer velocity: paid orders from the same identity in a short
    // window (this order already counts — it was confirmed paid).
    const identityFilter = order.shopperId
      ? [{ shopperId: order.shopperId }, { customerEmail: order.customerEmail }]
      : [{ customerEmail: order.customerEmail }];
    const recentPaid = await db.order.count({
      where: {
        OR: identityFilter,
        paidAt: { gte: new Date(now.getTime() - VELOCITY_WINDOW_MS) },
      },
    });
    if (recentPaid >= VELOCITY_THRESHOLD) {
      triggered.push({
        flag: "buyer_velocity",
        detail: `${recentPaid} paid orders within ${VELOCITY_WINDOW_MS / 60000} minutes for this buyer`,
        at: now.toISOString(),
      });
    }

    // Rule 3 — new account spending hard: guest checkouts (no shopperId)
    // simply skip this rule.
    if (order.shopperId && order.totalMinor >= NEW_BUYER_MINOR) {
      const shopper = await db.shopperUser.findUnique({
        where: { id: order.shopperId },
        select: { createdAt: true },
      });
      if (shopper && now.getTime() - shopper.createdAt.getTime() < NEW_BUYER_WINDOW_MS) {
        triggered.push({
          flag: "new_buyer_high_value",
          detail: `Account created ${fmtAge(now.getTime() - shopper.createdAt.getTime())} ago, order RM${(order.totalMinor / 100).toFixed(2)}`,
          at: now.toISOString(),
        });
      }
    }

    if (triggered.length === 0) return;

    // Append + dedupe by flag name (a retried evaluation never duplicates).
    const existing = parseFlags(
      (await db.order.findUnique({ where: { id: order.id }, select: { riskFlagsJson: true } }))?.riskFlagsJson
    );
    const known = new Set(existing.map((f) => f.flag));
    const additions = triggered.filter((f) => !known.has(f.flag));
    if (additions.length === 0) return;

    await db.order.update({
      where: { id: order.id },
      data: { riskFlagsJson: JSON.stringify([...existing, ...additions]) },
    });

    await logActivity({
      actorType: "system",
      action: "order.risk_flagged",
      entityType: "order",
      entityId: order.id,
      meta: {
        orderNumber: order.orderNumber,
        flags: additions.map((f) => f.flag),
        details: additions.map((f) => f.detail),
        note: "Automated baseline indicator — recorded only; no order state or money was touched. Review in the Fraud queue context if warranted.",
      },
    });
  } catch (e) {
    // A broken indicator must never break a payment confirmation.
    console.error(
      `[fraud-baseline] risk evaluation failed for order ${order.orderNumber} (recorded-only path, payment unaffected):`,
      e instanceof Error ? e.message : e
    );
  }
}

function fmtAge(ms: number): string {
  const hours = Math.floor(ms / 3_600_000);
  if (hours >= 1) return `${hours}h`;
  return `${Math.max(1, Math.floor(ms / 60_000))}m`;
}
