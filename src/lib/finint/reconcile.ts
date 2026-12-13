/**
 * finint/reconcile.ts — FINANCIAL INTEGRITY WATCHDOG: Pillar C (external
 * PSP / settlement reconciliation) + reconciliation STATUS MODEL.
 * ----------------------------------------------------------------------------
 * The internal ledger cannot prove a PSP actually received or returned
 * money. This pillar compares NOMOFEE's internal records against the
 * provider-facing evidence that exists in the system (PaymentGroup,
 * PaymentWebhookLog, PspRefundRecord, Payout.providerRef) and — critically —
 * reports HONEST status for everything that cannot be verified yet:
 *
 *   REAL_PROVIDER_VERIFIED — evidence from a live PSP adapter exists.
 *   SIMULATED             — verified against the sandbox mock PSP only.
 *   NOT_CONFIGURED        — no adapter / no settlement feed (e.g. bank
 *                           settlement reports): unverifiable today.
 *
 * A green ledger alone never marks reconciliation healthy (project spec
 * §14). READ-ONLY like the rest of the watchdog.
 */
import { db } from "@/lib/db";
import { Prisma } from "@prisma/client";
import { isRealPspActive } from "@/lib/psp-availability";
import { resolvePayoutMode, PSP_PAYOUT_MODE_SETTING_KEY } from "@/lib/psp-adapter";
import type { CheckOutcome, FinFindingDraft } from "./verify";

const n = (v: unknown): number => (typeof v === "bigint" ? Number(v) : Number(v ?? 0));

/* ------------------------------------------------------ status vocabulary */

export type ReconciliationMode = "REAL_PROVIDER_VERIFIED" | "SIMULATED" | "NOT_CONFIGURED";

export interface ReconciliationStatus {
  /** Payment-capture reconciliation state. */
  payments: ReconciliationMode;
  /** PSP fee reconciliation state (L-07: real contract pending real PSP). */
  fees: ReconciliationMode;
  /** PSP refund execution reconciliation state. */
  refunds: ReconciliationMode;
  /** Seller payout execution reconciliation state. */
  payouts: ReconciliationMode;
  /** Settlement-report reconciliation (needs provider settlement files). */
  settlement: ReconciliationMode;
  /** True when a real (non-mock) PSP adapter is active. */
  realPspActive: boolean;
  /** Current payout execution mode (manual | transfer | bank_payout). */
  payoutMode: string;
  notes: string[];
}

/** Honest reconciliation posture derived from live configuration — NEVER a
 *  blanket "pass" just because internal records are consistent. */
export async function reconciliationStatus(): Promise<ReconciliationStatus> {
  const realPspActive = await isRealPspActive().catch(() => false);
  let payoutMode = "manual";
  try {
    payoutMode = (await resolvePayoutMode()) ?? "manual";
  } catch {
    payoutMode = "manual";
  }
  const notes: string[] = [];
  if (!realPspActive) {
    notes.push("No real PSP adapter is active — all provider-side verification runs against the sandbox mock PSP (SIMULATED, not a production pass).");
  }
  notes.push("PSP fee authenticity (L-07): pspFeeMinor is outside the webhook HMAC scope; the real-PSP contract must include it (or fetch fees via an authenticated API) before fee reconciliation can be REAL_PROVIDER_VERIFIED.");
  notes.push("Settlement-report reconciliation requires provider settlement files, which no adapter supplies yet (NOT CONFIGURED — no compensating entries are ever auto-created).");
  return {
    payments: realPspActive ? "REAL_PROVIDER_VERIFIED" : "SIMULATED",
    fees: "NOT_CONFIGURED",
    refunds: realPspActive ? "REAL_PROVIDER_VERIFIED" : "SIMULATED",
    payouts: payoutMode === "manual" ? "SIMULATED" : realPspActive ? "REAL_PROVIDER_VERIFIED" : "SIMULATED",
    settlement: "NOT_CONFIGURED",
    realPspActive,
    payoutMode,
    notes,
  };
}

