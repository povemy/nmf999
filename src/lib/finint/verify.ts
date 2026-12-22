/**
 * finint/verify.ts — FINANCIAL INTEGRITY WATCHDOG: Pillar A (double-entry
 * ledger verification) + Pillar B (independent business-logic verification).
 * ----------------------------------------------------------------------------
 * INDEPENDENCE RULE (project spec §3.2): this module must NOT call the same
 * calculation functions it audits (walletTruth, openRefundReserveMinor,
 * deriveCommissionReversal…). Every expected value is re-derived HERE from
 * the underlying posted data with independent SQL aggregations (BigInt
 * arithmetic), so a bug in the application's calculation cannot hide behind
 * the watchdog agreeing with it.
 *
 * READ-ONLY: nothing in this module writes financial data. Findings are
 * plain values returned to the watchdog orchestrator, which records them.
 */
import { db } from "@/lib/db";
import { Prisma } from "@prisma/client";

/* ------------------------------------------------------------------ types */

export type FinSeverity = "critical" | "high" | "medium" | "low";
export type FinPillar = "ledger" | "business" | "reconciliation";

export interface FinFindingDraft {
  code: string;
  severity: FinSeverity;
  pillar: FinPillar;
  title: string;
  subjectType: "wallet" | "order" | "refund" | "payout" | "return" | "payment_group" | "seller" | "global" | "shipment";
  subjectId: string;
  subjectLabel?: string;
  expectedMinor?: number | null;
  actualMinor?: number | null;
  amountAtRiskMinor?: number | null;
  evidence: Record<string, unknown>;
}

export interface CheckOutcome {
  check: string;
  pillar: FinPillar;
  /** Findings raised (pre-dedup). */
  findings: FinFindingDraft[];
  /** Rows examined (for scan summaries). */
  examined: number;
  /** A check that itself THREW is reported as errored — never as a pass. */
  errored?: boolean;
  error?: string;
  /** Execution time (ms). */
  durationMs: number;
}

const n = (v: unknown): number => (typeof v === "bigint" ? Number(v) : Number(v ?? 0));
const iso = (d: Date | string | null | undefined): string | null =>
  d == null ? null : d instanceof Date ? d.toISOString() : String(d);

/** Wrap one check: never throws — a thrown check is an ERRORED outcome. */
async function runCheck(check: string, pillar: FinPillar, fn: () => Promise<{ findings: FinFindingDraft[]; examined: number }>): Promise<CheckOutcome> {
  const t0 = Date.now();
  try {
    const { findings, examined } = await fn();
    return { check, pillar, findings, examined, durationMs: Date.now() - t0 };
  } catch (e) {
    return {
      check,
      pillar,
      findings: [],
      examined: 0,
      errored: true,
      error: e instanceof Error ? e.message.slice(0, 300) : String(e),
      durationMs: Date.now() - t0,
    };
  }
}

/* ============================================================================
 * PILLAR A — DOUBLE-ENTRY LEDGER VERIFICATION
 * ==========================================================================*/

/** A.1 — every posted journal balances (Σdebit == Σcredit), per txn. */
export function checkLedgerTxnBalanced(): Promise<CheckOutcome> {
  return runCheck("ledger.txn_balanced", "ledger", async () => {
    const rows = await db.$queryRaw<{ txnId: string; txnType: string; d: bigint; c: bigint }[]>(Prisma.sql`
      SELECT "txnId",
             MAX(t."txnType") AS "txnType",
             SUM(CASE WHEN direction='debit' THEN "amountMinor" ELSE 0 END)::bigint AS d,
             SUM(CASE WHEN direction='credit' THEN "amountMinor" ELSE 0 END)::bigint AS c
      FROM "LedgerLine" l JOIN "LedgerTransaction" t ON t.id = l."txnId"
      GROUP BY "txnId"
      HAVING SUM(CASE WHEN direction='debit' THEN "amountMinor" ELSE 0 END)
          != SUM(CASE WHEN direction='credit' THEN "amountMinor" ELSE 0 END)
      LIMIT 50`);
    const findings: FinFindingDraft[] = rows.map((r) => ({
      code: "LEDGER_TXN_UNBALANCED",
      severity: "critical" as const,
      pillar: "ledger" as const,
      title: `Journal ${r.txnType} is unbalanced (debits ${n(r.d)} ≠ credits ${n(r.c)})`,
      subjectType: "global" as const,
      subjectId: r.txnId,
      expectedMinor: n(r.d),
      actualMinor: n(r.c),
      amountAtRiskMinor: Math.abs(n(r.d) - n(r.c)),
      evidence: { txnId: r.txnId, txnType: r.txnType, debitMinor: n(r.d), creditMinor: n(r.c) },
    }));
    return { findings, examined: rows.length };
  });
}

/** A.2 — ledger line validity (negative/zero amounts, bad direction/currency).
 *  The new DB CHECK constraints police future writes; the watchdog still
 *  scans for rows that predate the constraints or bypassed them.
 *  ZERO-LINE GUARD EPOCH (2026-12-22): the posting recipes (T1/T5 in
 *  lib/ledger.ts) stopped minting zero-amount lines on this date. The TWO
 *  pre-epoch zero lines (RM0.00 commission reversals, NM-103710/NM-103733)
 *  are grandfathered here — immutable ledger history, resolved findings,
 *  documented as pre-guard artifacts — so they never re-open the incident.
 *  A zero line created ON/AFTER the epoch indicates a recipe regression and
 *  is flagged exactly as before. */
export function checkLedgerLineValidity(): Promise<CheckOutcome> {
  return runCheck("ledger.line_validity", "ledger", async () => {
    const rows = await db.$queryRaw<{ id: string; problem: string }[]>(Prisma.sql`
      SELECT id, CASE
        WHEN "amountMinor" < 0 THEN 'negative_amount'
        WHEN "amountMinor" = 0 AND "createdAt" >= TIMESTAMPTZ '2026-12-22T00:00:00Z' THEN 'zero_amount'
        WHEN direction NOT IN ('debit','credit') THEN 'bad_direction'
        WHEN currency !~ '^[A-Z]{3}$' THEN 'bad_currency'
        ELSE 'other' END AS problem
      FROM "LedgerLine"
      WHERE "amountMinor" < 0
         OR ("amountMinor" = 0 AND "createdAt" >= TIMESTAMPTZ '2026-12-22T00:00:00Z')
         OR direction NOT IN ('debit','credit')
         OR currency !~ '^[A-Z]{3}$'
      LIMIT 100`);
    const findings: FinFindingDraft[] = rows.map((r) => ({
      code: "LEDGER_LINE_INVALID",
      severity: r.problem === "negative_amount" ? "critical" : "high",
      pillar: "ledger",
      title: `Ledger line invalid (${r.problem})`,
      subjectType: "global",
      subjectId: r.id,
      evidence: { lineId: r.id, problem: r.problem },
    }));
    return { findings, examined: rows.length };
  });
}

/** A.3 — wallet cache columns vs INDEPENDENT SQL re-derivation of the ledger
 *  (pending = credits with availableAt > now; available = matured credits −
 *  debits). This deliberately re-implements the projection instead of
 *  calling walletTruth. */
