/**
 * apply-finint-db-constraints.ts — PHASE 2 (L-13 fix): database-level
 * financial protections for the NOMOFEE double-entry ledger.
 * ----------------------------------------------------------------------------
 * The previous audit deferred L-13 ("missing database ledger constraints").
 * Everything was enforced only in application code (postTransaction +
 * runLedgerInvariants). This script adds the missing DB layer on PostgreSQL:
 *
 *  1. CHECK constraints (row-level validity):
 *     - LedgerLine.amountMinor >= 0            (reject negative money)
 *     - LedgerLine.direction IN ('debit','credit')
 *     - LedgerLine.currency ~ '^[A-Z]{3}$'      (valid ISO-4217 shape)
 *     - Refund.amountMinor > 0, reversal columns >= 0
 *     - Payout.amountMinor > 0
 *
 *  2. APPEND-ONLY ledger protection (triggers):
 *     - LedgerTransaction: no UPDATE, no DELETE (posted journals are frozen).
 *     - LedgerLine: no DELETE; UPDATE allowed ONLY for the ONE sanctioned
 *       mutation — the payout-hold release (collection-release.ts):
 *       availableAt sentinel(>= 2999-12-31) → earlier event time, every other
 *       column unchanged. Anything else raises. Escape hatch for future
 *       sanctioned corrective tooling: `SET LOCAL nomofee.ledger_write='on'`
 *       (per-transaction, deliberate, auditable).
 *
 *  3. TRANSACTION-LEVEL BALANCING (the part a CHECK constraint cannot do):
 *     a DEFERRABLE CONSTRAINT TRIGGER on LedgerLine INSERT checks at COMMIT
 *     that the parent journal's Σdebit == Σcredit. Deferred firing is what
 *     makes multi-line journals insertable (each line is unbalanced alone);
 *     an unbalanced commit aborts WHOLE — a journal can never be partially
 *     or unbalancedly posted, no matter which writer attempts it.
 *
 * Honesty rules:
 *   - A CHECK constraint is added ONLY when zero existing rows violate it
 *     (otherwise it is reported and skipped — never a destructive "fix").
 *   - The script is fully idempotent (safe to re-run; re-applies silently).
 *   - Triggers never validate historical rows; they police future writes.
 *
 * Run: bun scripts/apply-finint-db-constraints.ts
 */
import { PrismaClient } from "@prisma/client";

const db = new PrismaClient();

interface StepResult {
  name: string;
  status: "applied" | "skipped" | "failed";
  detail?: string;
}

const results: StepResult[] = [];

async function ddl(name: string, ...statements: string[]): Promise<void> {
  try {
    // Postgres prepared statements accept ONE command each — callers pass
    // multi-step DDL as separate statements (prisma $queryRaw limitation).
    for (const sql of statements) {
      await db.$executeRawUnsafe(sql);
    }
    results.push({ name, status: "applied" });
  } catch (e) {
    results.push({ name, status: "failed", detail: e instanceof Error ? e.message.slice(0, 300) : String(e) });
  }
}

/** Count rows violating a predicate; -1 on query failure.
 *  Prisma $queryRaw returns ROW OBJECTS ({count: 0n}), not scalars — extract
 *  the first column value so the gate is a real number (the previous shape
 *  made every pre-check NaN, which slipped through both threshold branches). */
async function countViolations(sql: string): Promise<number> {
  try {
    const rows = await db.$queryRawUnsafe<unknown[]>(sql);
    if (rows.length === 0) return 0;
    const first = rows[0] as bigint | { [k: string]: unknown };
    const value = typeof first === "object" && first !== null ? Object.values(first)[0] : first;
    const n = Number(value ?? 0);
    return Number.isFinite(n) ? n : -1;
  } catch {
    return -1;
  }
}

/** Add a CHECK constraint only when no existing row violates it. */
async function checkedConstraint(
  name: string,
  table: string,
  checkBody: string,
  violationSql: string
): Promise<void> {
  const violations = await countViolations(violationSql);
  if (violations > 0) {
    results.push({ name, status: "skipped", detail: `${violations} existing row(s) violate the constraint — inspect before applying` });
    return;
  }
  if (violations < 0) {
    results.push({ name, status: "skipped", detail: "violation pre-check query failed" });
    return;
  }
  await ddl(
    name,
    `ALTER TABLE "${table}" DROP CONSTRAINT IF EXISTS "${name}"`,
    `ALTER TABLE "${table}" ADD CONSTRAINT "${name}" CHECK (${checkBody})`
  );
}

