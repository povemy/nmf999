/**
 * finint/regression.ts — PHASE 8 REGRESSION SUITE (finint spec §9 + §10).
 * ----------------------------------------------------------------------------
 * Deliberately attempts to violate the financial rules and asserts the system
 * REFUSES. Every probe is self-cleaning (rollback, release + delete, or both)
 * and never moves real money.
 *
 *   PHASE A — DB-level ledger protections (L-13 regression)
 *     A1  LedgerLine.amountMinor < 0              -> CHECK rejection
 *     A2  LedgerLine.direction invalid            -> CHECK rejection
 *     A3  LedgerLine.currency invalid             -> CHECK rejection
 *     A4  UNBALANCED journal at COMMIT            -> LEDGER_TXN_UNBALANCED (deferred constraint trigger)
 *     A5  UPDATE posted LedgerLine (unsanctioned) -> LEDGER_LINE_IMMUTABLE
 *     A6  DELETE posted LedgerLine                -> LEDGER_LINE_IMMUTABLE
 *     A7  UPDATE / DELETE LedgerTransaction       -> LEDGER_TXN_IMMUTABLE
 *     A8  Refund.amountMinor <= 0                -> CHECK rejection
 *     A9  Payout.amountMinor <= 0                -> CHECK rejection
 *     A10 FinFinding open-dedup partial unique index + the resolve-recurrence
 *         deadlock fix (two resolved rows for the same subject must be legal).
 *
 *   PHASE B — containment gates (§4.2, the ONLY intervention mechanism)
 *     B1  seller_payouts containment  -> assertPayoutsAllowed 423 FININT_PAYOUT_HELD -> release -> passes
 *     B2  order_refunds containment   -> assertRefundsAllowed 423 FININT_REFUND_HELD -> release -> passes
 *     B3  global_payouts pause        -> assertPayoutsAllowed 423 (global) -> release -> passes
 *
 *   PHASE C — watchdog live scan (the "actual scan run")
 *     C1  runWatchdogScan({trigger:"manual"}) — every check must run; none may error.
 *     C2  finintHealth() — the honest health model must compute (never throw).
 *
 * Run: bun scripts/finint/regression.ts
 */
import { db } from "../../src/lib/db";
import { ApiError } from "../../src/lib/api";
import { assertPayoutsAllowed, assertRefundsAllowed, createContainment, releaseContainment } from "../../src/lib/finint/containment";
import { runWatchdogScan, finintHealth } from "../../src/lib/finint/watchdog";
import { reconcileShippingCost } from "../../src/lib/shipping-cost";

type Probe = { name: string; ok: boolean; detail: string };
const probes: Probe[] = [];

function record(name: string, ok: boolean, detail: string) {
  probes.push({ name, ok, detail });
  console.log(`  [${ok ? "PASS" : "FAIL"}] ${name} — ${detail.slice(0, 240)}`);
}

function expectRejection(name: string, expected: string, run: () => Promise<unknown>): Promise<void> {
  return run()
    .then(() => record(name, false, "NOT REJECTED — the protection is MISSING"))
    .catch((e: unknown) => {
      const msg = e instanceof Error ? e.message : String(e);
      const hit = msg.includes(expected);
      record(name, hit, hit ? `rejected as expected: ${expected}` : `rejected with an UNEXPECTED error: ${msg}`);
    }) as Promise<void>;
}

