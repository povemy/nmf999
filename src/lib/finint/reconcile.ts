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

/** C.2a — signature-valid webhook events that aged past the processing window
 *  without being applied (crash between commit + fan-out, or the HTTP handler
 *  died before the claim tx). Recovery today is the MANUAL admin payouts
 *  sweep — until ops runs it, a paid order can sit unconfirmed indefinitely
 *  with nobody looking (3-stage audit fix W1-2: this check makes the backlog
 *  VISIBLE on the watchdog board every scan; detection only — money is never
 *  auto-re-fed by the monitor).
 */
export function checkStaleUnprocessedWebhooks(): Promise<CheckOutcome> {
  return (async (): Promise<CheckOutcome> => {
    const t0 = Date.now();
    try {
      const rows = await db.$queryRaw<{ provider: string; providerRef: string; eventType: string; orderId: string | null; ageHours: number }[]>(Prisma.sql`
        SELECT provider, "providerRef", "eventType", "orderId",
               EXTRACT(EPOCH FROM (now() - "createdAt")) / 3600 AS "ageHours"
        FROM "PaymentWebhookLog"
        WHERE processed = false AND "signatureValid" = true
          AND "createdAt" < now() - INTERVAL '1 hour'
          AND "eventType" IN ('payment.succeeded','payment.captured','payment.failed','payout.succeeded','payout.failed')
        ORDER BY "createdAt" ASC LIMIT 25`);
      const findings: FinFindingDraft[] = rows.map((r) => ({
        code: "STALE_UNPROCESSED_WEBHOOK",
        severity: "high" as const,
        pillar: "reconciliation" as const,
        title: `${r.provider} ${r.eventType} for ${r.providerRef} verified but UNPROCESSED for ${Math.floor(n(r.ageHours))}h — awaiting the admin recovery sweep`,
        subjectType: "payment_group" as const,
        subjectId: r.providerRef,
        subjectLabel: r.providerRef,
        evidence: { provider: r.provider, providerRef: r.providerRef, eventType: r.eventType, orderId: r.orderId, ageHours: Math.floor(n(r.ageHours)) },
      }));
      return { check: "recon.webhook_backlog", pillar: "reconciliation", findings, examined: rows.length, durationMs: Date.now() - t0 };
    } catch (e) {
      return { check: "recon.webhook_backlog", pillar: "reconciliation", findings: [], examined: 0, errored: true, error: e instanceof Error ? e.message.slice(0, 300) : String(e), durationMs: Date.now() - t0 };
    }
  })();
}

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
    checkStaleUnprocessedWebhooks(),
    checkRefundExecutionEvidence(),
    checkPayoutExecutionEvidence(),
    checkShippingCostReconciliation(),
    checkSettlementModeCoherence(),
  ]);
}

/* ------------------------------------------- C.5 EasyParcel cost reconciliation */

/** C.5 — EasyParcel master-account shipping-cost reconciliation (payment-
 *  routing hardening Phase 4): every booked easyparcel shipment must carry its
 *  actual-cost reconciliation (T-EP1..4 postings; reconciledAt stamped), and
 *  the order-specific SHIPPING_CLEARING ledger position for that shipment must
 *  net to ZERO (quoted in; actual out; diff returned/collected). A residual
 *  is unexplained money — silent leakage by definition. */
