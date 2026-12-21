// ============================================================================
// OPS RESET — PHASE 2 (finishing pass): the ledger-backed corrections that
// need Prisma (postPayoutFailed / postAdminAdjustment), the refund reject,
// finding resolution, containment release and FinScan prune.
// Everything in P1-P3 plus InventoryLog dedupe + refund unlink already
// applied (see ops-reset-smoketest-residue.ts run log).
// Usage: bun scripts/ops-reset-phase2.ts --apply   (default = report only)
// ============================================================================
import { Pool } from "pg";
import { db } from "../src/lib/db";
import { postPayoutFailed, postAdminAdjustment } from "../src/lib/ledger";

const APPLY = process.argv.includes("--apply");
const OPERATOR = "admin@nomofee.io";
const NOTE_DATE = "2026-12-21";

const rawUrl = process.env.SUPABASE_DATABASE_URL ?? "";
const parsed = new URL(rawUrl);
parsed.searchParams.delete("sslmode");
const pool = new Pool({
  connectionString: parsed.toString(),
  ssl: { rejectUnauthorized: false },
  max: 1,
  connectionTimeoutMillis: 45_000,
});

const done: Record<string, number> = {};

async function withRetry<T>(label: string, fn: () => Promise<T>, tries = 5): Promise<T> {
  let lastErr: unknown;
  for (let i = 0; i < tries; i++) {
    try {
      return await fn();
    } catch (e) {
      lastErr = e;
      console.error(`  [${label}] attempt ${i + 1}/${tries} failed: ${(e as Error).message?.slice(0, 160)}`);
      await new Promise((r) => setTimeout(r, 8000 + i * 7000));
    }
  }
  throw lastErr;
}

async function sql(label: string, statement: string): Promise<void> {
  if (!APPLY) {
    const preview = await pool.query(statement.replace(/^UPDATE/, "SELECT count(*)::int n FROM").replace(/SET[\s\S]*$/, " WHERE" + statement.split("WHERE")[1]));
    console.log(`  (dry) ${label} — ${preview.rows[0]?.n ?? "?"} rows match`);
    return;
  }
  const res = await pool.query(statement);
  done[label] = res.rowCount ?? 0;
  console.log(`  APPLIED ${String(res.rowCount ?? 0).padStart(4)} rows — ${label}`);
}