function probeId(label: string): string {
  return `probe-${label}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
}

async function phaseA(): Promise<void> {
  console.log("\n=== PHASE A — database-level ledger protections (L-13) ===");

  const mkTxn = (tx: { $executeRawUnsafe: (q: string) => Promise<unknown> }, id: string, txnType: string) =>
    tx.$executeRawUnsafe(
      `INSERT INTO "LedgerTransaction" ("id","txnType","refType","refId","description") VALUES ('${id}','${txnType}','probe','${id}','finint regression probe')`
    );

  const mkLine = (tx: { $executeRawUnsafe: (q: string) => Promise<unknown> }, txnId: string, accountCode: string, direction: string, amountMinor: number, currency: string) =>
    tx.$executeRawUnsafe(
      `INSERT INTO "LedgerLine" ("id","txnId","accountCode","direction","amountMinor","currency","refType","refId") VALUES ('${probeId("line")}','${txnId}','${accountCode}','${direction}',${amountMinor},'${currency}','probe','${txnId}')`
    );

  // A1 — negative amountMinor (CHECK fires on the line INSERT; the tx aborts).
  await expectRejection(
    "A1 LedgerLine negative amountMinor -> CHECK",
    "LedgerLine.amountMinor_nonnegative",
    () =>
      db.$transaction(async (tx) => {
        const tid = probeId("a1");
        await mkTxn(tx, tid, "probe_a1");
        await mkLine(tx, tid, "1010", "debit", -5, "MYR");
      })
  );

  // A2 — invalid direction.
  await expectRejection(
    "A2 LedgerLine invalid direction -> CHECK",
    "LedgerLine.direction_domain",
    () =>
      db.$transaction(async (tx) => {
        const tid = probeId("a2");
        await mkTxn(tx, tid, "probe_a2");
        await mkLine(tx, tid, "1010", "sideways", 5, "MYR");
      })
  );

  // A3 — invalid currency shape.
  await expectRejection(
    "A3 LedgerLine invalid currency -> CHECK",
    "LedgerLine.currency_shape",
    () =>
      db.$transaction(async (tx) => {
        const tid = probeId("a3");
        await mkTxn(tx, tid, "probe_a3");
        await mkLine(tx, tid, "1010", "debit", 5, "myr");
      })
  );

  // A4 — unbalanced journal at COMMIT (deferred constraint trigger). The two
  // lines INSERT fine (deferred); COMMIT aborts the whole transaction.
  await expectRejection(
    "A4 unbalanced journal at COMMIT -> LEDGER_TXN_UNBALANCED",
    "LEDGER_TXN_UNBALANCED",
    () =>
      db.$transaction(async (tx) => {
        const tid = probeId("a4");
        await mkTxn(tx, tid, "probe_a4");
        await mkLine(tx, tid, "1010", "debit", 100, "MYR");
        await mkLine(tx, tid, "2010", "credit", 90, "MYR");
      })
  );

  // A5/A6 — unsanctioned UPDATE / DELETE of a posted line (newest REAL row).
  const newestLine = await db.ledgerLine.findFirst({ orderBy: { createdAt: "desc" }, select: { id: true } });
  if (newestLine) {
    await expectRejection(
      "A5 UPDATE posted LedgerLine -> LEDGER_LINE_IMMUTABLE",
      "LEDGER_LINE_IMMUTABLE",
      () => db.$executeRawUnsafe(`UPDATE "LedgerLine" SET "amountMinor" = "amountMinor" + 1 WHERE id = '${newestLine.id}'`)
    );
    await expectRejection(
      "A6 DELETE posted LedgerLine -> LEDGER_LINE_IMMUTABLE",
      "LEDGER_LINE_IMMUTABLE",
      () => db.$executeRawUnsafe(`DELETE FROM "LedgerLine" WHERE id = '${newestLine.id}'`)
    );
  } else {
    record("A5/A6 LedgerLine immutable probes", false, "no LedgerLine rows exist to probe (empty ledger)");
  }

  // A7 — LedgerTransaction UPDATE / DELETE against a REAL row (the trigger
  // fires per matched row).
  const newestTxn = await db.ledgerTransaction.findFirst({ orderBy: { occurredAt: "desc" }, select: { id: true } });
  if (newestTxn) {
    await expectRejection(
      "A7a UPDATE LedgerTransaction -> LEDGER_TXN_IMMUTABLE",
      "LEDGER_TXN_IMMUTABLE",
      () => db.$executeRawUnsafe(`UPDATE "LedgerTransaction" SET "description" = 'finint-probe' WHERE id = '${newestTxn.id}'`)
    );
    await expectRejection(
      "A7b DELETE LedgerTransaction -> LEDGER_TXN_IMMUTABLE",
      "LEDGER_TXN_IMMUTABLE",
      () => db.$executeRawUnsafe(`DELETE FROM "LedgerTransaction" WHERE id = '${newestTxn.id}'`)
    );
  } else {
    record("A7 LedgerTransaction immutable probes", false, "no LedgerTransaction rows exist to probe");
  }

  // A8 — Refund.amountMinor <= 0 (CHECK fires on INSERT of a probe row; the
  // rejected INSERT aborts its own statement — nothing persists).
  // Raw INSERTs must supply every NOT NULL column that only has a PRISMA-level
  // default (@default(0) / @updatedAt are client-side, not DB defaults).
  await expectRejection(
    "A8 Refund non-positive amountMinor -> CHECK",
    "Refund.amountMinor_positive",
    () =>
      db.$executeRawUnsafe(
        `INSERT INTO "Refund" ("id","orderId","amountMinor","reason","status","requestedBy","restock","commissionReversalMinor","affiliateReversalMinor","updatedAt") SELECT '${probeId("a8")}', "id", 0, 'finint probe', 'rejected', 'buyer', true, 0, 0, now() FROM "Order" LIMIT 1`
      )
  );

  // A9 — Payout.amountMinor <= 0 (CHECK fires on INSERT; supply the
  // Prisma-level-default columns explicitly — see A8 note).
  await expectRejection(
    "A9 Payout non-positive amountMinor -> CHECK",
    "Payout.amountMinor_positive",
    () =>
      db.$executeRawUnsafe(
        `INSERT INTO "Payout" ("id","sellerId","walletId","referenceNo","amountMinor","status","method","statementJson","updatedAt") SELECT '${probeId("a9")}', w."sellerId", w.id, 'PO-${Date.now()}', -1, 'rejected', 'probe', '{}', now() FROM "Wallet" w JOIN "Seller" s ON s.id = w."sellerId" LIMIT 1`
      )
  );

  // A10 — FinFinding open-dedup partial unique + resolve-recurrence deadlock fix.
  {
    const code = "REGRESSION_PROBE";
    const subjectType = "wallet";
    const subjectId = "finint-regression-probe";
    const made: string[] = [];
    const cleanup = async () => {
      await db.finFinding.deleteMany({ where: { code } }).catch(() => undefined);
    };
    try {
      const f1 = await db.finFinding.create({
        data: {
          code, subjectType, subjectId, severity: "low", pillar: "business",
          title: "regression probe row 1", evidenceJson: "{}", status: "open",
        },
      });
      made.push(f1.id);

      // Second open finding for the SAME (code,subject) — must be REJECTED by
      // the partial unique index (open/escalated only).
      let dupRejected = false;
      try {
        const f2 = await db.finFinding.create({
          data: {
            code, subjectType, subjectId, severity: "low", pillar: "business",
            title: "regression probe row 2 (must be rejected)", evidenceJson: "{}", status: "open",
          },
        });
        made.push(f2.id);
      } catch {
        dupRejected = true;
      }
      record("A10a second OPEN finding for same subject -> partial unique index rejection", dupRejected, dupRejected ? "duplicate open rejected" : "duplicate open was ALLOWED — dedup backstop missing");

      // Resolve f1 (first resolved row for this subject).
      await db.finFinding.update({
        where: { id: f1.id },
        data: { status: "resolved", resolvedAt: new Date(), resolvedBy: "finint-regression", resolutionNote: "probe resolved 1" },
      });

      // Recurrence AFTER resolution: a NEW open finding must be legal again.
      let f3id: string | null = null;
      try {
        const f3 = await db.finFinding.create({
          data: {
            code, subjectType, subjectId, severity: "low", pillar: "business",
            title: "regression probe row 3 (recurrence)", evidenceJson: "{}", status: "open",
          },
        });
        f3id = f3.id;
        made.push(f3.id);
      } catch {
        f3id = null;
      }
      record("A10b recurrence after resolve -> new OPEN finding is legal", f3id != null, f3id != null ? "re-open allowed (resolved rows excluded from the index)" : "re-open was REJECTED — recurrence is deadlocked");

      // Resolving the SECOND historical row must NOT collide with the first
      // resolved row (the old full-table unique made this impossible).
      if (f3id) {
        let secondResolveOk = true;
        try {
          await db.finFinding.update({
            where: { id: f3id },
            data: { status: "resolved", resolvedAt: new Date(), resolvedBy: "finint-regression", resolutionNote: "probe resolved 2" },
          });
        } catch {
          secondResolveOk = false;
        }
        record("A10c SECOND resolved row for same subject -> no unique collision", secondResolveOk, secondResolveOk ? "two resolved rows coexist (deadlock fixed)" : "second resolve collided — the old full-table unique is still active");
      }
    } finally {
      await cleanup();
    }
  }
}

async function phaseB(): Promise<void> {
  console.log("\n=== PHASE B — containment gates (§4.2) ===");

  // B1 — seller_payouts.
  {
    const c = await createContainment({
      scopeType: "seller_payouts",
      scopeId: "finint-regression-seller",
      scopeLabel: "finint regression probe (self-cleaning)",
      ruleCode: "REGRESSION_PROBE",
      reason: "finint regression suite probe",
      createdBy: "finint-regression",
      reviewDueHours: 1,
    });
    if (!c) {
      record("B1 seller_payouts containment", false, "createContainment returned null (unexpected)");
    } else {
      let blocked: ApiError | null = null;
      try {
        await assertPayoutsAllowed("finint-regression-seller");
      } catch (e) {
        if (e instanceof ApiError) blocked = e;
      }
      const blockedOk = blocked?.status === 423 && blocked.code === "FININT_PAYOUT_HELD";
      record("B1a assertPayoutsAllowed under seller containment -> 423 FININT_PAYOUT_HELD", blockedOk, blocked ? `${blocked.status} ${blocked.code}` : "NOT BLOCKED");

      await releaseContainment(c.id, "finint-regression", "probe complete");
      let allowed = true;
      try {
        await assertPayoutsAllowed("finint-regression-seller");
      } catch {
        allowed = false;
      }
      record("B1b after release -> payouts allowed again", allowed, allowed ? "gate re-opened" : "still blocked after release");
      await db.finContainment.delete({ where: { id: c.id } }).catch(() => undefined);
    }
  }

  // B2 — order_refunds.
  {
    const c = await createContainment({
      scopeType: "order_refunds",
      scopeId: "finint-regression-order",
      ruleCode: "REGRESSION_PROBE",
      reason: "finint regression suite probe",
      createdBy: "finint-regression",
      reviewDueHours: 1,
    });
    if (!c) {
      record("B2 order_refunds containment", false, "createContainment returned null (unexpected)");
    } else {
      let blocked: ApiError | null = null;
      try {
        await assertRefundsAllowed("finint-regression-order");
      } catch (e) {
        if (e instanceof ApiError) blocked = e;
      }
      const blockedOk = blocked?.status === 423 && blocked.code === "FININT_REFUND_HELD";
      record("B2a assertRefundsAllowed under order containment -> 423 FININT_REFUND_HELD", blockedOk, blocked ? `${blocked.status} ${blocked.code}` : "NOT BLOCKED");

      await releaseContainment(c.id, "finint-regression", "probe complete");
      await db.finContainment.delete({ where: { id: c.id } }).catch(() => undefined);
    }
  }

  // B3 — global payout pause (system-wide incidents only).
  {
    const c = await createContainment({
      scopeType: "global_payouts",
      scopeId: "",
      ruleCode: "REGRESSION_PROBE",
      reason: "finint regression suite probe",
      createdBy: "finint-regression",
      reviewDueHours: 1,
    });
    if (!c) {
      record("B3 global_payouts pause", false, "createContainment returned null (unexpected)");
    } else {
      let blocked: ApiError | null = null;
      try {
        await assertPayoutsAllowed("some-unrelated-seller");
      } catch (e) {
        if (e instanceof ApiError) blocked = e;
      }
      const blockedOk = blocked?.status === 423 && blocked.code === "FININT_PAYOUT_HELD" && /globally paused/.test(blocked.message);
      record("B3a global pause blocks an UNRELATED seller -> 423 (global)", blockedOk, blocked ? `${blocked.status} ${blocked.code}` : "NOT BLOCKED");
      await releaseContainment(c.id, "finint-regression", "probe complete");
      let allowed = true;
      try {
        await assertPayoutsAllowed("some-unrelated-seller");
      } catch {
        allowed = false;
      }
      record("B3b after release -> payouts allowed again", allowed, allowed ? "gate re-opened" : "still blocked after release");
      await db.finContainment.delete({ where: { id: c.id } }).catch(() => undefined);
    }
  }
}

async function phaseC(): Promise<void> {
  console.log("\n=== PHASE C — watchdog live scan + honest health model ===");

  const scan = await runWatchdogScan({ trigger: "manual" });
  if (scan.skipped) {
    record("C1 watchdog scan", false, `skipped: ${scan.skipped}`);
    return;
  }
  const errored = scan.outcomes.filter((o) => o.errored);
  record(
    "C1 manual scan completed (no errored checks)",
    errored.length === 0,
    `${scan.outcomes.length} checks in ${scan.durationMs}ms — new ${scan.findingsNew}, open ${scan.findingsOpen}, containments ${scan.containmentsCreated}, escalated ${scan.escalated}${errored.length ? ` — ERRORED: ${errored.map((e) => e.check).join(", ")}` : ""}`
  );

  console.log("    per-check outcomes:");
  for (const o of scan.outcomes) {
    console.log(`      ${o.errored ? "!" : "ok"} ${o.check} [${o.pillar}] examined=${o.examined ?? "-"} findings=${o.findings.length}`);
    for (const f of o.findings) {
      console.log(`          -> [${f.severity}] ${f.code} — ${f.title}`);
    }
  }
  if (scan.findingsNew > 0) {
    console.log(`    NOTE: ${scan.findingsNew} new finding(s) recorded — REAL detections of current sandbox state (Admin -> Financial Integrity), not probe artifacts.`);
  }

  try {
    const health = await finintHealth();
    record(
      "C2 finintHealth() computed",
      true,
      `overall=${health.overall} ledger=${health.ledger} business=${health.business} recon=${health.reconciliation} watchdog=${health.watchdog} openCritical=${health.openCritical} reasons=${health.reasons.length}`
    );
    if (health.reasons.length) console.log(`    reasons: ${health.reasons.join(" | ")}`);
  } catch (e) {
    record("C2 finintHealth() computed", false, e instanceof Error ? e.message : String(e));
  }
}


/* ------------------------------------------------------------------ PHASE D */

/**
 * PHASE D — shipping-cost reconciliation invariants (3-stage verification).
 * Every probe runs reconcileShippingCost inside a transaction that is ALWAYS
 * rolled back (the sentinel throw) — no persisted money, no wallet mutation
 * survives; the ledger lines are read INSIDE the same tx so the assertions
 * see exactly what the function posts.
 *   D1  exact cost        : T-EP1 + T-EP4, clearing nets ZERO (unchanged case)
 *   D2  seller_credit    : T-EP1 + T-EP2 + T-EP4, clearing nets ZERO
 *   D3  platform_retain  : T-EP1 + T-EP4 + T-EP2R (NEW recipe — direction
 *                          fixed 2026-12-14: the old T-EP3-platform shape
 *                          left a 2×(quoted−actual) residual), clearing nets ZERO
 *   D4  free-shipping    : quoted = 0 (legal since the fix — the old code
 *                          THREW after the external booking had committed,
 *                          stranding the shipment in PENDING_BOOKING):
 *                          T-EP4 + T-EP3 shortfall, clearing nets ZERO
 */
const ROLLBACK = new Error("finint-regression-rollback");

async function readClearingNet(tx: { $queryRawUnsafe: (q: string) => Promise<unknown> }, shipmentId: string): Promise<number> {
  const rows = (await tx.$queryRawUnsafe(
    `SELECT COALESCE(SUM(CASE WHEN direction = 'credit' THEN "amountMinor" ELSE -"amountMinor" END), 0) AS net
     FROM "LedgerLine" WHERE "refType" = 'shipment' AND "refId" = '${shipmentId}' AND "accountCode" = 'PLATFORM:SHIPPING_CLEARING'`
  )) as { net: number }[];
  return Number(rows[0]?.net ?? 0);
}

async function phaseD(): Promise<void> {
  console.log("\n=== PHASE D — shipping-cost reconciliation invariants (rolled-back tx) ===");

  // Probe shipments must satisfy the real FKs (Order/Store) — attach to an
  // existing order; everything stays inside the rolled-back transaction.
  const anchor = await db.order.findFirst({ select: { id: true, storeId: true } });
  if (!anchor) {
    record("D0 probe anchor order exists", false, "no Order rows in DB — Phase D needs at least one order to attach probe shipments");
    return;
  }
  const mkShipment = (tx: { shipment: { create: (a: unknown) => Promise<{ id: string }> } }, n: string) =>
    tx.shipment.create({
      data: { orderId: anchor.id, storeId: anchor.storeId ?? "probe-store", providerId: "easyparcel", status: "BOOKED", awbNumber: `AWPROBE${n}${Date.now()}` },
    } as never) as Promise<{ id: string }>;

  // D1 — exact cost
  await (async () => {
    let net = NaN;
    let postings: string[] = [];
    try {
      await db.$transaction(async (tx) => {
        const s = await mkShipment(tx as never, "D1");
        const r = await reconcileShippingCost({ shipmentId: s.id, orderNumber: "PROBE-D1", walletId: "probe-wallet", quotedMinor: 800, actualMinor: 800, tx });
        postings = r.postings;
        net = await readClearingNet(tx as never, s.id);
        throw ROLLBACK;
      });
    } catch (e) {
      if (e !== ROLLBACK) throw e;
    }
    record("D1 exact cost: T-EP1+T-EP4, clearing nets ZERO", net === 0, `net=${net} postings=[${postings.join(",")}]`);
  })();

  // D2 — seller_credit unused diff
  await (async () => {
    let net = NaN;
    let postings: string[] = [];
    try {
      await db.$transaction(async (tx) => {
        const s = await mkShipment(tx as never, "D1");
        const r = await reconcileShippingCost({ shipmentId: s.id, orderNumber: "PROBE-D2", walletId: "probe-wallet", quotedMinor: 800, actualMinor: 500, unusedPolicy: "seller_credit", tx });
        postings = r.postings;
        net = await readClearingNet(tx as never, s.id);
        throw ROLLBACK;
      });
    } catch (e) {
      if (e !== ROLLBACK) throw e;
    }
    record("D2 seller_credit: T-EP1+T-EP2+T-EP4, clearing nets ZERO", net === 0, `net=${net} postings=[${postings.join(",")}]`);
  })();

  // D3 — platform_retain (the fixed direction)
  await (async () => {
    let net = NaN;
    let postings: string[] = [];
    try {
      await db.$transaction(async (tx) => {
        const s = await mkShipment(tx as never, "D1");
        const r = await reconcileShippingCost({ shipmentId: s.id, orderNumber: "PROBE-D3", walletId: "probe-wallet", quotedMinor: 800, actualMinor: 500, unusedPolicy: "platform_retain", tx });
        postings = r.postings;
        net = await readClearingNet(tx as never, s.id);
        throw ROLLBACK;
      });
    } catch (e) {
      if (e !== ROLLBACK) throw e;
    }
    const hasRetained = postings.includes("T-EP2R shipping_retained(platform_retain)");
    record("D3 platform_retain: T-EP2R posts with the corrected direction, clearing nets ZERO", net === 0 && hasRetained, `net=${net} postings=[${postings.join(",")}]`);
  })();

  // D4 — free-shipping (quoted 0, actual > 0)
  await (async () => {
    let net = NaN;
    let postings: string[] = [];
    let threw = false;
    try {
      await db.$transaction(async (tx) => {
        const s = await mkShipment(tx as never, "D1");
        const r = await reconcileShippingCost({ shipmentId: s.id, orderNumber: "PROBE-D4", walletId: "probe-wallet", quotedMinor: 0, actualMinor: 600, tx });
        postings = r.postings;
        net = await readClearingNet(tx as never, s.id);
        throw ROLLBACK;
      });
    } catch (e) {
      if (e === ROLLBACK) {
        // done
      } else if (e instanceof Error && /quotedMinor/.test(e.message)) {
        threw = true;
      } else {
        throw e;
      }
    }
    record("D4 free-shipping quoted=0: reconciles (no throw), clearing nets ZERO", !threw && net === 0, `threw=${threw} net=${net} postings=[${postings.join(",")}]`);
  })();
}

async function main(): Promise<void> {
  console.log("finint regression suite (Phase 8) — attempting to violate the financial rules; every attempt MUST be refused.\n");
  await phaseA();
  await phaseB();
  await phaseC();
  await phaseD();

  const failed = probes.filter((p) => !p.ok);
  console.log(`\n${probes.length} probes: ${probes.length - failed.length} passed, ${failed.length} failed`);
  if (failed.length > 0) {
    console.error("finint regression: FAILED probes present — the protections they test are NOT reliable.");
    process.exit(1);
  }
  console.log("finint regression: complete (all probes refused the violation as designed).");
}

main()
  .catch((e) => {
    console.error("finint regression FATAL", e);
    process.exit(1);
  })
  .finally(() => db.$disconnect());