export function checkWalletCacheVsLedger(): Promise<CheckOutcome> {
  return runCheck("ledger.wallet_vs_ledger", "ledger", async () => {
    const rows = await db.$queryRaw<{
      walletId: string;
      sellerEmail: string | null;
      cachedPending: number;
      cachedAvailable: number;
      truthPending: bigint;
      truthAvailable: bigint;
    }[]>(Prisma.sql`
      WITH sums AS (
        SELECT l."walletId" AS wid,
               SUM(CASE WHEN l.direction='credit' AND l."availableAt" > now() THEN l."amountMinor" ELSE 0 END)::bigint AS pending,
               SUM(CASE WHEN l.direction='credit' AND (l."availableAt" IS NULL OR l."availableAt" <= now()) THEN l."amountMinor" ELSE 0 END)::bigint AS matured_credits,
               SUM(CASE WHEN l.direction='debit' THEN l."amountMinor" ELSE 0 END)::bigint AS debits
        FROM "LedgerLine" l
        WHERE l."walletId" IS NOT NULL AND l."accountCode" LIKE 'SELLER:%:PAYABLE'
        GROUP BY l."walletId"
      )
      SELECT w.id AS "walletId", s.email AS "sellerEmail",
             w."pendingMinor" AS "cachedPending", w."availableMinor" AS "cachedAvailable",
             COALESCE(sums.pending, 0) AS "truthPending",
             (COALESCE(sums.matured_credits, 0) - COALESCE(sums.debits, 0)) AS "truthAvailable"
      FROM "Wallet" w
      LEFT JOIN sums ON sums.wid = w.id
      LEFT JOIN "Seller" s ON s.id = w."sellerId"`);
    const findings: FinFindingDraft[] = [];
    for (const r of rows) {
      const truthPending = n(r.truthPending);
      const truthAvailable = n(r.truthAvailable);
      if (r.cachedPending !== truthPending || r.cachedAvailable !== truthAvailable) {
        // Classification (mirrors runLedgerInvariants semantics, derived here
        // independently): totals equal + only pending→available moved = the
        // benign maturity-stale case (a hold matured between cache write and
        // now); anything else is hard drift.
        const totalsEqual = r.cachedPending + r.cachedAvailable === truthPending + truthAvailable;
        const benign = totalsEqual && r.cachedAvailable < truthAvailable && r.cachedPending > truthPending;
        findings.push({
          code: benign ? "WALLET_CACHE_MATURITY_STALE" : "WALLET_CACHE_DRIFT",
          severity: benign ? "low" : "high",
          pillar: "ledger",
          title: benign
            ? `Wallet cache maturity-stale (hold matured since last cache write)`
            : `Wallet cache disagrees with the ledger (${r.cachedAvailable}/${r.cachedPending} cached vs ${truthAvailable}/${truthPending} derived)`,
          subjectType: "wallet",
          subjectId: r.walletId,
          subjectLabel: r.sellerEmail ?? undefined,
          expectedMinor: truthAvailable,
          actualMinor: r.cachedAvailable,
          amountAtRiskMinor: benign ? 0 : Math.abs(truthAvailable - r.cachedAvailable),
          evidence: {
            sellerEmail: r.sellerEmail,
            cachedAvailableMinor: r.cachedAvailable,
            cachedPendingMinor: r.cachedPending,
            derivedAvailableMinor: truthAvailable,
            derivedPendingMinor: truthPending,
            benignMaturityStale: benign,
          },
        });
      }
    }
    return { findings, examined: rows.length };
  });
}

/** A.4 — duplicate semantic ledger events: two journals of the same recipe
 *  type for the same business ref. psp_fee (sequence-suffixed corrections)
 *  and admin_adjustment (repeatable by design) are excluded — their dedup
 *  keys are legal multiples. */
export function checkDuplicateLedgerEvents(): Promise<CheckOutcome> {
  return runCheck("ledger.duplicate_events", "ledger", async () => {
    const rows = await db.$queryRaw<{ txnType: string; refType: string | null; refId: string | null; cnt: bigint }[]>(Prisma.sql`
      SELECT "txnType", "refType", "refId", COUNT(*)::bigint AS cnt
      FROM "LedgerTransaction"
      WHERE "txnType" IN ('order_paid','refund','payout_initiated','payout_confirmed','payout_failed',
                          'affiliate_payout_initiated','affiliate_payout_confirmed','affiliate_payout_failed')
        AND "refType" IS NOT NULL AND "refId" IS NOT NULL
      GROUP BY "txnType", "refType", "refId"
      HAVING COUNT(*) > 1
      LIMIT 50`);
    const findings: FinFindingDraft[] = rows.map((r) => ({
      code: "DUPLICATE_LEDGER_EVENT",
      severity: "critical" as const,
      pillar: "ledger" as const,
      title: `${r.cnt}× ${r.txnType} journals posted for the same ${r.refType}:${r.refId}`,
      subjectType: "global" as const,
      subjectId: `${r.txnType}:${r.refId}`,
      evidence: { txnType: r.txnType, refType: r.refType, refId: r.refId, count: n(r.cnt) },
    }));
    return { findings, examined: rows.length };
  });
}

/* ============================================================================
 * PILLAR B — INDEPENDENT BUSINESS-LOGIC VERIFICATION
 * ==========================================================================*/

/** B.1/B.2 — cumulative refunds must never exceed the captured payment
 *  (+ the frozen seller-borne PSP fee tolerance + the receipted return-shipping
 *  fee allowance when refunds are linked to approved returns — mirrors the
 *  processRefundCore enforcement ceiling, 3-stage audit fix M1-7: the monitor
 *  previously ignored the return-fee allowance and could raise a false-
 *  positive CRITICAL OVER_REFUND on a legitimate refund_topup refund).
 *  Committed = approved or processed. Continuous over-refund regression. */