/* ------------------------------------------------------------ C.1 payments */

/** C.1 — every paid order must have exactly one T1 whose GATEWAY debit
 *  equals the order total (the captured payment the seller entitlement,
 *  commission and refunds are all derived from). */
export function checkPaymentCaptureReconciliation(): Promise<CheckOutcome> {
  return (async (): Promise<CheckOutcome> => {
    const t0 = Date.now();
    try {
      const rows = await db.$queryRaw<{
        orderId: string;
        orderNumber: string;
        totalMinor: number;
        t1Count: bigint;
        gatewayDebit: bigint;
      }[]>(Prisma.sql`
        SELECT o.id AS "orderId", o."orderNumber" AS "orderNumber", o."totalMinor",
               COUNT(t.id)::bigint AS "t1Count",
               COALESCE(SUM(CASE WHEN l.direction='debit' AND l."accountCode" LIKE 'GATEWAY:%' THEN l."amountMinor" ELSE 0 END), 0)::bigint AS "gatewayDebit"
        FROM "Order" o
        LEFT JOIN "LedgerTransaction" t ON t."txnType" = 'order_paid' AND t."refType" = 'order' AND t."refId" = o.id
        LEFT JOIN "LedgerLine" l ON l."txnId" = t.id
        WHERE o."paidAt" IS NOT NULL
        GROUP BY o.id, o."orderNumber", o."totalMinor"
        HAVING COUNT(DISTINCT t.id) != 1
            OR COALESCE(SUM(CASE WHEN l.direction='debit' AND l."accountCode" LIKE 'GATEWAY:%' THEN l."amountMinor" ELSE 0 END), 0) != o."totalMinor"
        LIMIT 50`);
      const findings: FinFindingDraft[] = rows.map((r) => ({
        code: n(r.t1Count) === 0 ? "PAID_ORDER_NO_T1" : n(r.t1Count) > 1 ? "PAID_ORDER_DUPLICATE_T1" : "T1_AMOUNT_MISMATCH",
        severity: "critical" as const,
        pillar: "reconciliation" as const,
        title:
          n(r.t1Count) === 0
            ? `Order ${r.orderNumber} is paid but has no order_paid (T1) journal`
            : n(r.t1Count) > 1
              ? `Order ${r.orderNumber} has ${n(r.t1Count)} order_paid journals (expected exactly 1)`
              : `Order ${r.orderNumber}: T1 gateway debit (RM${n(r.gatewayDebit) / 100}) ≠ captured total (RM${r.totalMinor / 100})`,
        subjectType: "order" as const,
        subjectId: r.orderId,
        subjectLabel: r.orderNumber,
        expectedMinor: r.totalMinor,
        actualMinor: n(r.gatewayDebit),
        amountAtRiskMinor: Math.abs(r.totalMinor - n(r.gatewayDebit)),
        evidence: { orderNumber: r.orderNumber, totalMinor: r.totalMinor, t1Count: n(r.t1Count), gatewayDebitMinor: n(r.gatewayDebit) },
      }));
      return { check: "recon.payment_capture", pillar: "reconciliation", findings, examined: rows.length, durationMs: Date.now() - t0 };
    } catch (e) {
      return { check: "recon.payment_capture", pillar: "reconciliation", findings: [], examined: 0, errored: true, error: e instanceof Error ? e.message.slice(0, 300) : String(e), durationMs: Date.now() - t0 };
    }
  })();
}

/** C.1b — a PaymentGroup marked succeeded must have all its paid orders'
 *  T1 gateway debits summing to the group total (webhook amount == ledger). */