export function checkShippingCostReconciliation(): Promise<CheckOutcome> {
  return (async (): Promise<CheckOutcome> => {
    const t0 = Date.now();
    try {
      const findings: FinFindingDraft[] = [];

      // Unreconciled bookings: booked via the master EasyParcel account but the
      // actual-cost reconciliation never landed (booking-finalize crash etc.),
      // INCLUDING rows stuck in PENDING_BOOKING (claim committed, finalize
      // never ran — the crash-window between TX1 and TX2; 3-stage audit fix:
      // previously invisible to every check until ops tripped over it).
      const unreconciled = await db.$queryRaw<{ id: string; orderId: string; awbNumber: string; quotedShippingMinor: number; ageHours: number; status: string }[]>(Prisma.sql`
        SELECT s.id, s."orderId", s."awbNumber", COALESCE(s."quotedShippingMinor", 0) AS "quotedShippingMinor", s.status,
               EXTRACT(EPOCH FROM (now() - COALESCE(s."bookedAt", s."createdAt"))) / 3600 AS "ageHours"
        FROM "Shipment" s
        WHERE s."providerId" = 'easyparcel'
          AND (
            (s.status IN ('BOOKED','PICKED_UP','IN_TRANSIT','OUT_FOR_DELIVERY','DELIVERED') AND s."reconciledAt" IS NULL AND s."bookedAt" < now() - INTERVAL '1 hour')
            OR (s.status = 'PENDING_BOOKING' AND s."createdAt" < now() - INTERVAL '1 hour')
          )
        LIMIT 25`);
      for (const r of unreconciled) {
        findings.push({
          code: "EASYPARCEL_COST_UNRECONCILED",
          severity: "medium",
          pillar: "reconciliation",
          title: `EasyParcel shipment ${r.awbNumber ?? r.id} booked but its actual-cost reconciliation never completed (${Math.floor(n(r.ageHours))}h)`,
          subjectType: "shipment",
          subjectId: r.id,
          subjectLabel: r.awbNumber ?? r.id,
          amountAtRiskMinor: n(r.quotedShippingMinor),
          evidence: { shipmentId: r.id, awb: r.awbNumber, quotedShippingMinor: n(r.quotedShippingMinor), ageHours: Math.floor(n(r.ageHours)) },
        });
      }

      // Per-shipment clearing residual: credits (charge + shortfall) minus
      // debits (diff-return + settlement) must be exactly zero.
      const residual = await db.$queryRaw<{ shipmentId: string; orderId: string; netMinor: number; awbNumber: string | null }[]>(Prisma.sql`
        SELECT ll."refId" AS "shipmentId", ll."refId" AS "orderId", s."awbNumber",
               SUM(CASE WHEN ll.direction = 'credit' THEN ll."amountMinor" ELSE -ll."amountMinor" END) AS "netMinor"
        FROM "LedgerLine" ll
        JOIN "Shipment" s ON s.id = ll."refId"
        WHERE ll."refType" = 'shipment' AND ll."accountCode" = 'PLATFORM:SHIPPING_CLEARING'
        GROUP BY ll."refId", s."awbNumber"
        HAVING SUM(CASE WHEN ll.direction = 'credit' THEN ll."amountMinor" ELSE -ll."amountMinor" END) <> 0
        LIMIT 25`);
      for (const r of residual) {
        findings.push({
          code: "SHIPMENT_CLEARING_RESIDUAL",
          severity: "high",
          pillar: "reconciliation",
          title: `Shipping clearing for shipment ${r.awbNumber ?? r.shipmentId} nets ${n(r.netMinor)} sen instead of zero — unexplained shipping money`,
          subjectType: "shipment",
          subjectId: r.shipmentId,
          subjectLabel: r.awbNumber ?? r.shipmentId,
          amountAtRiskMinor: Math.abs(n(r.netMinor)),
          evidence: { shipmentId: r.shipmentId, awb: r.awbNumber, netMinor: n(r.netMinor) },
        });
      }
      return { check: "recon.shipping_cost", pillar: "reconciliation", findings, examined: findings.length, durationMs: Date.now() - t0 };
    } catch (e) {
      return { check: "recon.shipping_cost", pillar: "reconciliation", findings: [], examined: 0, errored: true, error: e instanceof Error ? e.message.slice(0, 300) : String(e), durationMs: Date.now() - t0 };
    }
  })();
}

/* --------------------------------- C.6 settlement-mode coherence (double-pay) */