export function checkOverRefund(): Promise<CheckOutcome> {
  return runCheck("business.over_refund", "business", async () => {
    const rows = await db.$queryRaw<{
      orderId: string;
      orderNumber: string;
      totalMinor: number;
      pspFeeMinor: number;
      returnFeeAllowanceMinor: number;
      committed: bigint;
      processed: bigint;
    }[]>(Prisma.sql`
      SELECT o.id AS "orderId", o."orderNumber" AS "orderNumber", o."totalMinor", o."pspFeeMinor",
             COALESCE((
               SELECT SUM(f) FROM (
                 SELECT DISTINCT rr.id, rr."returnFeeMinor" AS f
                 FROM "ReturnRequest" rr
                 JOIN "Refund" r2 ON r2."returnRequestId" = rr.id AND r2."orderId" = o.id
                 WHERE rr."orderId" = o.id AND COALESCE(rr."returnFeeMinor", 0) > 0
               ) distinct_fees
             ), 0)::int AS "returnFeeAllowanceMinor",
             SUM(CASE WHEN r.status IN ('approved','processed') THEN r."amountMinor" ELSE 0 END)::bigint AS committed,
             SUM(CASE WHEN r.status = 'processed' THEN r."amountMinor" ELSE 0 END)::bigint AS processed
      FROM "Order" o JOIN "Refund" r ON r."orderId" = o.id
      GROUP BY o.id, o."orderNumber", o."totalMinor", o."pspFeeMinor"
      HAVING SUM(CASE WHEN r.status IN ('approved','processed') THEN r."amountMinor" ELSE 0 END)
           > o."totalMinor" + GREATEST(o."pspFeeMinor", 0) + COALESCE((
               SELECT SUM(f) FROM (
                 SELECT DISTINCT rr.id, rr."returnFeeMinor" AS f
                 FROM "ReturnRequest" rr
                 JOIN "Refund" r2 ON r2."returnRequestId" = rr.id AND r2."orderId" = o.id
                 WHERE rr."orderId" = o.id AND COALESCE(rr."returnFeeMinor", 0) > 0
               ) distinct_fees
             ), 0)
      LIMIT 50`);
    const findings: FinFindingDraft[] = rows.map((r) => ({
      code: "OVER_REFUND",
      severity: "critical" as const,
      pillar: "business" as const,
      title: `Order ${r.orderNumber}: committed refunds (RM${n(r.committed) / 100}) exceed captured payment + fee tolerance + return-fee allowance`,
      subjectType: "order" as const,
      subjectId: r.orderId,
      subjectLabel: r.orderNumber,
      expectedMinor: r.totalMinor + Math.max(0, r.pspFeeMinor) + (r.returnFeeAllowanceMinor ?? 0),
      actualMinor: n(r.committed),
      amountAtRiskMinor: Math.max(0, n(r.committed) - (r.totalMinor + Math.max(0, r.pspFeeMinor) + (r.returnFeeAllowanceMinor ?? 0))),
      evidence: {
        orderNumber: r.orderNumber,
        totalMinor: r.totalMinor,
        pspFeeMinor: r.pspFeeMinor,
        returnFeeAllowanceMinor: r.returnFeeAllowanceMinor ?? 0,
        committedRefundMinor: n(r.committed),
        processedRefundMinor: n(r.processed),
      },
    }));
    return { findings, examined: rows.length };
  });
}

/** B.3 — payout eligibility: a seller's currently-available funds must still
 *  cover the INDEPENDENTLY recalculated open-refund reserve (in-flight
 *  payouts already debited `available` legally via T3 at approval).
 *  Underfunding = the platform would absorb a shortfall if those refunds
 *  complete. */
export function checkPayoutReserveFunding(): Promise<CheckOutcome> {
  return runCheck("business.payout_reserve_funding", "business", async () => {
    const rows = await db.$queryRaw<{
      walletId: string;
      sellerEmail: string | null;
      derivedAvailable: bigint;
      openReserve: bigint;
    }[]>(Prisma.sql`
      WITH avail AS (
        SELECT l."walletId" AS wid,
               (SUM(CASE WHEN l.direction='credit' AND (l."availableAt" IS NULL OR l."availableAt" <= now()) THEN l."amountMinor" ELSE 0 END)
              - SUM(CASE WHEN l.direction='debit' THEN l."amountMinor" ELSE 0 END))::bigint AS a
        FROM "LedgerLine" l
        WHERE l."walletId" IS NOT NULL AND l."accountCode" LIKE 'SELLER:%:PAYABLE'
        GROUP BY l."walletId"
      ),
      reserve AS (
        -- Independent re-derivation of the open-refund reserve: full refund
        -- amount of every requested/approved refund on the seller's orders
        -- (conservative upper bound — the L-01 rule).
        SELECT w2.id AS wid, COALESCE(SUM(r."amountMinor"), 0)::bigint AS rsv
        FROM "Wallet" w2
        JOIN "Seller" s2 ON s2.id = w2."sellerId"
        JOIN "Store" st ON st."sellerId" = s2.id
        JOIN "Order" o ON o."storeId" = st.id
        JOIN "Refund" r ON r."orderId" = o.id AND r.status IN ('requested','approved')
        GROUP BY w2.id
      )
      SELECT w.id AS "walletId", s.email AS "sellerEmail", COALESCE(avail.a, 0) AS "derivedAvailable", COALESCE(reserve.rsv, 0) AS "openReserve"
      FROM "Wallet" w
      LEFT JOIN avail ON avail.wid = w.id
      LEFT JOIN reserve ON reserve.wid = w.id
      LEFT JOIN "Seller" s ON s.id = w."sellerId"
      WHERE COALESCE(reserve.rsv, 0) > 0 AND COALESCE(avail.a, 0) - COALESCE(reserve.rsv, 0) < 0`);
    const findings: FinFindingDraft[] = rows.map((r) => ({
      code: "PAYOUT_RESERVE_UNDERFUNDED",
      severity: "high" as const,
      pillar: "business" as const,
      title: `Open refund obligations (RM${n(r.openReserve) / 100}) exceed the seller's derived available funds (RM${n(r.derivedAvailable) / 100})`,
      subjectType: "wallet",
      subjectId: r.walletId,
      subjectLabel: r.sellerEmail ?? undefined,
      expectedMinor: n(r.openReserve),
      actualMinor: n(r.derivedAvailable),
      amountAtRiskMinor: Math.max(0, n(r.openReserve) - n(r.derivedAvailable)),
      evidence: {
        sellerEmail: r.sellerEmail,
        derivedAvailableMinor: n(r.derivedAvailable),
        independentlyDerivedOpenReserveMinor: n(r.openReserve),
        note: "Platform absorbs the shortfall if these refunds complete at current available funds",
      },
    }));
    return { findings, examined: rows.length };
  });
}

/** B.5 — hold-release protection (continuous X-9 regression): a released
 *  T1 hold (availableAt moved off the sentinel) must be JUSTIFIED by an
 *  independent business anchor: courier collection, delivery, receipt, an
 *  explicit payoutReleasedAt marker, a terminal order state, or a
 *  FULL-remaining refund. A partial refund alone never justifies release. */
