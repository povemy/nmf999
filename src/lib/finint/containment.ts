/**
 * finint/containment.ts — RESTRICTED FINANCIAL CONTAINMENT (Phase 5).
 * ----------------------------------------------------------------------------
 * Strict separation between the watchdog's DETECTION (read-only, verify.ts /
 * reconcile.ts) and FINANCIAL INTERVENTION. This module is the ONLY
 * intervention mechanism, and it is deliberately narrow:
 *
 *   • It can PAUSE specific operations at their authorization point:
 *       - seller_payouts  → blocks payout request/approve/batch for ONE seller
 *       - order_refunds   → blocks refund processing for ONE order
 *       - global_payouts  → blocks ALL payout authorizations (reserved for
 *                           genuine system-wide integrity incidents)
 *   • It can NEVER post, edit or delete ledger entries, wallets, refunds or
 *     payouts. No balance mutation of any kind lives here.
 *   • Release ALWAYS requires an authorised admin action (cap
 *     `finance.integrity`) with a recorded reason; a passed review deadline
 *     only ESCALATES (severity bump + alert), it never silently re-enables
 *     money flow — but containments are time-boxed investigations, so an
 *     overdue one is surfaced loudly everywhere instead of lingering quietly.
 *
 * Enforcement call sites (the point where money is authorized):
 *   - POST /api/store/payouts           (seller request)
 *   - POST /api/admin/payouts/[id]/approve
 *   - POST /api/admin/payout-batches    (per-seller inside the tx loop)
 *   - processRefundCore                 (every refund money move)
 */
import { db } from "@/lib/db";
import { ApiError } from "@/lib/api";
import type { FinFindingDraft } from "./verify";

export type ContainmentScopeType = "seller_payouts" | "order_refunds" | "global_payouts" | "payout_batch";

const STALE_SCAN_MS = 15 * 60_000;

/** Active containment of a given scope touching a subject (exact or global). */
async function activeContainment(scopeType: ContainmentScopeType, scopeId: string) {
  return db.finContainment.findFirst({
    where: { scopeType, scopeId, status: "active" },
    orderBy: { createdAt: "desc" },
  });
}

async function globalPayoutPause() {
  return db.finContainment.findFirst({
    where: { scopeType: "global_payouts", status: "active" },
    orderBy: { createdAt: "desc" },
  });
}

/* ------------------------------------------------------ enforcement gates */

/** Throws 423 FININT_PAYOUT_HELD when payouts are contained for this seller
 *  (or globally). Called inside every payout authorization path. */
export async function assertPayoutsAllowed(sellerId: string, sellerLabel?: string): Promise<void> {
  const pause = await globalPayoutPause();
  if (pause) {
    throw new ApiError(
      423,
      "FININT_PAYOUT_HELD",
      `Payouts are globally paused by the Financial Integrity Watchdog (${pause.ruleCode}) pending admin review — see Admin → Financial Integrity`,
      { containmentId: pause.id, scope: "global_payouts", reason: pause.reason, reviewDueAt: pause.reviewDueAt }
    );
  }
  const held = await activeContainment("seller_payouts", sellerId);
  if (held) {
    throw new ApiError(
      423,
      "FININT_PAYOUT_HELD",
      `Payouts for this seller are temporarily held by the Financial Integrity Watchdog (${held.ruleCode})${sellerLabel ? ` — ${sellerLabel}` : ""}`,
      { containmentId: held.id, scope: "seller_payouts", reason: held.reason, reviewDueAt: held.reviewDueAt }
    );
  }
}

/** Throws 423 FININT_REFUND_HELD when refunds are contained for this order. */
export async function assertRefundsAllowed(orderId: string, orderLabel?: string): Promise<void> {
  const held = await activeContainment("order_refunds", orderId);
  if (held) {
    throw new ApiError(
      423,
      "FININT_REFUND_HELD",
      `Refunds for this order are temporarily held by the Financial Integrity Watchdog (${held.ruleCode})${orderLabel ? ` — ${orderLabel}` : ""}`,
      { containmentId: held.id, scope: "order_refunds", reason: held.reason, reviewDueAt: held.reviewDueAt }
    );
  }
}

/* ------------------------------------------------------------- creation */

/** Which finding codes + severities justify which containment scope. This
 *  table is the watchdog's entire intervention policy — deliberately small,
 *  reviewable in one place. */