export function checkPaymentGroupWebhookAgreement(): Promise<CheckOutcome> {
  return (async (): Promise<CheckOutcome> => {
    const t0 = Date.now();
    try {
      const rows = await db.$queryRaw<{ ref: string; provider: string; groupTotal: number; ledgerDebit: bigint; paidOrders: bigint }[]>(Prisma.sql`
        SELECT g.ref, g.provider, g."totalMinor" AS "groupTotal",
               COALESCE(SUM(l."amountMinor"), 0)::bigint AS "ledgerDebit",
               COUNT(DISTINCT o.id)::bigint AS "paidOrders"
        FROM "PaymentGroup" g
        JOIN "Order" o ON o."paymentGroupId" = g.id AND o."paidAt" IS NOT NULL
        LEFT JOIN "LedgerTransaction" t ON t."txnType" = 'order_paid' AND t."refType" = 'order' AND t."refId" = o.id
        LEFT JOIN "LedgerLine" l ON l."txnId" = t.id AND l.direction = 'debit' AND l."accountCode" LIKE 'GATEWAY:%'
        WHERE g.status = 'succeeded'
        GROUP BY g.ref, g.provider, g."totalMinor"
        HAVING COUNT(DISTINCT o.id) > 0
           AND COALESCE(SUM(l."amountMinor"), 0) != g."totalMinor"
        LIMIT 50`);
      const findings: FinFindingDraft[] = rows.map((r) => ({
        code: "PAYMENT_GROUP_LEDGER_MISMATCH",
        severity: "critical" as const,
        pillar: "reconciliation" as const,
        title: `Payment group ${r.ref} (${r.provider}): succeeded webhook total (RM${r.groupTotal / 100}) ≠ ledger captured (RM${n(r.ledgerDebit) / 100})`,
        subjectType: "payment_group" as const,
        subjectId: r.ref,
        subjectLabel: r.ref,
        expectedMinor: r.groupTotal,
        actualMinor: n(r.ledgerDebit),
        amountAtRiskMinor: Math.abs(r.groupTotal - n(r.ledgerDebit)),
        evidence: { groupRef: r.ref, provider: r.provider, groupTotalMinor: r.groupTotal, ledgerDebitMinor: n(r.ledgerDebit), paidOrders: n(r.paidOrders) },
      }));
      return { check: "recon.payment_group_agreement", pillar: "reconciliation", findings, examined: rows.length, durationMs: Date.now() - t0 };
    } catch (e) {
      return { check: "recon.payment_group_agreement", pillar: "reconciliation", findings: [], examined: 0, errored: true, error: e instanceof Error ? e.message.slice(0, 300) : String(e), durationMs: Date.now() - t0 };
    }
  })();
}

/* ------------------------------------------------------------- C.2 webhooks */

/** C.2 — no webhook may be marked processed unless its signature verified
 *  (the L-07 family guard: unsigned financial data must never move money). */
export function checkWebhookSignatureIntegrity(): Promise<CheckOutcome> {
  return (async (): Promise<CheckOutcome> => {
    const t0 = Date.now();
    try {
      const rows = await db.$queryRaw<{ provider: string; providerRef: string; eventType: string }[]>(Prisma.sql`
        SELECT provider, "providerRef", "eventType"
        FROM "PaymentWebhookLog"
        WHERE processed = true AND "signatureValid" = false
        ORDER BY "createdAt" DESC LIMIT 50`);
      const findings: FinFindingDraft[] = rows.map((r) => ({
        code: "UNSIGNED_WEBHOOK_PROCESSED",
        severity: "critical" as const,
        pillar: "reconciliation" as const,
        title: `${r.provider} webhook ${r.eventType} for ${r.providerRef} was PROCESSED with an invalid signature`,
        subjectType: "payment_group" as const,
        subjectId: r.providerRef,
        subjectLabel: r.providerRef,
        evidence: { provider: r.provider, providerRef: r.providerRef, eventType: r.eventType },
      }));
      return { check: "recon.webhook_signature", pillar: "reconciliation", findings, examined: rows.length, durationMs: Date.now() - t0 };
    } catch (e) {
      return { check: "recon.webhook_signature", pillar: "reconciliation", findings: [], examined: 0, errored: true, error: e instanceof Error ? e.message.slice(0, 300) : String(e), durationMs: Date.now() - t0 };
    }
  })();
}

/* -------------------------------------------------------------- C.3 refunds */