export function checkHoldReleaseJustified(): Promise<CheckOutcome> {
  return runCheck("business.hold_release_justified", "business", async () => {
    const rows = await db.$queryRaw<{
      orderId: string;
      orderNumber: string;
      status: string;
      availableAt: Date;
      creditMinor: number;
      collectedAt: Date | null;
      deliveredAt: Date | null;
      receivedAt: Date | null;
      payoutReleasedAt: Date | null;
      committedRefunds: bigint;
      totalMinor: number;
      anchors: string[];
    }[]>(Prisma.sql`
      SELECT o.id AS "orderId", o."orderNumber" AS "orderNumber", o.status,
             l."availableAt", l."amountMinor" AS "creditMinor",
             o."collectedAt", o."deliveredAt", o."receivedAt", o."payoutReleasedAt",
             COALESCE((SELECT SUM(r."amountMinor") FROM "Refund" r
                       WHERE r."orderId" = o.id AND r.status IN ('approved','processed')), 0)::bigint AS "committedRefunds",
             o."totalMinor",
             ARRAY_REMOVE(ARRAY[
               CASE WHEN o."collectedAt" IS NOT NULL THEN 'collected' END,
               CASE WHEN o."deliveredAt" IS NOT NULL THEN 'delivered' END,
               CASE WHEN o."receivedAt" IS NOT NULL THEN 'received' END,
               CASE WHEN o."payoutReleasedAt" IS NOT NULL THEN 'payout_released' END
             ], NULL) AS anchors
      FROM "LedgerLine" l
      JOIN "LedgerTransaction" t ON t.id = l."txnId" AND t."txnType" = 'order_paid'
      JOIN "Order" o ON o.id = t."refId"
      WHERE l.direction = 'credit'
        AND l."accountCode" LIKE 'SELLER:%:PAYABLE'
        AND l."availableAt" IS NOT NULL
        AND l."availableAt" < TIMESTAMPTZ '2999-12-31'
        AND o.status NOT IN ('refunded','partially_refunded','cancelled','completed')
      LIMIT 100`);
    const findings: FinFindingDraft[] = [];
    for (const r of rows) {
      const anchors = (r.anchors ?? []) as string[];
      const committed = n(r.committedRefunds);
      // A refund justifies release ONLY when it consumed the full remaining
      // value (the refund-processing full-remaining rule). Partial ≠ release.
      const fullRefund = committed >= r.totalMinor;
      // Legacy time-based holds (pre event-based-hold era) legitimately carry
      // computed dates; treat pre-2026-11 postings as time-based legacy.
      const timeBasedLegacy = r.availableAt.getTime() < new Date("2026-11-01").getTime();
      if (anchors.length === 0 && !fullRefund && !timeBasedLegacy) {
        findings.push({
          code: "HOLD_RELEASE_UNJUSTIFIED",
          severity: "high",
          pillar: "business",
          title: `Order ${r.orderNumber}: payout hold released (RM${r.creditMinor / 100}) without collection/delivery/receipt/full-refund anchor`,
          subjectType: "order",
          subjectId: r.orderId,
          subjectLabel: r.orderNumber,
          expectedMinor: r.creditMinor,
          actualMinor: 0,
          amountAtRiskMinor: r.creditMinor,
          evidence: {
            orderNumber: r.orderNumber,
            orderStatus: r.status,
            lineAvailableAt: iso(r.availableAt),
            creditMinor: r.creditMinor,
            committedRefundMinor: committed,
            totalMinor: r.totalMinor,
            anchorsFound: anchors,
          },
        });
      }
    }
    return { findings, examined: rows.length };
  });
}

/** B.9 — refund/exchange separation (continuous X-10 regression):
 *  (a) refunds linked to exchange-type return requests;
 *  (b) exchanges resolved without replacement dispatch;
 *  (c) returns resolved without a processed refund. */
export function checkExchangeRefundSeparation(): Promise<CheckOutcome> {
  return runCheck("business.exchange_refund_separation", "business", async () => {
    const linked = await db.$queryRaw<{ id: string; orderId: string; orderNumber: string; amountMinor: number; rrType: string; rrStatus: string }[]>(Prisma.sql`
      SELECT r.id, r."orderId", o."orderNumber" AS "orderNumber", r."amountMinor", rr.type AS "rrType", rr.status AS "rrStatus"
      FROM "Refund" r
      JOIN "ReturnRequest" rr ON rr.id = r."returnRequestId"
      JOIN "Order" o ON o.id = r."orderId"
      WHERE rr.type = 'exchange' AND r.status IN ('approved','processed')
      LIMIT 50`);
    const findings: FinFindingDraft[] = linked.map((r) => ({
      code: "EXCHANGE_REFUND_LINKED",
      severity: "critical" as const,
      pillar: "business" as const,
      title: `Order ${r.orderNumber}: refund (RM${r.amountMinor / 100}) linked to an EXCHANGE request — refund+replacement double-dip shape`,
      subjectType: "refund" as const,
      subjectId: r.id,
      subjectLabel: r.orderNumber,
      amountAtRiskMinor: r.amountMinor,
      evidence: { refundId: r.id, orderNumber: r.orderNumber, returnType: r.rrType, returnStatus: r.rrStatus, amountMinor: r.amountMinor },
    }));

    const undispatched = await db.$queryRaw<{ id: string; orderId: string; orderNumber: string; status: string }[]>(Prisma.sql`
      SELECT rr.id, rr."orderId", o."orderNumber" AS "orderNumber", rr.status
      FROM "ReturnRequest" rr JOIN "Order" o ON o.id = rr."orderId"
      WHERE rr.type = 'exchange' AND rr.status = 'resolved' AND rr."replacementDispatchedAt" IS NULL
      LIMIT 50`);
    for (const r of undispatched) {
      findings.push({
        code: "EXCHANGE_RESOLVED_UNDISPATCHED",
        severity: "high",
        pillar: "business",
        title: `Order ${r.orderNumber}: exchange resolved without replacement dispatch`,
        subjectType: "return",
        subjectId: r.id,
        subjectLabel: r.orderNumber,
        evidence: { returnRequestId: r.id, orderNumber: r.orderNumber, status: r.status },
      });
    }

    const unresolvedReturns = await db.$queryRaw<{ id: string; orderId: string; orderNumber: string; status: string }[]>(Prisma.sql`
      SELECT rr.id, rr."orderId", o."orderNumber" AS "orderNumber", rr.status
      FROM "ReturnRequest" rr JOIN "Order" o ON o.id = rr."orderId"
      WHERE rr.type = 'return' AND rr.status = 'resolved'
        AND NOT EXISTS (SELECT 1 FROM "Refund" r WHERE r."returnRequestId" = rr.id AND r.status = 'processed')
      LIMIT 50`);
    for (const r of unresolvedReturns) {
      findings.push({
        code: "RETURN_RESOLVED_WITHOUT_REFUND",
        severity: "high",
        pillar: "business",
        title: `Order ${r.orderNumber}: return resolved without a processed refund`,
        subjectType: "return",
        subjectId: r.id,
        subjectLabel: r.orderNumber,
        evidence: { returnRequestId: r.id, orderNumber: r.orderNumber, status: r.status },
      });
    }
    return { findings, examined: linked.length + undispatched.length + unresolvedReturns.length };
  });
}

/** B.6 — duplicate financial operations (semantic duplicates the ledger's
 *  dedup keys cannot see): two processed refunds for the same return
 *  request, duplicate replacement dispatches, duplicate restocks. */