async function main(): Promise<void> {
  console.log("finint-db-constraints: applying database-level financial protections…\n");

  /* ---------------- 1. Balancing function + constraint trigger ------------- */
  await ddl(
    "fn:finint_assert_txn_balanced",
    `CREATE OR REPLACE FUNCTION finint_assert_txn_balanced() RETURNS trigger AS $fn$
     BEGIN
       -- Per-journal double-entry invariant at COMMIT time (deferred).
       -- REGRESSION A4 NOTE (2026-12-13): every identifier must stay QUOTED —
       -- Postgres folds unquoted identifiers to lowercase while the Prisma
       -- columns are mixed-case ("amountMinor", "txnId"), so the first draft
       -- (unquoted) made EVERY ledger commit fail with "column amountminor
       -- does not exist" instead of raising the balance exception. Caught by
       -- scripts/finint/regression.ts A4.
       IF EXISTS (
         SELECT 1 FROM (
           SELECT
             COALESCE(SUM(CASE WHEN direction = 'debit'  THEN "amountMinor" ELSE 0 END), 0) AS d,
             COALESCE(SUM(CASE WHEN direction = 'credit' THEN "amountMinor" ELSE 0 END), 0) AS c
           FROM "LedgerLine" WHERE "txnId" = NEW."txnId"
         ) s WHERE s.d IS DISTINCT FROM s.c
       ) THEN
         RAISE EXCEPTION 'LEDGER_TXN_UNBALANCED: journal % has debits <> credits at commit', NEW."txnId"
           USING ERRCODE = 'check_violation';
       END IF;
       RETURN NULL;
     END;
     $fn$ LANGUAGE plpgsql;`
  );

  await ddl(
    "trigger:LedgerLine_balanced_DEFERRED",
    `DROP TRIGGER IF EXISTS finint_ledgerline_balanced ON "LedgerLine"`,
    `CREATE CONSTRAINT TRIGGER finint_ledgerline_balanced
       AFTER INSERT ON "LedgerLine"
       DEFERRABLE INITIALLY DEFERRED
       FOR EACH ROW EXECUTE FUNCTION finint_assert_txn_balanced()`
  );

  /* ---------------- 2. Append-only guards ---------------------------------- */
  await ddl(
    "fn:finint_ledger_line_guard",
    `CREATE OR REPLACE FUNCTION finint_ledger_line_guard() RETURNS trigger AS $fn$
     DECLARE
       sanctioned_release BOOLEAN;
     BEGIN
       IF TG_OP = 'DELETE' THEN
         IF current_setting('nomofee.ledger_write', true) = 'on' THEN
           RETURN OLD;
         END IF;
         RAISE EXCEPTION 'LEDGER_LINE_IMMUTABLE: posted ledger lines cannot be deleted (append-only accounting) — post a reversal instead'
           USING ERRCODE = 'check_violation';
       END IF;

       -- UPDATE: the ONE sanctioned mutation is the payout-hold release:
       -- availableAt moves from the far-future sentinel (>= 2999-12-31) to an
       -- earlier event time; EVERY other column must be byte-identical.
       sanctioned_release :=
         OLD."availableAt" IS NOT NULL
         AND OLD."availableAt" >= TIMESTAMPTZ '2999-12-31 00:00:00'
         AND NEW."availableAt" IS DISTINCT FROM OLD."availableAt"
         AND NEW."availableAt" < OLD."availableAt"
         AND NEW.id = OLD.id
         AND NEW."txnId" = OLD."txnId"
         AND NEW."accountCode" = OLD."accountCode"
         AND NEW.direction = OLD.direction
         AND NEW."amountMinor" = OLD."amountMinor"
         AND NEW.currency = OLD.currency
         AND NEW."walletId" IS NOT DISTINCT FROM OLD."walletId"
         AND NEW.memo IS NOT DISTINCT FROM OLD.memo
         AND NEW."refType" IS NOT DISTINCT FROM OLD."refType"
         AND NEW."refId" IS NOT DISTINCT FROM OLD."refId"
         AND NEW."createdAt" = OLD."createdAt";

       IF current_setting('nomofee.ledger_write', true) = 'on' OR sanctioned_release THEN
         RETURN NEW;
       END IF;

       RAISE EXCEPTION 'LEDGER_LINE_IMMUTABLE: posted ledger lines cannot be edited (append-only accounting); only the payout-hold release (sentinel availableAt -> event time) is sanctioned'
         USING ERRCODE = 'check_violation';
     END;
     $fn$ LANGUAGE plpgsql;`
  );

  await ddl(
    "trigger:LedgerLine_append_only",
    `DROP TRIGGER IF EXISTS finint_ledgerline_guard ON "LedgerLine"`,
    `CREATE TRIGGER finint_ledgerline_guard
       BEFORE UPDATE OR DELETE ON "LedgerLine"
       FOR EACH ROW EXECUTE FUNCTION finint_ledger_line_guard()`
  );

  await ddl(
    "fn:finint_ledger_txn_guard",
    `CREATE OR REPLACE FUNCTION finint_ledger_txn_guard() RETURNS trigger AS $fn$
     BEGIN
       IF current_setting('nomofee.ledger_write', true) = 'on' THEN
         IF TG_OP = 'DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
       END IF;
       RAISE EXCEPTION 'LEDGER_TXN_IMMUTABLE: posted journal transactions cannot be modified or deleted (append-only accounting) — post a reversal instead'
         USING ERRCODE = 'check_violation';
     END;
     $fn$ LANGUAGE plpgsql;`
  );

  await ddl(
    "trigger:LedgerTransaction_append_only",
    `DROP TRIGGER IF EXISTS finint_ledgertxn_guard ON "LedgerTransaction"`,
    `CREATE TRIGGER finint_ledgertxn_guard
       BEFORE UPDATE OR DELETE ON "LedgerTransaction"
       FOR EACH ROW EXECUTE FUNCTION finint_ledger_txn_guard()`
  );

  /* ---------------- 3. CHECK constraints (data-gated) --------------------- */
  await checkedConstraint(
    "LedgerLine.amountMinor_nonnegative",
    "LedgerLine",
    `"amountMinor" >= 0`,
    `SELECT COUNT(*) FROM "LedgerLine" WHERE "amountMinor" < 0`
  );

  await checkedConstraint(
    "LedgerLine.direction_domain",
    "LedgerLine",
    `direction IN ('debit', 'credit')`,
    `SELECT COUNT(*) FROM "LedgerLine" WHERE direction NOT IN ('debit', 'credit')`
  );

  await checkedConstraint(
    "LedgerLine.currency_shape",
    "LedgerLine",
    `currency ~ '^[A-Z]{3}$'`,
    `SELECT COUNT(*) FROM "LedgerLine" WHERE currency !~ '^[A-Z]{3}$'`
  );

  await checkedConstraint(
    "Refund.amountMinor_positive",
    "Refund",
    `"amountMinor" > 0`,
    `SELECT COUNT(*) FROM "Refund" WHERE "amountMinor" <= 0`
  );

  await checkedConstraint(
    "Refund.reversals_nonnegative",
    "Refund",
    `"commissionReversalMinor" >= 0 AND "affiliateReversalMinor" >= 0`,
    `SELECT COUNT(*) FROM "Refund" WHERE "commissionReversalMinor" < 0 OR "affiliateReversalMinor" < 0`
  );

  await checkedConstraint(
    "Payout.amountMinor_positive",
    "Payout",
    `"amountMinor" > 0`,
    `SELECT COUNT(*) FROM "Payout" WHERE "amountMinor" <= 0`
  );

  /* ---------------- 4. FinFinding open-dedup (partial unique index) --------
   * The app-level dedup (watchdog findFirst open|escalated) is primary; this
   * partial unique index is the DB backstop across processes/instances: at
   * most ONE open-or-escalated finding per (code, subjectType, subjectId).
   * Resolved/false-positive rows are EXCLUDED from the index, so a recurring
   * finding can be re-opened and re-resolved any number of times (the old
   * full-table unique on (code,subject,status) made the SECOND resolve collide
   * with the historical resolved row — unresolvable forever).
   * Pre-check: existing duplicate open pairs are reported, never auto-fixed.
   */
  {
    const dupOpen = await countViolations(
      `SELECT COUNT(*) FROM (
         SELECT "code","subjectType","subjectId" FROM "FinFinding"
         WHERE status IN ('open','escalated')
         GROUP BY "code","subjectType","subjectId" HAVING COUNT(*) > 1
       ) d`
    );
    if (dupOpen === 0) {
      await ddl(
        "index:FinFinding_open_dedup",
        `DROP INDEX IF EXISTS "FinFinding_open_dedup"`,
        `CREATE UNIQUE INDEX "FinFinding_open_dedup"
           ON "FinFinding"("code","subjectType","subjectId")
           WHERE status IN ('open','escalated')`
      );
    } else {
      results.push({
        name: "index:FinFinding_open_dedup",
        status: "skipped",
        detail: `${dupOpen} set(s) of duplicate open findings exist — resolve the duplicates before applying`,
      });
    }
  }

  /* ---------------- Report -------------------------------------------------- */
  let failed = 0;
  let skipped = 0;
  console.log("Results:");
  for (const r of results) {
    const tag = r.status === "applied" ? "OK " : r.status === "skipped" ? "SKIP" : "FAIL";
    if (r.status === "failed") failed++;
    if (r.status === "skipped") skipped++;
    console.log(`  [${tag}] ${r.name}${r.detail ? ` — ${r.detail}` : ""}`);
  }
  console.log(
    `\n${results.length} steps: ${results.length - failed - skipped} applied, ${skipped} skipped, ${failed} failed`
  );
  if (failed > 0) {
    console.error("finint-db-constraints: FAILED steps present — investigate before relying on DB protections.");
    process.exit(1);
  }
  console.log("finint-db-constraints: complete (idempotent — re-run safe).");
}

main()
  .catch((e) => {
    console.error("finint-db-constraints FATAL", e?.message ?? e);
    process.exit(1);
  })
  .finally(() => db.$disconnect());