/** C.3 — refund execution evidence: with a REAL PSP active, every processed
 *  refund must carry a provider refund reference (fail-closed L-06 mirror);
 *  provider-side refund records (PspRefundRecord) must agree with the
 *  internal Refund status. Late-payment reconciliation queue health. */
export function checkRefundExecutionEvidence(): Promise<CheckOutcome> {
  return (async (): Promise<CheckOutcome> => {
    const t0 = Date.now();
    try {
      const realPsp = await isRealPspActive().catch(() => false);
      const findings: FinFindingDraft[] = [];

      if (realPsp) {
        const noProviderRef = await db.$queryRaw<{ id: string; orderNumber: string; amountMinor: number }[]>(Prisma.sql`
          SELECT r.id, o."orderNumber" AS "orderNumber", r."amountMinor"
          FROM "Refund" r JOIN "Order" o ON o.id = r."orderId"
          WHERE r.status = 'processed' AND r."pspRefundRef" IS NULL
          LIMIT 50`);
        for (const r of noProviderRef) {
          findings.push({
            code: "REFUND_WITHOUT_PROVIDER_EXECUTION",
            severity: "high",
            pillar: "reconciliation",
            title: `Order ${r.orderNumber}: refund processed with a REAL PSP active but no provider refund reference`,
            subjectType: "refund",
            subjectId: r.id,
            subjectLabel: r.orderNumber,
            amountAtRiskMinor: r.amountMinor,
            evidence: { refundId: r.id, orderNumber: r.orderNumber, amountMinor: r.amountMinor, realPspActive: true },
          });
        }
      }

      // Provider record vs internal status disagreement (mock or real).
      const mismatch = await db.$queryRaw<{ refundId: string; internalStatus: string; providerStatus: string; amountMinor: number; providerAmount: number }[]>(Prisma.sql`
        SELECT rr."refundId", r.status AS "internalStatus", rr.status AS "providerStatus", r."amountMinor", rr."amountMinor" AS "providerAmount"
        FROM "PspRefundRecord" rr JOIN "Refund" r ON r.id = rr."refundId"
        WHERE (rr.status = 'succeeded' AND r.status != 'processed')
           OR (rr."amountMinor" != r."amountMinor")
        LIMIT 50`);
      for (const r of mismatch) {
        findings.push({
          code: "PSP_REFUND_STATUS_MISMATCH",
          severity: "high",
          pillar: "reconciliation",
          title: `Refund ${r.refundId}: internal status '${r.internalStatus}' disagrees with provider record '${r.providerStatus}'${r.amountMinor !== r.providerAmount ? " (amount mismatch too)" : ""}`,
          subjectType: "refund",
          subjectId: r.refundId,
          expectedMinor: r.amountMinor,
          actualMinor: r.providerAmount,
          amountAtRiskMinor: Math.abs(r.amountMinor - r.providerAmount),
          evidence: { refundId: r.refundId, internalStatus: r.internalStatus, providerStatus: r.providerStatus, internalAmount: r.amountMinor, providerAmount: r.providerAmount },
        });
      }

      // Late-payment obligation queue exhaustion (operational reconciliation).
      const exhausted = await db.$queryRaw<{ provider: string; providerRef: string; attempts: number; status: string }[]>(Prisma.sql`
        SELECT provider, "providerRef", attempts, status FROM "PaymentReconciliation"
        WHERE status IN ('requested','processing','unknown') AND attempts >= 8
        LIMIT 25`);
      for (const r of exhausted) {
        findings.push({
          code: "RECON_CASE_EXHAUSTED",
          severity: "medium",
          pillar: "reconciliation",
          title: `Late-payment refund case ${r.providerRef} (${r.provider}) exhausted ${r.attempts} attempts without resolution`,
          subjectType: "payment_group",
          subjectId: r.providerRef,
          subjectLabel: r.providerRef,
          evidence: { provider: r.provider, providerRef: r.providerRef, attempts: r.attempts, status: r.status, runbook: "docs/late-payment-refund-runbook.md" },
        });
      }
      return { check: "recon.refund_execution", pillar: "reconciliation", findings, examined: findings.length, durationMs: Date.now() - t0 };
    } catch (e) {
      return { check: "recon.refund_execution", pillar: "reconciliation", findings: [], examined: 0, errored: true, error: e instanceof Error ? e.message.slice(0, 300) : String(e), durationMs: Date.now() - t0 };
    }
  })();
}