export function checkDuplicateOperations(): Promise<CheckOutcome> {
  return runCheck("business.duplicate_operations", "business", async () => {
    const findings: FinFindingDraft[] = [];

    // Two processed refunds linked to the same return request.
    const dupRefundReturn = await db.$queryRaw<{ returnRequestId: string; cnt: bigint; total: bigint }[]>(Prisma.sql`
      SELECT r."returnRequestId", COUNT(*)::bigint AS cnt, SUM(r."amountMinor")::bigint AS total
      FROM "Refund" r
      WHERE r.status = 'processed' AND r."returnRequestId" IS NOT NULL
      GROUP BY r."returnRequestId" HAVING COUNT(*) > 1 LIMIT 50`);
    for (const r of dupRefundReturn) {
      findings.push({
        code: "DUPLICATE_REFUND_FOR_RETURN",
        severity: "critical",
        pillar: "business",
        title: `${n(r.cnt)} processed refunds for one return request (RM${n(r.total) / 100} total)`,
        subjectType: "return",
        subjectId: r.returnRequestId,
        amountAtRiskMinor: n(r.total),
        evidence: { returnRequestId: r.returnRequestId, processedRefundCount: n(r.cnt), totalMinor: n(r.total) },
      });
    }

    // Duplicate replacement dispatches per exchange (X-3 regression).
    const dupDispatch = await db.$queryRaw<{ refId: string; cnt: bigint; delta: bigint }[]>(Prisma.sql`
      SELECT "refId", COUNT(*)::bigint AS cnt, SUM(delta)::bigint AS delta
      FROM "InventoryLog"
      WHERE reason = 'exchange_replacement' AND "refId" IS NOT NULL
      GROUP BY "refId" HAVING COUNT(*) > 1 OR SUM(delta) < -1
      LIMIT 50`);
    for (const r of dupDispatch) {
      findings.push({
        code: "DUPLICATE_REPLACEMENT_DISPATCH",
        severity: "high",
        pillar: "business",
        title: `Exchange ${r.refId}: ${n(r.cnt)} replacement dispatch log(s), net stock delta ${n(r.delta)}`,
        subjectType: "return",
        subjectId: r.refId ?? "",
        evidence: { returnRequestId: r.refId, logCount: n(r.cnt), netStockDelta: n(r.delta) },
      });
    }

    // Duplicate restock for the same refund (N-1 regression shape).
    const dupRestock = await db.$queryRaw<{ refId: string; cnt: bigint }[]>(Prisma.sql`
      SELECT "refId", COUNT(*)::bigint AS cnt
      FROM "InventoryLog"
      WHERE reason = 'refund_restock' AND "refId" IS NOT NULL
      GROUP BY "refId" HAVING COUNT(*) > 1 LIMIT 50`);
    for (const r of dupRestock) {
      findings.push({
        code: "DUPLICATE_REFUND_RESTOCK",
        severity: "medium",
        pillar: "business",
        title: `Refund ${r.refId}: ${n(r.cnt)} restock log entries (one physical return must restock once)`,
        subjectType: "refund",
        subjectId: r.refId ?? "",
        evidence: { refundId: r.refId, restockLogCount: n(r.cnt) },
      });
    }
    return { findings, examined: dupRefundReturn.length + dupDispatch.length + dupRestock.length };
  });
}

/** B.8 — negative available balances must be justified by the frozen
 *  seller-borne PSP fee exposure (T8 / L-03 policy): |negative| may not
 *  exceed the seller's total psp_charge debits. */
export function checkNegativeBalanceJustified(): Promise<CheckOutcome> {
  return runCheck("business.negative_balance_justified", "business", async () => {
    const rows = await db.$queryRaw<{
      walletId: string;
      sellerEmail: string | null;
      derivedAvailable: bigint;
      pspChargeDebits: bigint;
    }[]>(Prisma.sql`
      WITH avail AS (
        SELECT l."walletId" AS wid,
               (SUM(CASE WHEN l.direction='credit' AND (l."availableAt" IS NULL OR l."availableAt" <= now()) THEN l."amountMinor" ELSE 0 END)
              - SUM(CASE WHEN l.direction='debit' THEN l."amountMinor" ELSE 0 END))::bigint AS a
        FROM "LedgerLine" l
        WHERE l."walletId" IS NOT NULL AND l."accountCode" LIKE 'SELLER:%:PAYABLE'
        GROUP BY l."walletId"
      ),
      psp AS (
        SELECT l."walletId" AS wid, SUM(l."amountMinor")::bigint AS p
        FROM "LedgerLine" l
        JOIN "LedgerTransaction" t ON t.id = l."txnId" AND t."txnType" = 'psp_charge'
        WHERE l.direction = 'debit' AND l."walletId" IS NOT NULL
        GROUP BY l."walletId"
      )
      SELECT w.id AS "walletId", s.email AS "sellerEmail", COALESCE(avail.a, 0) AS "derivedAvailable", COALESCE(psp.p, 0) AS "pspChargeDebits"
      FROM "Wallet" w
      LEFT JOIN avail ON avail.wid = w.id
      LEFT JOIN psp ON psp.wid = w.id
      LEFT JOIN "Seller" s ON s.id = w."sellerId"
      WHERE COALESCE(avail.a, 0) < 0
        AND COALESCE(psp.p, 0) + COALESCE(avail.a, 0) < 0
      LIMIT 50`);
    const findings: FinFindingDraft[] = rows.map((r) => ({
      code: "UNJUSTIFIED_NEGATIVE_BALANCE",
      severity: "high" as const,
      pillar: "business" as const,
      title: `Seller balance negative (RM${n(r.derivedAvailable) / 100}) beyond PSP-fee justification (RM${n(r.pspChargeDebits) / 100} charged)`,
      subjectType: "wallet" as const,
      subjectId: r.walletId,
      subjectLabel: r.sellerEmail ?? undefined,
      expectedMinor: -Math.min(0, n(r.pspChargeDebits)),
      actualMinor: n(r.derivedAvailable),
      amountAtRiskMinor: Math.abs(n(r.derivedAvailable) + n(r.pspChargeDebits)),
      evidence: {
        sellerEmail: r.sellerEmail,
        derivedAvailableMinor: n(r.derivedAvailable),
        pspChargeDebitMinor: n(r.pspChargeDebits),
        policy: "Only frozen seller-borne PSP fees may drive a negative balance (L-03)",
      },
    }));
    return { findings, examined: rows.length };
  });
}

/** B.7 — ledger/business-state coherence for refunds and payouts:
 *  processed refunds must have exactly one T5 journal; paid/failed payouts
 *  must have T4/T4f; processing payouts must have T3. */
export function checkMoneyStateLedgerCoherence(): Promise<CheckOutcome> {
  return runCheck("business.money_state_coherence", "business", async () => {
    const findings: FinFindingDraft[] = [];

    const refundNoT5 = await db.$queryRaw<{ id: string; orderId: string; orderNumber: string; amountMinor: number }[]>(Prisma.sql`
      SELECT r.id, r."orderId", o."orderNumber" AS "orderNumber", r."amountMinor"
      FROM "Refund" r JOIN "Order" o ON o.id = r."orderId"
      WHERE r.status = 'processed'
        AND NOT EXISTS (SELECT 1 FROM "LedgerTransaction" t WHERE t."dedupKey" = 'refund:refund:' || r.id)
      LIMIT 50`);
    for (const r of refundNoT5) {
      findings.push({
        code: "REFUND_LEDGER_MISSING",
        severity: "critical",
        pillar: "business",
        title: `Order ${r.orderNumber}: refund marked processed (RM${r.amountMinor / 100}) with NO T5 ledger journal`,
        subjectType: "refund",
        subjectId: r.id,
        subjectLabel: r.orderNumber,
        amountAtRiskMinor: r.amountMinor,
        evidence: { refundId: r.id, orderNumber: r.orderNumber, amountMinor: r.amountMinor, expectedDedupKey: `refund:refund:${r.id}` },
      });
    }

    const payoutRows = await db.$queryRaw<{ id: string; referenceNo: string; status: string; amountMinor: number; sellerEmail: string | null }[]>(Prisma.sql`
      SELECT p.id, p."referenceNo", p.status, p."amountMinor", s.email AS "sellerEmail"
      FROM "Payout" p JOIN "Wallet" w ON w.id = p."walletId" JOIN "Seller" s ON s.id = w."sellerId"
      WHERE (p.status IN ('processing','paid','failed') AND NOT EXISTS (SELECT 1 FROM "LedgerTransaction" t WHERE t."dedupKey" = 'payout_initiated:payout:' || p.id))
         OR (p.status = 'paid' AND NOT EXISTS (SELECT 1 FROM "LedgerTransaction" t WHERE t."dedupKey" = 'payout_confirmed:payout:' || p.id))
         OR (p.status = 'failed' AND NOT EXISTS (SELECT 1 FROM "LedgerTransaction" t WHERE t."dedupKey" = 'payout_failed:payout:' || p.id))
      LIMIT 50`);
    for (const p of payoutRows) {
      findings.push({
        code: "PAYOUT_LEDGER_MISSING",
        severity: "critical",
        pillar: "business",
        title: `Payout ${p.referenceNo} (${p.status}, RM${p.amountMinor / 100}) is missing its expected ledger journal`,
        subjectType: "payout",
        subjectId: p.id,
        subjectLabel: p.referenceNo,
        amountAtRiskMinor: p.amountMinor,
        evidence: {
          payoutId: p.id,
          referenceNo: p.referenceNo,
          sellerEmail: p.sellerEmail,
          status: p.status,
          amountMinor: p.amountMinor,
          expected:
            p.status === "processing" ? "payout_initiated (T3)"
            : p.status === "paid" ? "payout_initiated + payout_confirmed (T3+T4)"
            : "payout_initiated + payout_failed (T3+T4f)",
        },
      });
    }
    return { findings, examined: refundNoT5.length + payoutRows.length };
  });
}

