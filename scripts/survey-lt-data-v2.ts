/**
 * survey-lt-data-v2.ts — READ-ONLY follow-up survey.
 * Fixes v1's direction bug (values are "debit"/"credit", not "DR"/"CR") and
 * enumerates: k6 smoke buyers (buyer-*@verify.nomofee.io), the true
 * AFFILIATE_LIABILITY ledger picture, all AffiliateCommission/entries with
 * their orders, affiliate payouts, and remaining test-pattern accounts.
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
  console.log("=== A. buyer-*@verify.nomofee.io (k6 deployment-smoke buyers) ===");
  const smokeBuyerOrders = await db.order.findMany({
    where: { customerEmail: { startsWith: "buyer-", endsWith: "@verify.nomofee.io" } },
    select: { orderNumber: true, store: { select: { slug: true } }, status: true, totalMinor: true, createdAt: true, paidAt: true, shopperId: true, id: true },
    orderBy: { createdAt: "asc" },
  });
  console.log(`  orders: ${smokeBuyerOrders.length}`);
  for (const o of smokeBuyerOrders) console.log(`    ${o.orderNumber} ${o.store.slug} ${o.status} ${money(o.totalMinor)} ${o.createdAt.toISOString()} shopper=${o.shopperId ?? "guest"}`);
  const smokeBuyerShoppers = await db.shopperUser.findMany({
    where: { email: { startsWith: "buyer-", endsWith: "@verify.nomofee.io" } },
    select: { email: true, id: true, createdAt: true, fullName: true },
  });
  console.log(`  shopper accounts: ${smokeBuyerShoppers.length}`);
  for (const s of smokeBuyerShoppers) console.log(`    ${s.email} "${s.fullName}" ${s.createdAt.toISOString()}`);
  // other orders by these shopper accounts (different email spellings)
  const sbIds = smokeBuyerShoppers.map((s) => s.id);
  if (sbIds.length) {
    const extra = await db.order.findMany({
      where: { shopperId: { in: sbIds }, customerEmail: { not: { startsWith: "buyer-" } } },
      select: { orderNumber: true, customerEmail: true, store: { select: { slug: true } }, status: true, createdAt: true },
    });
    console.log(`  other orders by these shopper ids: ${extra.length}`);
    for (const o of extra) console.log(`    ${o.orderNumber} ${o.store.slug} ${o.status} email=${o.customerEmail} ${o.createdAt.toISOString()}`);
  }

  console.log("\n=== B. AFFILIATE_LIABILITY — true picture (debit/credit) ===");
  const affLines = await db.ledgerLine.findMany({
    where: { accountCode: "PLATFORM:AFFILIATE_LIABILITY" },
    select: { id: true, direction: true, amountMinor: true, txnId: true, refType: true, refId: true, memo: true },
    orderBy: { createdAt: "asc" },
  });
  const dr = affLines.filter((l) => l.direction === "debit").reduce((s, l) => s + l.amountMinor, 0);
  const cr = affLines.filter((l) => l.direction === "credit").reduce((s, l) => s + l.amountMinor, 0);
  console.log(`  lines: ${affLines.length} — DEBIT ${money(dr)} / CREDIT ${money(cr)} → balance (CR−DR) ${money(cr - dr)}`);
  for (const l of affLines) {
    const t = await db.ledgerTransaction.findUnique({ where: { id: l.txnId }, select: { txnType: true, occurredAt: true } });
    let orderNum = l.refId;
    if (l.refType === "order" && l.refId) {
      const o = await db.order.findUnique({ where: { id: l.refId }, select: { orderNumber: true, customerEmail: true, store: { select: { slug: true } } } });
      orderNum = o ? `${o.orderNumber} (${o.store.slug}, ${o.customerEmail})` : `${l.refId} (deleted?)`;
    }
    console.log(`    ${t?.txnType} ${l.direction} ${money(l.amountMinor)} ref=${l.refType}:${orderNum} at ${t?.occurredAt?.toISOString()} memo=${l.memo ?? ""}`);
  }

  console.log("\n=== C. AffiliateCommission + entries (all) ===");
  const commissions = await db.affiliateCommission.findMany({
    select: {
      orderNumber: true, orderId: true, storeId: true, poolMinor: true, status: true, createdAt: true,
      order: { select: { customerEmail: true, store: { select: { slug: true } }, paidAt: true } },
      entries: { select: { role: true, amountMinor: true, status: true, payoutId: true } },
    },
    orderBy: { createdAt: "asc" },
  });
  for (const c of commissions) {
    console.log(`  ${c.orderNumber} (${c.order.store.slug}, ${c.order.customerEmail}) pool=${money(c.poolMinor)} commStatus=${c.status} ${c.createdAt.toISOString()} entries=[${c.entries.map((e) => `${e.role}:${money(e.amountMinor)}:${e.status}${e.payoutId ? `→payout` : ""}`).join(", ")}]`);
  }

  console.log("\n=== D. AffiliatePayout rows ===");
  const payouts = await db.affiliatePayout.findMany({
    select: { id: true, affiliateId: true, amountMinor: true, status: true, reference: true, requestedAt: true, processedAt: true, affiliate: { select: { user: { select: { email: true } } } } },
    orderBy: { requestedAt: "asc" },
  });
  console.log(`  count: ${payouts.length}`);
  for (const p of payouts) console.log(`    ${p.id} ${p.affiliate?.user?.email ?? p.affiliateId} ${money(p.amountMinor)} ${p.status} ref=${p.reference ?? "-"} ${p.requestedAt.toISOString()}`);

  console.log("\n=== E. Affiliate profiles — test/seed ownership ===");
  const profiles = await db.affiliateProfile.findMany({
    select: { id: true, slug: true, user: { select: { email: true, fullName: true } }, status: true, createdAt: true },
    orderBy: { createdAt: "asc" },
  });
  for (const p of profiles) console.log(`    ${p.slug} (${p.user?.email}) status=${p.status} ${p.createdAt.toISOString()}`);

  console.log("\n=== F. Other test-pattern shoppers ===");
  const perfShoppers = await db.shopperUser.findMany({
    where: { OR: [{ email: { endsWith: "@perftest.invalid" } }, { email: { startsWith: "perf-" } }] },
    select: { email: true, id: true, createdAt: true },
  });
  console.log(`  perf-buyer shoppers: ${perfShoppers.length}`);
  for (const s of perfShoppers.slice(0, 20)) console.log(`    ${s.email} ${s.createdAt.toISOString()}`);
  if (perfShoppers.length > 20) console.log(`    … +${perfShoppers.length - 20} more`);
  const perfOrders = await db.order.findMany({
    where: { OR: [{ customerEmail: { endsWith: "@perftest.invalid" } }, { shopperId: { in: perfShoppers.map((s) => s.id) } }] },
    select: { orderNumber: true, store: { select: { slug: true } }, status: true, totalMinor: true, createdAt: true },
  });
  console.log(`  orders by perf buyers: ${perfOrders.length}`);
  for (const o of perfOrders.slice(0, 20)) console.log(`    ${o.orderNumber} ${o.store.slug} ${o.status} ${money(o.totalMinor)} ${o.createdAt.toISOString()}`);

  console.log("\n=== G. All remaining orders NOT in any known scope — sanity scan by email domain ===");
  const allOrders = await db.order.findMany({
    select: { customerEmail: true, orderNumber: true, createdAt: true, store: { select: { slug: true } } },
    where: { customerEmail: { not: "" } },
    orderBy: { createdAt: "asc" },
  });
  const domainCount: Record<string, { n: number; first: string; last: string; stores: Set<string> }> = {};
  for (const o of allOrders) {
    const d = o.customerEmail.split("@")[1] ?? "(none)";
    domainCount[d] ??= { n: 0, first: o.createdAt.toISOString().slice(0, 10), last: o.createdAt.toISOString().slice(0, 10), stores: new Set() };
    domainCount[d].n++;
    domainCount[d].last = o.createdAt.toISOString().slice(0, 10);
    domainCount[d].stores.add(o.store.slug);
  }
  for (const [d, v] of Object.entries(domainCount).sort((a, b) => b[1].n - a[1].n)) {
    console.log(`    ${d}: ${v.n} orders (${v.first}..${v.last}) stores=[${[...v.stores].slice(0, 6).join(",")}${v.stores.size > 6 ? "…" : ""}]`);
  }

  console.log("\nSurvey v2 complete (read-only).");
}

main()
  .catch((e) => { console.error("FATAL:", e); process.exitCode = 1; })
  .finally(() => db.$disconnect());