/* -------------------------------------------------------------- C.4 payouts */

/** C.4 — payout execution evidence: provider-executed payout modes require a
 *  providerRef on paid payouts; stuck processing payouts beyond the ops
 *  threshold need investigation. */
export function checkPayoutExecutionEvidence(): Promise<CheckOutcome> {
  return (async (): Promise<CheckOutcome> => {
    const t0 = Date.now();
    try {
      const payoutMode = (await resolvePayoutMode().catch(() => "manual")) ?? "manual";
      const findings: FinFindingDraft[] = [];

      if (payoutMode !== "manual") {
        const noRef = await db.$queryRaw<{ id: string; referenceNo: string; amountMinor: number }[]>(Prisma.sql`
          SELECT id, "referenceNo", "amountMinor" FROM "Payout"
          WHERE status = 'paid' AND ("providerRef" IS NULL OR "providerRef" = '')
          LIMIT 50`);
        for (const r of noRef) {
          findings.push({
            code: "PAYOUT_NO_PROVIDER_REF",
            severity: "medium",
            pillar: "reconciliation",
            title: `Payout ${r.referenceNo} (RM${r.amountMinor / 100}) marked paid with PSP mode '${payoutMode}' but no provider reference`,
            subjectType: "payout",
            subjectId: r.id,
            subjectLabel: r.referenceNo,
            amountAtRiskMinor: r.amountMinor,
            evidence: { payoutId: r.id, referenceNo: r.referenceNo, payoutMode, amountMinor: r.amountMinor },
          });
        }
      }

      const stuck = await db.$queryRaw<{ id: string; referenceNo: string; amountMinor: number; ageHours: number }[]>(Prisma.sql`
        SELECT id, "referenceNo", "amountMinor",
               EXTRACT(EPOCH FROM (now() - "createdAt")) / 3600 AS "ageHours"
        FROM "Payout"
        WHERE status = 'processing' AND "createdAt" < now() - INTERVAL '72 hours'
        LIMIT 25`);
      for (const r of stuck) {
        findings.push({
          code: "PAYOUT_STUCK_PROCESSING",
          severity: "medium",
          pillar: "reconciliation",
          title: `Payout ${r.referenceNo} (RM${r.amountMinor / 100}) stuck in processing for ${Math.floor(n(r.ageHours))}h`,
          subjectType: "payout",
          subjectId: r.id,
          subjectLabel: r.referenceNo,
          amountAtRiskMinor: r.amountMinor,
          evidence: { payoutId: r.id, referenceNo: r.referenceNo, ageHours: Math.floor(n(r.ageHours)), amountMinor: r.amountMinor },
        });
      }
      return { check: "recon.payout_execution", pillar: "reconciliation", findings, examined: findings.length, durationMs: Date.now() - t0 };
    } catch (e) {
      return { check: "recon.payout_execution", pillar: "reconciliation", findings: [], examined: 0, errored: true, error: e instanceof Error ? e.message.slice(0, 300) : String(e), durationMs: Date.now() - t0 };
    }
  })();
}

/** Run ALL Pillar C checks. */
export async function runReconciliationChecks(): Promise<CheckOutcome[]> {
  return Promise.all([
    checkPaymentCaptureReconciliation(),
    checkPaymentGroupWebhookAgreement(),
    checkWebhookSignatureIntegrity(),
    checkRefundExecutionEvidence(),
    checkPayoutExecutionEvidence(),
  ]);
}

/** Setting key the Financial Integrity Center displays for payout mode
 *  provenance (imported here to keep the admin route thin). */
export const PAYOUT_MODE_SETTING_KEY = PSP_PAYOUT_MODE_SETTING_KEY;
