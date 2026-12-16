// ============================================================================
// P3 INTEGRITY VERIFIER — DB-side proof after every load run (ported from
// scripts/loadtest-k6/verify-integrity.ts with report-folder output).
//   • oversell: flash stock >= 0 AND stock + paid == initial
//   • idempotency: every k6 idem key → at most 1 order
//   • exactly-once money: every paid [LT] order → exactly ONE T1 txn
//   • ledger invariants balanced (no hard drift) — financial authority intact
//   • expiry backlog state (the F3 rail that drains the abandoned checkouts)
// Run: RUN_ID=<same> OUT=<report folder> bun tests/performance/fixtures/verify.ts
// @ts-nocheck
import { db } from "../../../src/lib/db";
import { writeFileSync } from "node:fs";

let failures = 0;
const lines = [];
const check = (name, ok, detail = "") => {
  const line = `${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`;
  lines.push(line);
  console.log(line);
  if (!ok) failures++;
};

const RUN_ID = process.env.RUN_ID;
if (!RUN_ID) throw new Error("RUN_ID env required");
const FLASH_STOCK = Number(process.env.FLASH_STOCK ?? 3000);

const flash = await db.product.findFirst({
  where: { slug: `lt-p3-flash-${RUN_ID}` },
  include: { variants: true },
});
if (flash) {
  const v = flash.variants[0];
  const paidForVariant = await db.orderItem.count({ where: { variantId: v.id, order: { status: "paid" } } });
  // PART 3 model fix: abandoned-but-created checkouts hold stock RESERVATIONS
  // (CAS-decremented at create; the F3 expiry sweep restocks them after
  // expiresAt). The correct invariant is
  //   stock + paid + pendingReservations == initial
  // — the old formula (stock + paid == initial) FALSELY failed whenever the
  // funnel legitimately left unpaid orders behind (which is BY DESIGN in the
  // abandonment model). Pending = payment_pending orders not yet swept.
  const pendingForVariant = await db.orderItem.count({ where: { variantId: v.id, order: { status: "payment_pending" } } });
  check("oversell guard: final stock >= 0", v.stock >= 0, `stock=${v.stock}`);
  check(
    "stock arithmetic: stock + paid + pendingReservations == initial",
    v.stock + paidForVariant + pendingForVariant === FLASH_STOCK,
    `stock=${v.stock} paid=${paidForVariant} pending=${pendingForVariant} initial=${FLASH_STOCK}`,
  );
} else {
  check("flash fixture present", false, "runId mismatch?");
}

// duplicate-order guard: k6 idem keys map to at most one order
// (benchmark scenarios mint lt-p3- journeys, lt-b7- flash-sale, lt-b8- idem keys)
const idemPrefixes = [`lt-p3-${RUN_ID}`, `lt-b7-${RUN_ID}`, `lt-b8-${RUN_ID}`];
const keys = await db.order.groupBy({
  by: ["idemKey"],
  where: { idemKey: { startsWith: `lt-` } },
  _count: { _all: true },
});
const relevant = keys.filter((k) => idemPrefixes.some((p) => k.idemKey.startsWith(p)));
const dupes = relevant.filter((k) => k._count._all > 1);
check("idempotency: every k6 idem key → at most 1 order", dupes.length === 0, `keys=${relevant.length} duplicated=${dupes.length}`);

// exactly-once T1 for paid [LT] orders (all benchmark key families)
const paidOrders = await db.order.findMany({
  where: { status: "paid", OR: idemPrefixes.map((p) => ({ idemKey: { startsWith: p } })) },
  select: { id: true },
});
let t1Bad = 0;
for (const o of paidOrders) {
  const n = await db.ledgerTransaction.count({ where: { dedupKey: `order_paid:order:${o.id}` } });
  if (n !== 1) t1Bad++;
}
check("exactly-once money: every paid order → exactly 1 T1 txn", t1Bad === 0, `paidOrders=${paidOrders.length} violations=${t1Bad}`);

// ledger invariants — financial authority untouched by the load run
const { runLedgerInvariants } = await import("../../../src/lib/ledger");
const inv = await runLedgerInvariants();
check("ledger invariants balanced (no hard drift)", inv.ok && inv.hardDrift.length === 0, `txns=${inv.txnCount} hardDrift=${inv.hardDrift.length}`);

// expiry backlog — the abandoned checkouts drain through the F3 rail
const backlog = await db.paymentGroup.count({ where: { status: "requires_payment", expiresAt: { lt: new Date() } } });
lines.push(`INFO  expiry backlog now: ${backlog} (drains ≤ interval + batch pass per tick)`);

const report = { suite: "p3-integrity", runId: RUN_ID, at: new Date().toISOString(), failures, checks: lines, expiryBacklog: backlog };
const out = process.env.OUT ?? `tests/performance/reports/${RUN_ID}/integrity.json`;
writeFileSync(out, JSON.stringify(report, null, 2));
lines.forEach((l) => console.log(l));
console.log(`\n${failures === 0 ? "ALL PASS" : failures + " FAILURES"} — saved ${out}`);
process.exit(failures === 0 ? 0 : 1);