const AUTO_CONTAINMENT_RULES: Record<string, { scope: ContainmentScopeType; minSeverity: "critical" | "high" }> = {
  // Seller-scoped payout holds (protect funds needed for obligations).
  PAYOUT_RESERVE_UNDERFUNDED: { scope: "seller_payouts", minSeverity: "high" },
  UNJUSTIFIED_NEGATIVE_BALANCE: { scope: "seller_payouts", minSeverity: "high" },
  WALLET_CACHE_DRIFT: { scope: "seller_payouts", minSeverity: "high" },
  // Order-scoped refund holds (over-refund / double-dip shapes).
  OVER_REFUND: { scope: "order_refunds", minSeverity: "critical" },
  EXCHANGE_REFUND_LINKED: { scope: "order_refunds", minSeverity: "critical" },
  DUPLICATE_REFUND_FOR_RETURN: { scope: "order_refunds", minSeverity: "critical" },
  HOLD_RELEASE_UNJUSTIFIED: { scope: "seller_payouts", minSeverity: "high" },
  // System-wide integrity incidents → global payout pause.
  LEDGER_TXN_UNBALANCED: { scope: "global_payouts", minSeverity: "critical" },
  DUPLICATE_LEDGER_EVENT: { scope: "global_payouts", minSeverity: "critical" },
  LEDGER_LINE_INVALID: { scope: "global_payouts", minSeverity: "critical" },
  PAID_ORDER_NO_T1: { scope: "global_payouts", minSeverity: "critical" },
  PAID_ORDER_DUPLICATE_T1: { scope: "global_payouts", minSeverity: "critical" },
  T1_AMOUNT_MISMATCH: { scope: "global_payouts", minSeverity: "critical" },
  PAYMENT_GROUP_LEDGER_MISMATCH: { scope: "global_payouts", minSeverity: "critical" },
  UNSIGNED_WEBHOOK_PROCESSED: { scope: "global_payouts", minSeverity: "critical" },
  REFUND_LEDGER_MISSING: { scope: "global_payouts", minSeverity: "critical" },
  PAYOUT_LEDGER_MISSING: { scope: "global_payouts", minSeverity: "critical" },
};

const SEVERITY_RANK: Record<string, number> = { low: 1, medium: 2, high: 3, critical: 4 };

export interface CreateContainmentInput {
  scopeType: ContainmentScopeType;
  scopeId: string;
  scopeLabel?: string;
  ruleCode: string;
  reason: string;
  findingId?: string | null;
  amountAtRiskMinor?: number | null;
  /** Hours until mandatory admin review (default 24). */
  reviewDueHours?: number;
  createdBy: string;
}

/** Create a containment (idempotent per scope+rule while active). Returns
 *  the row, or null when an equivalent active containment already exists. */
export async function createContainment(input: CreateContainmentInput) {
  const existing = await activeContainment(input.scopeType, input.scopeId);
  if (existing && existing.ruleCode === input.ruleCode) return null;
  return db.finContainment.create({
    data: {
      scopeType: input.scopeType,
      scopeId: input.scopeId,
      scopeLabel: input.scopeLabel ?? null,
      ruleCode: input.ruleCode,
      reason: input.reason.slice(0, 500),
      findingId: input.findingId ?? null,
      amountAtRiskMinor: input.amountAtRiskMinor ?? null,
      reviewDueAt: new Date(Date.now() + (input.reviewDueHours ?? 24) * 3_600_000),
      createdBy: input.createdBy,
    },
  });
}

/** Watchdog auto-containment: applies the policy table to a finding. The
 *  watchdog NEVER invents money movements — only narrowly scoped pauses. */