/** B operational — approved-but-unprocessed refunds stuck beyond 48h. */
export function checkStuckApprovedRefunds(): Promise<CheckOutcome> {
  return runCheck("business.stuck_approved_refunds", "business", async () => {
    const rows = await db.$queryRaw<{ id: string; orderId: string; orderNumber: string; amountMinor: number; ageHours: number }[]>(Prisma.sql`
      SELECT r.id, r."orderId", o."orderNumber" AS "orderNumber", r."amountMinor",
             EXTRACT(EPOCH FROM (now() - r."updatedAt")) / 3600 AS "ageHours"
      FROM "Refund" r JOIN "Order" o ON o.id = r."orderId"
      WHERE r.status = 'approved' AND r."updatedAt" < now() - INTERVAL '48 hours'
      LIMIT 50`);
    const findings: FinFindingDraft[] = rows.map((r) => ({
      code: "STUCK_APPROVED_REFUND",
      severity: "medium" as const,
      pillar: "business" as const,
      title: `Order ${r.orderNumber}: approved refund (RM${r.amountMinor / 100}) unprocessed for ${Math.floor(n(r.ageHours))}h`,
      subjectType: "refund" as const,
      subjectId: r.id,
      subjectLabel: r.orderNumber,
      amountAtRiskMinor: r.amountMinor,
      evidence: { refundId: r.id, orderNumber: r.orderNumber, ageHours: Math.floor(n(r.ageHours)), amountMinor: r.amountMinor },
    }));
    return { findings, examined: rows.length };
  });
}

/** B — THREE-WAY ALLOCATION / SHIPPING RESERVE verification (2026-12-14,
 *  spec §13.1/§13.2/§13.4). INDEPENDENT re-derivation from the ledger —
 *  never reads the ShippingReserve state row's numbers as truth; the row is
 *  the projection being audited:
 *
 *  1. T1 SPLIT INVARIANT per new-model order (reserve row exists):
 *     gateway debit === sellerPayable + commission + shippingReserve credit
 *     (+ affiliate/psp legs) — captured payment fully explained.
 *  2. RESERVE EQUATION per order (spec §13.4):
 *     ledger SHIPPING_RESERVE balance (order-scoped lines)
 *       = allocated − consumed(T-EP1 reserve legs) − refunded(T5 legs)
 *       and the state row must agree with the ledger-derived figures.
 *  3. NO FABRICATION: zero buyer-funded shipping ⇒ no reserve row, no
 *     reserve lines (SHIPPING_RESERVE balance for orders without a row = 0).
 *  4. NO DUPLICATE CONSUMPTION: > 1 shipping_charge journal per shipment.
 *  5. NOT WITHDRAWABLE: SHIPPING_RESERVE lines never carry a walletId (the
 *     account lives outside every seller wallet projection).
 *  Legacy orders (pre-cutover, no row) are excluded by construction — their
 *  shipping sits folded inside seller payable under the immutable Option B
 *  journals (documented posture, spec §14; nothing is backfilled). */
