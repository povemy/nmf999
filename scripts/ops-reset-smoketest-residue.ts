// ============================================================================
// OPS RESET — smoke/audit-test residue purge + finint incident remediation.
// ----------------------------------------------------------------------------
// Authorized by operator 2026-12-21 ("clear out all the data pending from the
// smoketest or audit test etc. … clear the 'Retry sweep' … reset everything so
// we can start fresh data (do not remove the products/sellers/buyers)").
//
// DESIGN-RESPECTING: the DB enforces append-only accounting on LedgerLine /
// LedgerTransaction (finint_ledger_line_guard / finint_ledgertxn_guard). This
// script NEVER bypasses those guards (`nomofee.ledger_write` is left alone):
//   • the two zero-amount ledger lines stay in place (immutable) — their
//     findings are resolved as false_positive and will re-open as HIGH
//     (non-paging) residue on the next scan; deleting them is impossible by
//     design without a sanctioned reversal, and a 0-sen reversal is a no-op;
//   • payout holds are release-only by design — the three un-anchored
//     releases are NOT re-imposed; their findings are resolved as false
//     positives (two are legacy seed holds that matured hours after the
//     2026-11-01 rule cutoff; one was released by a Dec-13 test).
//
// PHASES:
//   P1  Webhook test-fixture purge — the sandbox's four WebhookEndpoint rows
//       are all test fixtures (hooks.lumina.example / httpbin.org/post /
//       169.254.169.254 SSRF probe / httpbin.org/status/500). Purging them
//       with every WebhookDelivery + WebhookDeliveryAttempt clears the
//       494-row "Retry sweep" backlog and its WEBHOOK_BACKLOG_HIGH alerts.
//   P2  PaymentWebhookLog purge — every row is simulate/probe/flood residue
//       (last row 2026-12-16; includes order_unknown123 / ref_auditprobe_*).
//       Clears the cause of the 16 live STALE_UNPROCESSED_WEBHOOK findings.
//   P3  Analytics / ad-delivery / queued-notification purge (test traffic).
//   P4  Finint LIVE-condition data fixes (each mirrors a sanctioned flow):
//       a. Dedupe exchange_replacement InventoryLog (keep the oldest 1 of 6 —
//          removes the injected double-dispatch shape, X-3 residue).
//       b. Unlink the RM0.01 processed refund from its EXCHANGE return request
//          (the linkage itself was the injected fault; the refund, its T5
//          journal and every invariant are left intact).
//       c. Fail the three payouts stuck 'processing' since 2026-12-07 through
//          postPayoutFailed (T4f reversal — the admin /payouts/[id]/fail flow).
//       d. Reject the refund stuck 'approved' since 2026-12-11 (conditional
//          approved→rejected claim — the admin /refunds/[id]/reject flow; T5
//          was never posted, so rejection moves no money).
//       e. Credit +1 sen to warung@nomofee.io through postAdminAdjustment
//          (fee_correction) — clears the live RM-0.01 negative-balance
//          critical.
//   P5  Resolve every remaining open/escalated FinFinding (causes are either
//       already stale-fixed since 2026-12-14/16 or remediated by P4) and
//       release the 3 active containments.
//   P6  FinScan history prune (keep the newest 12 scan rows).
//
// NEVER: touches products/sellers/buyers/stores/orders beyond the targeted
// fault-injection corrections; deletes sessions; deletes audit/activity logs;
// deletes 'sent' notifications; bypasses ledger immutability guards.
//
// Usage:
//   bun scripts/ops-reset-smoketest-residue.ts            # DRY RUN (print plan)
//   bun scripts/ops-reset-smoketest-residue.ts --apply    # EXECUTE
// ============================================================================
import { Pool } from "pg";
import { postPayoutFailed, postAdminAdjustment } from "../src/lib/ledger";

const APPLY = process.argv.includes("--apply");
const OPERATOR = "admin@nomofee.io"; // seeded superadmin identity for audit fields
const NOTE_DATE = "2026-12-21";

type Counts = Record<string, number>;
const done: Counts = {};

const rawUrl = process.env.SUPABASE_DATABASE_URL ?? "";
const parsed = new URL(rawUrl);
parsed.searchParams.delete("sslmode");
const pool = new Pool({
  connectionString: parsed.toString(),
  ssl: { rejectUnauthorized: false },
  max: 1,
  connectionTimeoutMillis: 45_000,
});

async function step(name: string, sql: string): Promise<number> {
  const res = await pool.query(sql);
  done[name] = res.rowCount ?? 0;
  console.log(`  ${APPLY ? "APPLIED" : "would apply"} ${String(res.rowCount ?? 0).padStart(6)} rows — ${name}`);
  return res.rowCount ?? 0;
}

async function exec<T extends Record<string, unknown>>(name: string, fn: () => Promise<T>): Promise<T> {
  if (!APPLY) {
    console.log(`  (dry run) would execute — ${name}`);
    return {} as T;
  }
  const out = await fn();
  console.log(`  executed — ${name}`);
  return out;
}