export async function autoContainForFinding(
  finding: FinFindingDraft & { id?: string },
  opts: { enabled: boolean }
): Promise<{ contained: boolean; scopeType?: ContainmentScopeType }> {
  if (!opts.enabled) return { contained: false };
  const rule = AUTO_CONTAINMENT_RULES[finding.code];
  if (!rule) return { contained: false };
  if ((SEVERITY_RANK[finding.severity] ?? 0) < (SEVERITY_RANK[rule.minSeverity] ?? 0)) return { contained: false };

  // Subject → scope id mapping.
  let scopeId: string | null = null;
  let scopeLabel: string | undefined;
  if (rule.scope === "seller_payouts" && finding.subjectType === "wallet") {
    const wallet = await db.wallet.findUnique({ where: { id: finding.subjectId }, select: { sellerId: true } });
    if (!wallet) return { contained: false };
    scopeId = wallet.sellerId;
    scopeLabel = finding.subjectLabel ?? undefined;
  } else if (rule.scope === "order_refunds" && finding.subjectType === "order") {
    scopeId = finding.subjectId;
    scopeLabel = finding.subjectLabel ?? undefined;
  } else if (rule.scope === "order_refunds" && finding.subjectType === "refund") {
    const refund = await db.refund.findUnique({ where: { id: finding.subjectId }, select: { orderId: true } });
    if (!refund) return { contained: false };
    scopeId = refund.orderId;
  } else if (rule.scope === "order_refunds" && finding.subjectType === "return") {
    const rr = await db.returnRequest.findUnique({ where: { id: finding.subjectId }, select: { orderId: true } });
    if (!rr) return { contained: false };
    scopeId = rr.orderId;
  } else if (rule.scope === "global_payouts") {
    scopeId = "";
  }
  if (scopeId == null) return { contained: false };

  const row = await createContainment({
    scopeType: rule.scope,
    scopeId,
    scopeLabel,
    ruleCode: finding.code,
    reason: finding.title,
    findingId: finding.id ?? null,
    amountAtRiskMinor: finding.amountAtRiskMinor ?? null,
    createdBy: "watchdog",
  });
  return { contained: row != null, scopeType: rule.scope };
}

/* -------------------------------------------------------------- release */

/** Release a containment (admin only — enforced at the route via cap). */
export async function releaseContainment(id: string, releasedBy: string, note: string) {
  const row = await db.finContainment.findUnique({ where: { id } });
  if (!row || row.status !== "active") return null;
  return db.finContainment.update({
    where: { id },
    data: { status: "released", releasedAt: new Date(), releasedBy, releaseNote: note.slice(0, 500) },
  });
}

/* ---------------------------------------------------- escalation sweep */

/** Overdue active containments escalate (never auto-release). Returns the
 *  escalated rows so the watchdog can alert on them. */
export async function escalateOverdueContainments(): Promise<{ id: string; scopeType: string; ruleCode: string; reviewDueAt: Date }[]> {
  const overdue = await db.finContainment.findMany({
    where: { status: "active", reviewDueAt: { lt: new Date() } },
    take: 50,
  });
  const escalated: { id: string; scopeType: string; ruleCode: string; reviewDueAt: Date }[] = [];
  for (const c of overdue) {
    // Escalate the linked finding once (severity never silently lowered).
    if (c.findingId) {
      await db.finFinding
        .update({
          where: { id: c.findingId },
          data: { severity: "critical", escalatedAt: new Date(), status: "escalated" },
        })
        .catch(() => undefined);
    }
    await db.activityLog
      .create({
        data: {
          actorType: "system",
          actorLabel: "finint-watchdog",
          action: "finint.containment.overdue",
          entityType: "fin_containment",
          entityId: c.id,
          metaJson: JSON.stringify({
            scopeType: c.scopeType,
            scopeId: c.scopeId,
            ruleCode: c.ruleCode,
            reviewDueAt: c.reviewDueAt.toISOString(),
            note: "Review deadline passed — containment remains ACTIVE until an admin releases it",
          }),
        },
      })
      .catch(() => undefined);
    escalated.push({ id: c.id, scopeType: c.scopeType, ruleCode: c.ruleCode, reviewDueAt: c.reviewDueAt });
  }
  return escalated;
}

/** Summary for the admin center + health computation. */
export async function containmentSummary() {
  const [active, overdue] = await Promise.all([
    db.finContainment.findMany({ where: { status: "active" }, orderBy: { createdAt: "desc" }, take: 100 }),
    db.finContainment.count({ where: { status: "active", reviewDueAt: { lt: new Date() } } }),
  ]);
  const globalPause = active.find((c) => c.scopeType === "global_payouts") ?? null;
  return {
    activeCount: active.length,
    overdueCount: overdue,
    globalPause,
    sellersHeld: active.filter((c) => c.scopeType === "seller_payouts").length,
    ordersHeld: active.filter((c) => c.scopeType === "order_refunds").length,
    rows: active,
  };
}

/** Stale-scan constant shared with the orchestrator. */
export const CONTAINMENT_STALE_MS = STALE_SCAN_MS;