export function checkShippingReserve(): Promise<CheckOutcome> {
  return runCheck("business.shipping_reserve", "business", async () => {
    const findings: FinFindingDraft[] = [];

    // ---- (1) T1 split invariant for every reserve-bearing order -----------
    const splitRows = await db.$queryRaw<{
      orderId: string; orderNumber: string; totalMinor: number;
      gatewayDebit: bigint; sellerCredit: bigint; commissionCredit: bigint;
      reserveCredit: bigint; affiliateCredit: bigint; pspCredit: bigint;
    }[]>(Prisma.sql`
      SELECT o.id AS "orderId", o."orderNumber", o."totalMinor",
             COALESCE(SUM(CASE WHEN l.direction = 'debit' THEN l."amountMinor" ELSE 0 END), 0)::bigint AS "gatewayDebit",
             COALESCE(SUM(CASE WHEN l."accountCode" LIKE 'SELLER:%' AND l.direction = 'credit' THEN l."amountMinor" ELSE 0 END), 0)::bigint AS "sellerCredit",
             COALESCE(SUM(CASE WHEN l."accountCode" = 'PLATFORM:REVENUE_COMMISSION' AND l.direction = 'credit' THEN l."amountMinor" ELSE 0 END), 0)::bigint AS "commissionCredit",
             COALESCE(SUM(CASE WHEN l."accountCode" = 'PLATFORM:SHIPPING_RESERVE' AND l.direction = 'credit' THEN l."amountMinor" ELSE 0 END), 0)::bigint AS "reserveCredit",
             COALESCE(SUM(CASE WHEN l."accountCode" = 'PLATFORM:AFFILIATE_LIABILITY' AND l.direction = 'credit' THEN l."amountMinor" ELSE 0 END), 0)::bigint AS "affiliateCredit",
             COALESCE(SUM(CASE WHEN l."accountCode" = 'PLATFORM:PSP_PASS_THROUGH' AND l.direction = 'credit' THEN l."amountMinor" ELSE 0 END), 0)::bigint AS "pspCredit"
      FROM "Order" o
      JOIN "LedgerTransaction" t ON t."refType" = 'order' AND t."refId" = o.id AND t."txnType" = 'order_paid'
      JOIN "LedgerLine" l ON l."txnId" = t.id
      WHERE EXISTS (SELECT 1 FROM "ShippingReserve" sr WHERE sr."orderId" = o.id)
      GROUP BY o.id, o."orderNumber", o."totalMinor"
      HAVING COALESCE(SUM(CASE WHEN l.direction = 'debit' THEN l."amountMinor" ELSE 0 END), 0)
          <> COALESCE(SUM(CASE WHEN l.direction = 'credit' THEN l."amountMinor" ELSE 0 END), 0)
          OR COALESCE(SUM(CASE WHEN l."accountCode" LIKE 'SELLER:%' AND l.direction = 'credit' THEN l."amountMinor" ELSE 0 END), 0)
           + COALESCE(SUM(CASE WHEN l."accountCode" = 'PLATFORM:REVENUE_COMMISSION' AND l.direction = 'credit' THEN l."amountMinor" ELSE 0 END), 0)
           + COALESCE(SUM(CASE WHEN l."accountCode" = 'PLATFORM:SHIPPING_RESERVE' AND l.direction = 'credit' THEN l."amountMinor" ELSE 0 END), 0)
           + COALESCE(SUM(CASE WHEN l."accountCode" = 'PLATFORM:AFFILIATE_LIABILITY' AND l.direction = 'credit' THEN l."amountMinor" ELSE 0 END), 0)
           + COALESCE(SUM(CASE WHEN l."accountCode" = 'PLATFORM:PSP_PASS_THROUGH' AND l.direction = 'credit' THEN l."amountMinor" ELSE 0 END), 0)
          <> COALESCE(SUM(CASE WHEN l.direction = 'debit' THEN l."amountMinor" ELSE 0 END), 0)
      LIMIT 50`);
    for (const r of splitRows) {
      const explained =
        n(r.sellerCredit) + n(r.commissionCredit) + n(r.reserveCredit) + n(r.affiliateCredit) + n(r.pspCredit);
      findings.push({
        code: "SHIP_ALLOC_UNEXPLAINED",
        severity: "critical",
        pillar: "business",
        title: `Order ${r.orderNumber}: captured payment (RM${n(r.gatewayDebit) / 100}) not fully explained by seller+commission+reserve+affiliate+psp (RM${explained / 100})`,
        subjectType: "order",
        subjectId: r.orderId,
        subjectLabel: r.orderNumber,
        amountAtRiskMinor: Math.abs(n(r.gatewayDebit) - explained),
        evidence: {
          orderNumber: r.orderNumber, totalMinor: r.totalMinor, gatewayDebitMinor: n(r.gatewayDebit),
          sellerCreditMinor: n(r.sellerCredit), commissionCreditMinor: n(r.commissionCredit),
          reserveCreditMinor: n(r.reserveCredit), affiliateCreditMinor: n(r.affiliateCredit), pspCreditMinor: n(r.pspCredit),
        },
      });
    }

    // ---- (2) reserve equation: ledger balance vs the state row ------------
    const equationRows = await db.$queryRaw<{
      orderId: string; orderNumber: string; allocatedMinor: number; consumedMinor: number;
      refundedMinor: number; releasedMinor: number; ledgerBalance: bigint;
    }[]>(Prisma.sql`
      SELECT sr."orderId", sr."orderNumber", sr."allocatedMinor", sr."consumedMinor",
             sr."refundedMinor", sr."releasedMinor",
             COALESCE((
               SELECT SUM(CASE WHEN l.direction = 'credit' THEN l."amountMinor" ELSE -l."amountMinor" END)
               FROM "LedgerLine" l
               JOIN "LedgerTransaction" t ON t.id = l."txnId"
               WHERE l."accountCode" = 'PLATFORM:SHIPPING_RESERVE'
                 AND (
                   (t."refType" = 'order' AND t."refId" = sr."orderId")
                   OR (t."refType" = 'shipment' AND EXISTS (
                     SELECT 1 FROM "Shipment" s WHERE s.id = t."refId" AND s."orderId" = sr."orderId"
                   ))
                 )
             ), 0)::bigint AS "ledgerBalance"
      FROM "ShippingReserve" sr
      LIMIT 100`);
    let examined = equationRows.length;
    for (const r of equationRows) {
      // EQUATION (spec §13.4): remaining = allocated − consumed − refunded.
      // releasedMinor is descriptive (the unused buffer returned/retained
      // out of the CONSUMED amount via T-EP2/-R) — subtracting it would
      // double-count and drive legitimate states negative.
      const rowRemaining = r.allocatedMinor - r.consumedMinor - r.refundedMinor;
      if (rowRemaining < 0) {
        findings.push({
          code: "SHIP_RESERVE_NEGATIVE",
          severity: "critical",
          pillar: "business",
          title: `Order ${r.orderNumber}: shipping reserve state went negative (remaining RM${rowRemaining / 100})`,
          subjectType: "order",
          subjectId: r.orderId,
          subjectLabel: r.orderNumber,
          amountAtRiskMinor: Math.abs(rowRemaining),
          evidence: { orderNumber: r.orderNumber, ...pickRow(r) },
        });
        continue;
      }
      if (n(r.ledgerBalance) !== rowRemaining) {
        findings.push({
          code: "SHIP_RESERVE_IMBALANCE",
          severity: "high",
          pillar: "business",
          title: `Order ${r.orderNumber}: shipping reserve state (RM${rowRemaining / 100}) disagrees with the ledger balance (RM${n(r.ledgerBalance) / 100})`,
          subjectType: "order",
          subjectId: r.orderId,
          subjectLabel: r.orderNumber,
          amountAtRiskMinor: Math.abs(n(r.ledgerBalance) - rowRemaining),
          evidence: { orderNumber: r.orderNumber, ledgerBalanceMinor: n(r.ledgerBalance), ...pickRow(r) },
        });
      }
      if (n(r.ledgerBalance) < 0) {
        findings.push({
          code: "SHIP_RESERVE_OVERDRAWN",
          severity: "critical",
          pillar: "business",
          title: `Order ${r.orderNumber}: SHIPPING_RESERVE ledger balance is negative (RM${n(r.ledgerBalance) / 100}) — consumed/refunded beyond the buyer-funded allocation`,
          subjectType: "order",
          subjectId: r.orderId,
          subjectLabel: r.orderNumber,
          amountAtRiskMinor: Math.abs(n(r.ledgerBalance)),
          evidence: { orderNumber: r.orderNumber, ledgerBalanceMinor: n(r.ledgerBalance), ...pickRow(r) },
        });
      }
    }

    // ---- (3) fabrication: reserve lines for orders with NO reserve row -----
    const fabricated = await db.$queryRaw<{ orderId: string; orderNumber: string; net: bigint }[]>(Prisma.sql`
      SELECT o.id AS "orderId", o."orderNumber", COALESCE(SUM(
        CASE WHEN l."accountCode" = 'PLATFORM:SHIPPING_RESERVE' THEN
          CASE WHEN l.direction = 'credit' THEN l."amountMinor" ELSE -l."amountMinor" END ELSE 0 END
      ), 0)::bigint AS net
      FROM "Order" o
      JOIN "LedgerTransaction" t ON t."refType" = 'order' AND t."refId" = o.id
      JOIN "LedgerLine" l ON l."txnId" = t.id
      WHERE NOT EXISTS (SELECT 1 FROM "ShippingReserve" sr WHERE sr."orderId" = o.id)
        AND o."shippingMinor" = 0
        AND EXISTS (SELECT 1 FROM "LedgerLine" l2 WHERE l2."txnId" = t.id AND l2."accountCode" = 'PLATFORM:SHIPPING_RESERVE')
      GROUP BY o.id, o."orderNumber"
      LIMIT 20`);
    for (const f of fabricated) {
      findings.push({
        code: "SHIP_RESERVE_FABRICATED",
        severity: "high",
        pillar: "business",
        title: `Order ${f.orderNumber}: SHIPPING_RESERVE lines exist although the buyer paid no shipping (net RM${n(f.net) / 100})`,
        subjectType: "order",
        subjectId: f.orderId,
        subjectLabel: f.orderNumber,
        amountAtRiskMinor: Math.abs(n(f.net)),
        evidence: { orderNumber: f.orderNumber, netReserveMinor: n(f.net) },
      });
    }

    // ---- (4) missing allocation: the capture path skipped the reserve split
    //         for a NEW-MODEL order. Cutover signal is LEDGER-DERIVED, not a
    //         timestamp: a paid order with buyer-funded shipping whose T1
    //         SELLER credit is EXACTLY Σitems.sellerNetMinor − shipping (the
    //         new-model seller credit) MUST also carry a reserve row+credit —
    //         if it doesn't, the reserve leg of the split was dropped.
    //         Legacy T1s (seller credit = ΣsellerNet with shipping folded in,
    //         the immutable Option B shape) are the DOCUMENTED historical
    //         posture — never findings, never backfilled (spec §1/§14). ------
    const missing = await db.$queryRaw<{ orderId: string; orderNumber: string; shippingMinor: number; sellerNetItems: bigint; sellerCredit: bigint }[]>(Prisma.sql`
      SELECT o.id AS "orderId", o."orderNumber", o."shippingMinor",
             (SELECT COALESCE(SUM(i."sellerNetMinor"), 0) FROM "OrderItem" i WHERE i."orderId" = o.id)::bigint AS "sellerNetItems",
             COALESCE((
               SELECT SUM(l."amountMinor") FROM "LedgerLine" l
               JOIN "LedgerTransaction" t ON t.id = l."txnId" AND t."txnType" = 'order_paid' AND t."refType" = 'order' AND t."refId" = o.id
               WHERE l."accountCode" LIKE 'SELLER:%' AND l.direction = 'credit'
             ), 0)::bigint AS "sellerCredit"
      FROM "Order" o
      WHERE o."shippingMinor" > 0 AND o."paidAt" IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM "ShippingReserve" sr WHERE sr."orderId" = o.id)
        AND NOT EXISTS (SELECT 1 FROM "LedgerLine" l JOIN "LedgerTransaction" t2 ON t2.id = l."txnId"
                        WHERE t2."refType" = 'order' AND t2."refId" = o.id AND l."accountCode" = 'PLATFORM:SHIPPING_RESERVE')
        AND COALESCE((
               SELECT SUM(l."amountMinor") FROM "LedgerLine" l
               JOIN "LedgerTransaction" t ON t.id = l."txnId" AND t."txnType" = 'order_paid' AND t."refType" = 'order' AND t."refId" = o.id
               WHERE l."accountCode" LIKE 'SELLER:%' AND l.direction = 'credit'
             ), 0) = (SELECT COALESCE(SUM(i."sellerNetMinor"), 0) - o."shippingMinor" FROM "OrderItem" i WHERE i."orderId" = o.id)
      LIMIT 50`);
    for (const m of missing) {
      findings.push({
        code: "SHIP_ALLOC_MISSING",
        severity: "high",
        pillar: "business",
        title: `Order ${m.orderNumber}: buyer-funded shipping (RM${m.shippingMinor / 100}) captured with NO shipping-reserve allocation`,
        subjectType: "order",
        subjectId: m.orderId,
        subjectLabel: m.orderNumber,
        amountAtRiskMinor: m.shippingMinor,
        evidence: { orderNumber: m.orderNumber, buyerShippingMinor: m.shippingMinor, sellerNetItemsMinor: n(m.sellerNetItems), sellerCreditMinor: n(m.sellerCredit) },
      });
    }

    // ---- (5) duplicate consumption / withdrawability ----------------------
    const dupConsumption = await db.$queryRaw<{ shipmentId: string; orderNumber: string; cnt: bigint }[]>(Prisma.sql`
      SELECT t."refId" AS "shipmentId", o."orderNumber", COUNT(*)::bigint AS cnt
      FROM "LedgerTransaction" t
      JOIN "Shipment" s ON s.id = t."refId"
      JOIN "Order" o ON o.id = s."orderId"
      WHERE t."txnType" = 'shipping_charge'
      GROUP BY t."refId", o."orderNumber"
      HAVING COUNT(*) > 1
      LIMIT 20`);
    for (const d of dupConsumption) {
      findings.push({
        code: "SHIP_CHARGE_DUPLICATED",
        severity: "critical",
        pillar: "business",
        title: `Order ${d.orderNumber}: ${n(d.cnt)} shipping_charge journals for ONE shipment — reserve consumed more than once`,
        subjectType: "shipment",
        subjectId: d.shipmentId,
        subjectLabel: d.orderNumber,
        evidence: { orderNumber: d.orderNumber, journals: n(d.cnt) },
      });
    }
    const walletLeak = await db.$queryRaw<{ id: string; accountCode: string; walletId: string }[]>(Prisma.sql`
      SELECT l.id, l."accountCode" AS "accountCode", l."walletId"
      FROM "LedgerLine" l
      WHERE l."accountCode" = 'PLATFORM:SHIPPING_RESERVE' AND l."walletId" IS NOT NULL
      LIMIT 10`);
    for (const w of walletLeak) {
      findings.push({
        code: "SHIP_RESERVE_WALLET_LEAK",
        severity: "critical",
        pillar: "business",
        title: `SHIPPING_RESERVE line ${w.id} carries walletId ${w.walletId} — reserve money must live outside every seller wallet projection`,
        subjectType: "shipment",
        subjectId: w.id,
        subjectLabel: w.accountCode,
        evidence: { lineId: w.id, accountCode: w.accountCode, walletId: w.walletId },
      });
    }
    examined += fabricated.length + missing.length + dupConsumption.length + walletLeak.length;
    return { findings, examined };
  });
}