/** C.6 — settlement-mode coherence + the provider-settlement double-payment
 *  guard (payment-routing hardening Phase 5): an order marked
 *  provider-settled (T7 evidence) must carry the matching T7 ledger posting
 *  at the matching amount, and never a settlementMode marker without its
 *  journal. This is the reconciliation-side assertion that a provider-released
 *  entitlement cannot remain withdrawable internally. */
export function checkSettlementModeCoherence(): Promise<CheckOutcome> {
  return (async (): Promise<CheckOutcome> => {
    const t0 = Date.now();
    try {
      const findings: FinFindingDraft[] = [];

      // Orders stamped providerSettled whose T7 journal is missing or whose
      // amount disagrees with the operational marker.
      const settled = await db.$queryRaw<{ id: string; orderNumber: string; providerSettledMinor: number; t7Count: number; t7Minor: number }[]>(Prisma.sql`
        SELECT o.id, o."orderNumber", COALESCE(o."providerSettledMinor", 0) AS "providerSettledMinor",
               COALESCE(t.c, 0) AS "t7Count", COALESCE(t.s, 0) AS "t7Minor"
        FROM "Order" o
        LEFT JOIN (
          SELECT lt."refId" AS rid, COUNT(*) AS c, SUM(ll."amountMinor") AS s
          FROM "LedgerTransaction" lt JOIN "LedgerLine" ll ON ll."txnId" = lt.id
          WHERE lt."txnType" = 'provider_settlement' AND ll."accountCode" LIKE 'SELLER:%' AND ll.direction = 'debit'
          GROUP BY lt."refId"
        ) t ON t.rid = o.id
        WHERE o."providerSettledAt" IS NOT NULL
        LIMIT 50`);
      for (const r of settled) {
        if (n(r.t7Count) === 0) {
          findings.push({
            code: "PROVIDER_SETTLEMENT_LEDGER_MISSING",
            severity: "high",
            pillar: "reconciliation",
            title: `Order ${r.orderNumber} marked provider-settled (RM${n(r.providerSettledMinor) / 100}) with NO matching T7 journal — double-payment guard unverifiable`,
            subjectType: "order",
            subjectId: r.id,
            subjectLabel: r.orderNumber,
            amountAtRiskMinor: n(r.providerSettledMinor),
            evidence: { orderId: r.id, orderNumber: r.orderNumber, providerSettledMinor: n(r.providerSettledMinor) },
          });
        } else if (n(r.t7Minor) !== n(r.providerSettledMinor)) {
          findings.push({
            code: "PROVIDER_SETTLED_AMOUNT_MISMATCH",
            severity: "high",
            pillar: "reconciliation",
            title: `Order ${r.orderNumber} provider-settled marker (RM${n(r.providerSettledMinor) / 100}) disagrees with T7 journals (RM${n(r.t7Minor) / 100})`,
            subjectType: "order",
            subjectId: r.id,
            subjectLabel: r.orderNumber,
            amountAtRiskMinor: Math.abs(n(r.t7Minor) - n(r.providerSettledMinor)),
            evidence: { orderId: r.id, orderNumber: r.orderNumber, providerSettledMinor: n(r.providerSettledMinor), t7Minor: n(r.t7Minor), t7Count: n(r.t7Count) },
          });
        }
      }
      return { check: "recon.settlement_mode", pillar: "reconciliation", findings, examined: findings.length, durationMs: Date.now() - t0 };
    } catch (e) {
      return { check: "recon.settlement_mode", pillar: "reconciliation", findings: [], examined: 0, errored: true, error: e instanceof Error ? e.message.slice(0, 300) : String(e), durationMs: Date.now() - t0 };
    }
  })();
}

/** Setting key the Financial Integrity Center displays for payout mode
 *  provenance (imported here to keep the admin route thin). */
export const PAYOUT_MODE_SETTING_KEY = PSP_PAYOUT_MODE_SETTING_KEY;