async function main() {
  console.log(`\nNOMOFEE ops-reset PHASE 2 — mode: ${APPLY ? "APPLY" : "DRY RUN"}\n`);

  // 1. Fail the stuck payouts (T4f) via the ledger library (Prisma).
  const stuck = (await pool.query(
    `SELECT p.id, p."walletId", p."referenceNo", p."amountMinor" FROM "Payout" p
     WHERE p.status = 'processing' AND p."createdAt" < now() - INTERVAL '72 hours' ORDER BY p."createdAt"`
  )).rows as { id: string; walletId: string; referenceNo: string; amountMinor: number }[];
  console.log(`1 — fail ${stuck.length} stuck payout(s) via postPayoutFailed (T4f)`);
  for (const p of stuck) {
    if (!APPLY) { console.log(`  (dry) would fail ${p.referenceNo} (RM${(p.amountMinor / 100).toFixed(2)})`); continue; }
    await withRetry(`payout:${p.referenceNo}`, async () => {
      await postPayoutFailed({
        walletId: p.walletId,
        payoutId: p.id,
        referenceNo: p.referenceNo,
        amountMinor: p.amountMinor,
        reason: "ops-reset 2026-12-21: payout stuck processing since 2026-12-07 (test-era batch); failed through the sanctioned T4f reversal flow",
      });
      await db.payout.updateMany({
        where: { id: p.id, status: "processing" },
        data: { status: "failed", failReason: "ops-reset: stuck processing since 2026-12-07 (test residue)" },
      });
      done[`payout_failed:${p.referenceNo}`] = 1;
      console.log(`  failed ${p.referenceNo} — T4f posted + status claimed`);
    });
  }

  // 2. Reject the stuck approved refund.
  console.log("\n2 — reject the refund stuck 'approved' since 2026-12-11");
  await sql(
    "reject refund cmxiqqlo90007p4zagv7hetfc",
    `UPDATE "Refund" SET status = 'rejected', reason = COALESCE(reason, '') || ' [ops-reset 2026-12-21: stuck approved since 2026-12-11 test residue; rejected, no money movement]'
     WHERE id = 'cmxiqqlo90007p4zagv7hetfc' AND status = 'approved'`
  );

  // 3. warung +1 sen fee correction via postAdminAdjustment.
  const warung = (await pool.query(`SELECT w.id FROM "Wallet" w JOIN "Seller" s ON s.id = w."sellerId" WHERE s.email = 'warung@nomofee.io' LIMIT 1`)).rows[0] as { id: string } | undefined;
  console.log("\n3 — warung@nomofee.io +1 sen fee_correction via postAdminAdjustment");
  if (warung && APPLY) {
    await withRetry("warung-adjust", async () => {
      const t = await postAdminAdjustment({
        walletId: warung.id,
        direction: "credit",
        amountMinor: 1,
        reason: "ops-reset 2026-12-21: corrects the RM-0.01 negative balance left by smoke-test fee rounding residue (UNJUSTIFIED_NEGATIVE_BALANCE critical)",
        reasonCode: "fee_correction",
        adminEmail: OPERATOR,
        idempotencyKey: `ops-reset:warung-fee-correction:${NOTE_DATE}`,
      });
      done["warung_adjustment_txn"] = 1;
      console.log(`  posted adjustment txn ${t.id}`);
    });
  } else if (warung) {
    console.log("  (dry) would post +1 sen adjustment");
  } else {
    console.log("  warung wallet not found — SKIPPED");
  }

  // 4. Resolve findings + release containments + prune scans.
  console.log("\n4 — resolve remaining open/escalated findings (permanent-residue notes first)");
  const permanentNote =
    `ops-reset ${NOTE_DATE}: PERMANENT KNOWN RESIDUE — the flagged state is immutable by design. ` +
    "LedgerLine rows are append-only (finint_ledger_line_guard) so the two zero-amount lines cannot be deleted without bypassing " +
    "accounting immutability, and payout holds are release-only so the un-anchored releases cannot be re-imposed. " +
    "Honest disposition: false positive on sandbox demo data; the finding will re-open on the next scan as HIGH severity " +
    "(non-critical, does not page FININT_CRITICAL). Revisit only with an authorized ledger-correction pass or rule recalibration " +
    "(NM-100015/NM-100022 are legacy seed holds that matured hours after the 2026-11-01 legacy cutoff).";
  const generalNote =
    `ops-reset ${NOTE_DATE}: smoke-test/fault-injection residue (2026-12-13/16 verification exercises). ` +
    "The underlying condition was either already remediated by the 2026-12-14/16 correction passes (stale-open finding) " +
    "or is remediated by this reset (webhook-log purge, dispatch dedupe, refund unlink, payout T4f fail, wallet fee_correction). " +
    "Retained demo orders/ledger history per operator instruction (products/sellers/buyers preserved).";
  await sql(
    "resolve LEDGER_LINE_INVALID + HOLD_RELEASE_UNJUSTIFIED as false_positive (permanent, documented)",
    `UPDATE "FinFinding" SET status = 'false_positive', "resolvedAt" = now(), "resolvedBy" = '${OPERATOR}',
       "resolutionNote" = '${permanentNote.replace(/'/g, "''")}'
     WHERE status IN ('open','escalated') AND code IN ('LEDGER_LINE_INVALID','HOLD_RELEASE_UNJUSTIFIED')`
  );
  await sql(
    "resolve all other open/escalated findings",
    `UPDATE "FinFinding" SET status = 'resolved', "resolvedAt" = now(), "resolvedBy" = '${OPERATOR}',
       "resolutionNote" = '${generalNote.replace(/'/g, "''")}'
     WHERE status IN ('open','escalated')`
  );
  await sql(
    "release active containments",
    `UPDATE "FinContainment" SET status = 'released', "releasedAt" = now(), "releasedBy" = '${OPERATOR}',
       "releaseNote" = 'ops-reset ${NOTE_DATE}: containment kept its guard through the investigation window; the triggering finding is resolved as smoke-test residue. Released by operator-authorized reset.'
     WHERE status = 'active'`
  );
  await sql(
    "prune FinScan history (keep newest 12)",
    `DELETE FROM "FinScan" WHERE id NOT IN (SELECT id FROM "FinScan" ORDER BY "startedAt" DESC LIMIT 12)`
  );

  // 5. Final state report.
  const after = await pool.query(
    `SELECT
      (SELECT count(*)::int FROM "WebhookDelivery" WHERE status='pending') pending_deliveries,
      (SELECT count(*)::int FROM "WebhookEndpoint") endpoints,
      (SELECT count(*)::int FROM "PaymentWebhookLog") payment_webhook_logs,
      (SELECT count(*)::int FROM "FinFinding" WHERE status IN ('open','escalated')) open_findings,
      (SELECT count(*)::int FROM "FinContainment" WHERE status='active') active_containments,
      (SELECT count(*)::int FROM "Payout" WHERE status='processing') processing_payouts,
      (SELECT count(*)::int FROM "AnalyticsEvent") analytics_events,
      (SELECT count(*)::int FROM "NotificationLog" WHERE status='queued') queued_notifications,
      (SELECT count(*)::int FROM "Order") orders,
      (SELECT count(*)::int FROM "Product") products,
      (SELECT count(*)::int FROM "Seller") sellers,
      (SELECT count(*)::int FROM "ShopperUser") buyers,
      (SELECT count(*)::int FROM "FinScan") fin_scans`
  );
  console.log("\nPOST-STATE:", JSON.stringify(after.rows[0], null, 2));
}

main()
  .catch((e) => { console.error("PHASE2 FAILED:", e); process.exitCode = 1; })
  .finally(async () => { await pool.end(); await db.$disconnect().catch(() => {}); });