function pickRow(r: { allocatedMinor: number; consumedMinor: number; refundedMinor: number; releasedMinor: number }) {
  return { allocatedMinor: r.allocatedMinor, consumedMinor: r.consumedMinor, refundedMinor: r.refundedMinor, releasedMinor: r.releasedMinor };
}

/** Run ALL Pillar A + B checks (full business/ledger scan). */
export async function runVerificationChecks(opts?: { pillar?: "ledger" | "business" }): Promise<CheckOutcome[]> {
  const ledgerChecks = [
    checkLedgerTxnBalanced,
    checkLedgerLineValidity,
    checkWalletCacheVsLedger,
    checkDuplicateLedgerEvents,
  ];
  const businessChecks = [
    checkOverRefund,
    checkPayoutReserveFunding,
    checkHoldReleaseJustified,
    checkExchangeRefundSeparation,
    checkDuplicateOperations,
    checkNegativeBalanceJustified,
    checkMoneyStateLedgerCoherence,
    checkStuckApprovedRefunds,
    checkShippingReserve,
  ];
  const checks =
    opts?.pillar === "ledger" ? ledgerChecks
    : opts?.pillar === "business" ? businessChecks
    : [...ledgerChecks, ...businessChecks];
  return Promise.all(checks.map((c) => c()));
}