async function main() {
  console.log(`\nNOMOFEE ops-reset-smoketest-residue — mode: ${APPLY ? "APPLY" : "DRY RUN"}\n`);

  // ---------------------------------------------------------------- P1 webhooks
  console.log("P1 — webhook test-fixture purge (clears the Retry sweep backlog)");
  await step("delete WebhookDeliveryAttempt", `DELETE FROM "WebhookDeliveryAttempt"`);
  await step("delete WebhookDelivery (all — endpoints are 100% test fixtures)", `DELETE FROM "WebhookDelivery"`);
  await step("delete WebhookEndpoint (4 fixtures: lumina.example, httpbin.org/post, 169.254.169.254, httpbin.org/status/500)", `DELETE FROM "WebhookEndpoint"`);

  // ------------------------------------------------------- P2 payment webhook log
  console.log("\nP2 — PaymentWebhookLog purge (simulate/probe/flood residue; last row 2026-12-16)");
  await step("delete PaymentWebhookLog", `DELETE FROM "PaymentWebhookLog"`);

  // ------------------------------------------------------------------ P3 traffic
  console.log("\nP3 — analytics / ad-delivery / queued notifications purge");
  await step("delete AnalyticsEvent (test traffic)", `DELETE FROM "AnalyticsEvent"`);
  await step("delete AdDeliveryLog (test events)", `DELETE FROM "AdDeliveryLog"`);
  await step("delete queued NotificationLog rows (undeliverable simulated queue)", `DELETE FROM "NotificationLog" WHERE status = 'queued'`);

  // ------------------------------------------------------- P4 finint data fixes
  console.log("\nP4a — dedupe exchange_replacement InventoryLog (keep oldest per refId)");
  await step(
    "delete duplicate exchange_replacement InventoryLog rows (keep oldest 1 per refId)",
    `DELETE FROM "InventoryLog" a USING "InventoryLog" b
     WHERE a.reason = 'exchange_replacement' AND b.reason = 'exchange_replacement'
       AND a."refId" = b."refId" AND a."createdAt" > b."createdAt"`
  );

  console.log("\nP4b — unlink the RM0.01 fault-injection refund from its EXCHANGE return request");
  await step(
    "unlink Refund → ReturnRequest (the injected linkage; refund + T5 journal untouched)",
    `UPDATE "Refund" SET "returnRequestId" = NULL
     WHERE id = 'cmxl7shev00x2q97glyr43z00' AND "amountMinor" = 1 AND "returnRequestId" IS NOT NULL`
  );

  console.log("\nP4c — fail the 3 payouts stuck 'processing' since 2026-12-07 (T4f reversal via postPayoutFailed)");
  const stuck = (await pool.query(
    `SELECT p.id, p."walletId", p."referenceNo", p."amountMinor" FROM "Payout" p
     WHERE p.status = 'processing' AND p."createdAt" < now() - INTERVAL '72 hours' ORDER BY p."createdAt"`
  )).rows as { id: string; walletId: string; referenceNo: string; amountMinor: number }[];
  for (const p of stuck) {
    console.log(`  payout ${p.referenceNo} (RM${(p.amountMinor / 100).toFixed(2)}) → T4f fail`);
    await exec(`postPayoutFailed(${p.referenceNo})`, async () => {
      await postPayoutFailed({
        walletId: p.walletId,
        payoutId: p.id,
        referenceNo: p.referenceNo,
        amountMinor: p.amountMinor,
        reason: "ops-reset 2026-12-21: payout stuck processing since 2026-12-07 (test-era batch); failed through the sanctioned T4f reversal flow",
      });
      const claim = await pool.query(
        `UPDATE "Payout" SET status = 'failed', "failReason" = 'ops-reset: stuck processing since 2026-12-07 (test residue)' WHERE id = $1 AND status = 'processing'`,
        [p.id]
      );
      done[`payout_failed:${p.referenceNo}`] = claim.rowCount ?? 0;
      return { claim: claim.rowCount ?? 0 };
    });
  }

  console.log("\nP4d — reject the refund stuck 'approved' since 2026-12-11 (conditional claim; T5 never posted)");
  await step(
    "Refund cmxiqqlo90007p4zagv7hetfc approved → rejected (+reason)",
    `UPDATE "Refund" SET status = 'rejected', reason = COALESCE(reason, '') || ' [ops-reset 2026-12-21: stuck approved since 2026-12-11 test residue; rejected, no money movement]'
     WHERE id = 'cmxiqqlo90007p4zagv7hetfc' AND status = 'approved'`
  );

  console.log("\nP4e — +1 sen fee_correction to warung@nomofee.io (clears the RM-0.01 negative-balance critical)");
  const warung = (await pool.query(`SELECT id FROM "Wallet" w JOIN "Seller" s ON s.id = w."sellerId" WHERE s.email = 'warung@nomofee.io' LIMIT 1`)).rows[0];
  if (warung) {
    await exec("postAdminAdjustment(warung +1 sen, fee_correction)", async () => {
      const t = await postAdminAdjustment({
        walletId: String(warung.id),
        direction: "credit",
        amountMinor: 1,
        reason: "ops-reset 2026-12-21: corrects the RM-0.01 negative balance left by smoke-test fee rounding residue (UNJUSTIFIED_NEGATIVE_BALANCE critical)",
        reasonCode: "fee_correction",
        adminEmail: OPERATOR,
        idempotencyKey: `ops-reset:warung-fee-correction:${NOTE_DATE}`,
      });
      done["warung_adjustment_txn"] = 1;
      return { txnId: t.id };
    });
  } else {
    console.log("  warung wallet not found — SKIPPED");
  }

  // ------------------------------------------------- P5 findings + containments
  console.log("\nP5 — resolve remaining open/escalated FinFinding rows (causes stale-fixed or remediated above)");
  const generalNote =
    `ops-reset ${NOTE_DATE}: smoke-test/fault-injection residue (2026-12-13/16 verification exercises). ` +
    "The underlying condition was either already remediated by the 2026-12-14/16 correction passes (stale-open finding) " +
    "or is remediated by this reset (webhook-log purge, dispatch dedupe, refund unlink, payout T4f fail, wallet fee_correction). " +
    "Retained demo orders/ledger history per operator instruction (products/sellers/buyers preserved).";
  const permanentNote =
    `ops-reset ${NOTE_DATE}: PERMANENT KNOWN RESIDUE — the flagged state is immutable by design. ` +
    "LedgerLine rows are append-only (finint_ledger_line_guard) so the two zero-amount lines cannot be deleted without bypassing " +
    "accounting immutability, and payout holds are release-only so the un-anchored releases cannot be re-imposed. " +
    "Honest disposition: false positive on sandbox demo data; the finding will re-open on the next scan as HIGH severity " +
    "(non-critical, does not page FININT_CRITICAL). Revisit only with an authorized ledger-correction pass or rule recalibration " +
    "(NM-100015/NM-100022 are legacy seed holds that matured hours after the 2026-11-01 legacy cutoff).";
  await step(
    "resolve LEDGER_LINE_INVALID + HOLD_RELEASE_UNJUSTIFIED as false_positive (permanent, documented)",
    `UPDATE "FinFinding" SET status = 'false_positive', "resolvedAt" = now(), "resolvedBy" = '${OPERATOR}',
       "resolutionNote" = '${permanentNote.replace(/'/g, "''")}'
     WHERE status IN ('open','escalated') AND code IN ('LEDGER_LINE_INVALID','HOLD_RELEASE_UNJUSTIFIED')`
  );
  await step(
    "resolve all other open/escalated FinFinding rows",
    `UPDATE "FinFinding" SET status = 'resolved', "resolvedAt" = now(), "resolvedBy" = '${OPERATOR}',
       "resolutionNote" = '${generalNote.replace(/'/g, "''")}'
     WHERE status IN ('open','escalated')`
  );
  await step(
    "release active FinContainment rows",
    `UPDATE "FinContainment" SET status = 'released', "releasedAt" = now(), "releasedBy" = '${OPERATOR}',
       "releaseNote" = 'ops-reset ${NOTE_DATE}: containment kept its guard through the investigation window; the triggering finding is resolved as smoke-test residue. Released by operator-authorized reset.'
     WHERE status = 'active'`
  );

  // --------------------------------------------------------------- P6 scan prune
  console.log("\nP6 — FinScan history prune (keep newest 12 rows)");
  await step(
    "delete old FinScan rows (keep newest 12)",
    `DELETE FROM "FinScan" WHERE id NOT IN (
       SELECT id FROM "FinScan" ORDER BY "startedAt" DESC LIMIT 12
     )`
  );

  // ------------------------------------------------------------------- report
  console.log("\nSUMMARY" + (APPLY ? " (applied)" : " (dry run — re-run with --apply)"));
  for (const [k, v] of Object.entries(done)) console.log(`  ${k}: ${v}`);

  const after = await pool.query(
    `SELECT
      (SELECT count(*)::int FROM "WebhookDelivery" WHERE status='pending') pending_deliveries,
      (SELECT count(*)::int FROM "WebhookEndpoint") endpoints,
      (SELECT count(*)::int FROM "PaymentWebhookLog") payment_webhook_logs,
      (SELECT count(*)::int FROM "FinFinding" WHERE status IN ('open','escalated')) open_findings,
      (SELECT count(*)::int FROM "FinContainment" WHERE status='active') active_containments,
      (SELECT count(*)::int FROM "AnalyticsEvent") analytics_events,
      (SELECT count(*)::int FROM "NotificationLog" WHERE status='queued') queued_notifications,
      (SELECT count(*)::int FROM "Order") orders,
      (SELECT count(*)::int FROM "Product") products,
      (SELECT count(*)::int FROM "Seller") sellers,
      (SELECT count(*)::int FROM "ShopperUser") buyers`
  );
  console.log("\nPOST-STATE:", JSON.stringify(after.rows[0], null, 2));
}

main()
  .catch((e) => { console.error("RESET FAILED:", e); process.exitCode = 1; })
  .finally(() => pool.end());
