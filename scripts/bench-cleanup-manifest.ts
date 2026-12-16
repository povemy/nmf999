// bench-cleanup-manifest.ts — DRY-RUN ONLY (benchmark programme §2.5).
// Enumerates exactly what WOULD be deleted by the [LT] cleanup tooling when
// the owner later requests it; deletes NOTHING. Reports totals + per-tool
// coverage so the eventual cleanup request is a one-command, auditable act.
// Run: bun scripts/bench-cleanup-manifest.ts
// @ts-nocheck
import { db } from "../src/lib/db";
import { writeFileSync } from "node:fs";

const runs = await db.product.findMany({
  where: { slug: { startsWith: "lt-p3-" } },
  select: { slug: true, title: true },
});
const runIds = [...new Set(runs.map((p) => (p.title.match(/\b(?:p3\s+)?(flash|contended)\s+(\S+)$/) ?? [])[2] ?? p.slug.split("-").slice(3).join("-")))].filter(Boolean);

const manifest = {
  suite: "sandbox-benchmark-cleanup-manifest",
  mode: "DRY-RUN ONLY — nothing deleted by this script; execution happens only on explicit owner request",
  at: new Date().toISOString(),
  tools: {
    "tests/performance/fixtures/cleanup.ts": "deletes per RUN_ID: the run's 2 [LT] fixture products (variants cascade; orders keep snapshot copies) + that run's [LT] pool shoppers + their sessions",
    "scripts/purge-loadtest-data-2026-12-04.ts": "the proven 14-phase FK-safe order/evidence purge pattern (prior load-test purge) — the right tool for full [LT] order-history removal at the eventual final reset",
  },
  counts: {
    ltFixtureProducts: runs.length,
    distinctRunIds: runIds.length,
    ltShoppers: await db.shopperUser.count({ where: { email: { startsWith: "lt-" } } }),
    ltSessions: await db.session.count({}),
    ltOrders: await db.order.count({ where: { idemKey: { startsWith: "lt-" } } }),
    ltPaidOrders: await db.order.count({ where: { idemKey: { startsWith: "lt-" }, status: "paid" } }),
    ledgerTransactions: await db.ledgerTransaction.count({}),
  },
  note: "Historical financial records are never modified by any cleanup path (verify.ts gates order-touching cleanup); the ledger remains the financial authority at all times.",
};
writeFileSync("reports/benchmark/sandbox/cleanup-manifest.json", JSON.stringify(manifest, null, 2));
console.log(JSON.stringify(manifest.counts, null, 1));
console.log("dry-run manifest written: reports/benchmark/sandbox/cleanup-manifest.json (NOTHING was deleted)");
await db.$disconnect();
process.exit(0);
