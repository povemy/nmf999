/**
 * survey-lt-data-v5.ts — READ-ONLY: qa.shopper + qa.browser.final order
 * pattern analysis (are they load-test purchase traffic?), plus remaining
 * scope sanity: distinct store-level order counts post-purge.
 */
import { PrismaClient } from "@prisma/client";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
function loadDotEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of readFileSync(join(PROJECT_ROOT, ".env"), "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z][A-Z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
  return out;
}
const db = new PrismaClient({ datasources: { db: { url: loadDotEnv().SUPABASE_DATABASE_URL } } });
const money = (m: number) => `RM ${(m / 100).toFixed(2)}`;

async function main() {
  for (const email of ["qa.shopper@nomofee.test", "qa.browser.final@nomofee.test"]) {
    console.log(`\n=== ${email} ===`);
    const shopper = await db.shopperUser.findUnique({ where: { email }, select: { id: true, createdAt: true } });
    const orders = await db.order.findMany({
      where: { customerEmail: email },
      select: { orderNumber: true, store: { select: { slug: true } }, status: true, totalMinor: true, createdAt: true, items: { select: { title: true, qty: true } } },
      orderBy: { createdAt: "asc" },
    });
    console.log(`  shopper created: ${shopper?.createdAt?.toISOString()} — orders: ${orders.length}`);
    const byDay: Record<string, number> = {};
    const byStatus: Record<string, number> = {};
    const byStoreC: Record<string, number> = {};
    let gmv = 0;
    for (const o of orders) {
      const d = o.createdAt.toISOString().slice(0, 10);
      byDay[d] = (byDay[d] ?? 0) + 1;
      byStatus[o.status] = (byStatus[o.status] ?? 0) + 1;
      byStoreC[o.store.slug] = (byStoreC[o.store.slug] ?? 0) + 1;
      if (["paid", "processing", "shipped", "delivered", "received", "completed", "partially_refunded"].includes(o.status)) gmv += o.totalMinor;
    }
    console.log(`  by day: ${JSON.stringify(byDay)}`);
    console.log(`  by status: ${JSON.stringify(byStatus)}`);
    console.log(`  by store: ${JSON.stringify(byStoreC)} — paid GMV ${money(gmv)}`);
    console.log(`  first 5: ${orders.slice(0, 5).map((o) => `${o.orderNumber}(${o.store.slug},${o.status},${money(o.totalMinor)})`).join(" ")}`);
    console.log(`  last 5: ${orders.slice(-5).map((o) => `${o.orderNumber}(${o.store.slug},${o.status},${money(o.totalMinor)})`).join(" ")}`);
    const itemTitles = new Set<string>();
    for (const o of orders.slice(0, 30)) for (const i of o.items) itemTitles.add(i.title);
    console.log(`  sample item titles: ${[...itemTitles].slice(0, 10).join(" | ")}`);
  }

  console.log("\n=== post-purge order counts per store (current dataset sanity) ===");
  const ltStores = await db.store.findMany({ where: { OR: [{ name: { startsWith: "[LT]" } }, { slug: { startsWith: "lt-" } }] }, select: { id: true } });
  const ltStoreIds = ltStores.map((s) => s.id);
  const verifyShoppers = await db.shopperUser.findMany({ where: { email: { endsWith: "@verify.nomofee.io" } }, select: { id: true, email: true } });
  const e2eIds = verifyShoppers.filter((s) => s.email !== "aff-alpha@verify.nomofee.io").map((s) => s.id);
  const e2eEmails = verifyShoppers.filter((s) => s.email !== "aff-alpha@verify.nomofee.io").map((s) => s.email);
  const probeShoppers = await db.shopperUser.findMany({ where: { email: { endsWith: "@probe.local" } }, select: { id: true } });
  const probeIds = probeShoppers.map((s) => s.id);
  const ltShoppers = await db.shopperUser.findMany({
    where: { OR: [{ email: { startsWith: "lt-", endsWith: "@lt.test" } }, { email: { startsWith: "lt-", endsWith: "@lt.nomofee.test" } }, { email: { contains: "@lt." } }] },
    select: { id: true },
  });
  const purged = { OR: [
    { storeId: { in: ltStoreIds } },
    { shopperId: { in: [...ltShoppers.map((s) => s.id), ...e2eIds, ...probeIds] } },
    { customerEmail: { in: e2eEmails } },
    { customerEmail: { startsWith: "lt-" } },
    { customerEmail: { endsWith: "@lt.test" } },
    { customerEmail: { endsWith: "@probe.local" } },
    { orderNumber: { startsWith: "NM-PDPATEST" } },
  ] };
  const totalOrders = await db.order.count();
  const purgeCount = await db.order.count({ where: purged });
  const qaPurge = await db.order.count({ where: { customerEmail: { in: ["qa.shopper@nomofee.test", "qa.browser.final@nomofee.test"] } } });
  console.log(`  total orders now: ${totalOrders}`);
  console.log(`  purge scope (without qa.*): ${purgeCount} → remaining ${totalOrders - purgeCount}`);
  console.log(`  qa.shopper + qa.browser.final orders: ${qaPurge} → remaining if included ${totalOrders - purgeCount - qaPurge}`);
  const remainingStores = await db.store.findMany({ select: { slug: true, name: true, _count: { select: { orders: true } } } } as never);
  console.log("  per-store order counts NOW:");
  for (const s of (remainingStores as unknown as Array<{ slug: string; name: string; _count: { orders: number } }>).sort((a, b) => b._count.orders - a._count.orders)) {
    console.log(`    ${s.slug} (${s.name}): ${s._count.orders}`);
  }
  console.log("\nSurvey v5 complete (read-only).");
}

main()
  .catch((e) => { console.error("FATAL:", e); process.exitCode = 1; })
  .finally(() => db.$disconnect());
