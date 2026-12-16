// ============================================================================
// P3 FIXTURES CLEANUP — removes [LT]-owned rows for one RUN_ID only.
// Historical financial records are NEVER touched: only the [LT] products of
// this run are removed, and orders/journals are left in place (verified by
// verify.ts first; orders with [LT] items are historical evidence).
// Run: RUN_ID=<same> bun tests/performance/fixtures/cleanup.ts
// @ts-nocheck
import { db } from "../../../src/lib/db";

const RUN_ID = process.env.RUN_ID;
if (!RUN_ID) throw new Error("RUN_ID env required");

const products = await db.product.findMany({
  where: { slug: { startsWith: `lt-p3-` }, title: { contains: RUN_ID } },
  select: { id: true, slug: true },
});
let removed = 0;
for (const p of products) {
  // Variants are FK-cascaded; orders/journals keep their snapshot copies.
  await db.product.delete({ where: { id: p.id } });
  removed++;
}
// [LT] shoppers of this run (pool + any k6-registered) — demo data only.
// Collect ids FIRST so their Session rows can be deleted by userId (Session
// has a plain userId column, no relation — the relation filter would throw).
const ltShoppers = await db.shopperUser.findMany({
  where: { email: { startsWith: `lt-${RUN_ID}-` } },
  select: { id: true },
});
if (ltShoppers.length > 0) {
  await db.session.deleteMany({ where: { userId: { in: ltShoppers.map((s) => s.id) }, userType: "shopper" } });
}
const shoppers = await db.shopperUser.deleteMany({ where: { email: { startsWith: `lt-${RUN_ID}-` } } });
console.log(`[p3-fixtures] cleanup runId=${RUN_ID}: products removed=${removed}, shoppers removed=${shoppers.count}, sessions purged=${ltShoppers.length}`);
process.exit(0);
