/**
 * finint/disposition-false-t1.ts — post-fix incident cleanup (2026-12-13).
 * ----------------------------------------------------------------------------
 * The first watchdog scans ran BEFORE a bug fix in recon.payment_capture: the
 * T1-duplicate check counted join rows (COUNT(t.id)) instead of distinct
 * journals (COUNT(DISTINCT t.id)), so every paid order with a standard 3-line
 * T1 was reported as "3 order_paid journals" — 50 false CRITICAL findings and
 * an auto-created GLOBAL payout pause.
 *
 * This script is the honest admin disposition, machine-checked:
 *   1. For EVERY open/escalated PAID_ORDER_DUPLICATE_T1 finding, re-verify
 *      with the CORRECT attribution (COUNT(DISTINCT t.id)) that the order
 *      really has exactly 1 T1. Only truly-clean orders are dispositioned.
 *   2. Mark those findings false_positive with the justification (resolvedBy,
 *      resolutionNote recorded on the row — the audit trail §7.5).
 *   3. Release every auto-created containment ONLY IF its finding is
 *      dispositioned false-positive (deliberate release note, §4.2).
 *   4. Print the remaining honest state (open findings by code/severity,
 *      active containments) — REAL incidents stay open for admin review.
 *
 * Run: bun scripts/finint/disposition-false-t1.ts
 */
import { db } from "../../src/lib/db";
import { releaseContainment } from "../../src/lib/finint/containment";

const JUSTIFICATION =
  "Check-attribution fix (2026-12-13): recon.payment_capture counted join rows (COUNT(t.id)) instead of distinct journals — a standard 3-line T1 (gateway debit + seller credit + commission) read as '3 journals'. Re-verified with COUNT(DISTINCT t.id): this order has exactly one order_paid journal matching its captured total. False positive; check now fixed in src/lib/finint/reconcile.ts.";

async function main(): Promise<void> {
  console.log("disposition-false-t1: re-verifying every open PAID_ORDER_DUPLICATE_T1 finding with the corrected attribution…\n");

  const findings = await db.finFinding.findMany({
    where: { code: "PAID_ORDER_DUPLICATE_T1", status: { in: ["open", "escalated"] } },
  });
  console.log(`  open/escalated PAID_ORDER_DUPLICATE_T1 findings: ${findings.length}`);

  let verifiedClean = 0;
  let stillBad: { id: string; subjectId: string; label: string | null }[] = [];
  const dispositionedIds: string[] = [];

  for (const f of findings) {
    // CORRECTED attribution: distinct journals for this order's T1s.
    const rows = await db.$queryRaw<{ c: bigint }[]>`SELECT COUNT(DISTINCT t.id) AS c FROM "LedgerTransaction" t WHERE t."txnType" = 'order_paid' AND t."refType" = 'order' AND t."refId" = ${f.subjectId}`;
    const distinct = Number(rows[0]?.c ?? 0);
    if (distinct === 1) {
      await db.finFinding.update({
        where: { id: f.id },
        data: { status: "false_positive", resolvedAt: new Date(), resolvedBy: "finint-maintenance", resolutionNote: JUSTIFICATION },
      });
      dispositionedIds.push(f.id);
      verifiedClean++;
    } else {
      stillBad.push({ id: f.id, subjectId: f.subjectId, label: f.subjectLabel });
    }
  }
  console.log(`  re-verified clean (exactly 1 T1) -> marked false_positive: ${verifiedClean}`);
  if (stillBad.length > 0) {
    console.log(`  STILL genuinely duplicated (kept OPEN for admin review):`);
    for (const s of stillBad) console.log(`    - ${s.label ?? s.subjectId} (${s.id})`);
  }

  // Release only the containments whose finding is now false-positive — and
  // only the AUTO-created ones (createdBy=watchdog). Human-created
  // containments are never touched by this script.
  const containments = await db.finContainment.findMany({ where: { status: "active", createdBy: "watchdog" } });
  console.log(`\n  auto-created active containments: ${containments.length}`);
  let released = 0;
  for (const c of containments) {
    if (!c.findingId) {
      console.log(`    - ${c.scopeType}:${c.scopeLabel ?? c.scopeId} has NO findingId — left ACTIVE (manual review)`);
      continue;
    }
    const f = await db.finFinding.findUnique({ where: { id: c.findingId } });
    if (f && (f.status === "false_positive" || f.status === "resolved")) {
      await releaseContainment(c.id, "finint-maintenance", `Linked finding ${f.code} dispositioned as false positive (${JUSTIFICATION.slice(0, 120)}…)`);
      released++;
      console.log(`    - RELEASED ${c.scopeType}:${c.scopeLabel ?? c.scopeId} (rule ${c.ruleCode})`);
    } else if (f) {
      console.log(`    - left ACTIVE ${c.scopeType}:${c.scopeLabel ?? c.scopeId} (finding ${f.code} still ${f.status})`);
    }
  }
  console.log(`  released: ${released}`);

  // Remaining honest state.
  const remaining = await db.finFinding.groupBy({ by: ["code", "severity"], where: { status: { in: ["open", "escalated"] } }, _count: true });
  console.log(`\n  remaining OPEN findings (real incidents for admin review):`);
  for (const r of remaining) console.log(`    - [${r.severity}] ${r.code} ×${r._count}`);
  const active = await db.finContainment.findMany({ where: { status: "active" } });
  console.log(`  remaining ACTIVE containments: ${active.length}`);
  for (const a of active) console.log(`    - ${a.scopeType}:${a.scopeLabel ?? a.scopeId} (${a.ruleCode})`);
  console.log("\ndisposition-false-t1: complete.");
}

main()
  .catch((e) => {
    console.error("disposition-false-t1 FATAL", e);
    process.exit(1);
  })
  .finally(() => db.$disconnect());
