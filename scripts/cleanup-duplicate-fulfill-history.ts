// ONE-TIME data fix (seller feedback 2026-12-06 — duplicate fulfill clicks):
//   The fulfill route used to accept processing → processing transitions, so
//   every extra "Mark fulfilled" click appended another duplicate Processing
//   row to OrderStatusHistory (route is now idempotent). This script inspects
//   all same→same history rows, then deletes ONLY the processing→processing
//   artifacts — the first legit fulfill is paid → processing and stays.
import { PrismaClient } from "@prisma/client";
const db = new PrismaClient();

async function main() {
  // --- 1. survey: which same→same rows exist? ---
  const sameSame = await db.$queryRaw<{ fromstatus: string; tostatus: string; n: bigint }[]>`
    SELECT "fromStatus" AS fromstatus, "toStatus" AS tostatus, COUNT(*)::bigint AS n
    FROM "OrderStatusHistory"
    WHERE "fromStatus" = "toStatus"
    GROUP BY 1, 2 ORDER BY n DESC`;
  if (sameSame.length === 0) {
    console.log("No same→same status history rows found — nothing to do.");
    return;
  }
  for (const r of sameSame) console.log(`  ${r.fromstatus} → ${r.tostatus}: ${r.n} rows`);

  // --- 2. scope: processing → processing (the fulfill-click artifact) ---
  const dupes = await db.orderStatusHistory.findMany({
    where: { fromStatus: "processing", toStatus: "processing" },
    select: { id: true, orderId: true, createdAt: true, note: true },
    orderBy: { createdAt: "asc" },
  });
  console.log(`\nDuplicate processing→processing rows: ${dupes.length}`);
  const byOrder = new Map<string, typeof dupes>();
  for (const d of dupes) {
    const list = byOrder.get(d.orderId) ?? [];
    list.push(d);
    byOrder.set(d.orderId, list);
  }
  for (const [orderId, rows] of byOrder) {
    const o = await db.order.findUnique({ where: { id: orderId }, select: { orderNumber: true, status: true } });
    console.log(`  - ${o?.orderNumber ?? orderId} (now '${o?.status}'): ${rows.length} duplicate rows`);
  }

  // --- 3. delete them ---
  const res = await db.orderStatusHistory.deleteMany({
    where: { fromStatus: "processing", toStatus: "processing" },
  });
  console.log(`\nDeleted ${res.count} duplicate rows. Legit paid→processing entries are untouched.`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => db.$disconnect());
