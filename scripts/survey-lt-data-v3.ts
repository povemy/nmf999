/**
 * survey-lt-data-v3.ts — READ-ONLY final pre-purge survey.
 *  - All @verify.nomofee.io + probe.local shoppers (minus seeded demo aff-alpha)
 *  - probe.local orders
 *  - Seller Payout/PayoutBatch state for LT + real sellers; payout txns on in-scope wallets
 *  - CORRECT debit/credit aggregation of in-scope ledger lines + simulated post-purge wallet truth
 *  - nomofee.test local-part scan (test-suite artifacts on real stores)
 *  - tradecasm affiliate footprint
 *  - affiliate link/collection/touch rows for e2e test profiles
 *  - NM-PDPATEST detail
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
  console.log("=== A. verify.nomofee.io + probe.local shoppers ===");
  const verifyShoppers = await db.shopperUser.findMany({
    where: { email: { endsWith: "@verify.nomofee.io" } },
    select: { id: true, email: true, createdAt: true, fullName: true },
    orderBy: { createdAt: "asc" },
  });
  for (const s of verifyShoppers) console.log(`  ${s.email} "${s.fullName}" ${s.createdAt.toISOString()} ${s.email === "aff-alpha@verify.nomofee.io" ? "→ SEEDED DEMO (keep)" : "→ e2e artifact"}`);
  const probeShoppers = await db.shopperUser.findMany({ where: { email: { endsWith: "@probe.local" } }, select: { id: true, email: true, createdAt: true } });
  console.log(`  probe.local shoppers: ${probeShoppers.length}`);
  for (const s of probeShoppers) console.log(`    ${s.email} ${s.createdAt.toISOString()}`);

  console.log("\n=== B. probe.local orders ===");
  const probeOrders = await db.order.findMany({
    where: { customerEmail: { endsWith: "@probe.local" } },
    select: { orderNumber: true, store: { select: { slug: true } }, status: true, totalMinor: true, createdAt: true, id: true, paymentGroupId: true },
  });
  for (const o of probeOrders) console.log(`  ${o.orderNumber} ${o.store.slug} ${o.status} ${money(o.totalMinor)} ${o.createdAt.toISOString()}`);
  const probeOrderIds = probeOrders.map((o) => o.id);

  console.log("\n=== C. Full purge-scope definition check ===");
  const ltStores = await db.store.findMany({ where: { OR: [{ name: { startsWith: "[LT]" } }, { slug: { startsWith: "lt-" } }] }, select: { id: true, slug: true, sellerId: true } });
  const ltStoreIds = ltStores.map((s) => s.id);
  const ltSellerIds = ltStores.map((s) => s.sellerId);
  const e2eEmails = verifyShoppers.filter((s) => s.email !== "aff-alpha@verify.nomofee.io").map((s) => s.email);
  const e2eShopperIds = verifyShoppers.filter((s) => s.email !== "aff-alpha@verify.nomofee.io").map((s) => s.id);
  const probeIds = probeShoppers.map((s) => s.id);
  const ltShoppers = await db.shopperUser.findMany({
    where: { OR: [{ email: { startsWith: "lt-", endsWith: "@lt.test" } }, { email: { startsWith: "lt-", endsWith: "@lt.nomofee.test" } }, { email: { contains: "@lt." } }] },
    select: { id: true, email: true },
  });
  const ltShopperIds = ltShoppers.map((s) => s.id);
  console.log(`  LT shoppers: ${ltShopperIds.length}, e2e verify shoppers (excl aff-alpha): ${e2eShopperIds.length}, probe shoppers: ${probeIds.length}`);

  const scopeOrders = await db.order.findMany({
    where: {
      OR: [
        { storeId: { in: ltStoreIds } },
        { shopperId: { in: [...ltShopperIds, ...e2eShopperIds, ...probeIds] } },
        { customerEmail: { in: [...e2eEmails] } },
        { customerEmail: { startsWith: "lt-" } },
        { customerEmail: { endsWith: "@lt.test" } },
        { customerEmail: { endsWith: "@probe.local" } },
        { orderNumber: { startsWith: "NM-PDPATEST" } },
      ],
    },
    select: { id: true, orderNumber: true, storeId: true, store: { select: { slug: true } }, status: true, totalMinor: true, shopperId: true, customerEmail: true, paymentGroupId: true },
    orderBy: { orderNumber: "asc" },
  });
  console.log(`  TOTAL scope orders: ${scopeOrders.length}`);
  const byStore: Record<string, { n: number; paidN: number; gmv: number }> = {};
  for (const o of scopeOrders) {
    byStore[o.store.slug] ??= { n: 0, paidN: 0, gmv: 0 };
    byStore[o.store.slug].n++;
    if (["paid", "processing", "shipped", "delivered", "received", "completed", "partially_refunded"].includes(o.status)) {
      byStore[o.store.slug].paidN++;
      byStore[o.store.slug].gmv += o.totalMinor;
    }
  }
  for (const [k, v] of Object.entries(byStore)) console.log(`    ${k}: ${v.n} orders (${v.paidN} money-moving, GMV ${money(v.gmv)})`);
  const scopeOrderIds = scopeOrders.map((o) => o.id);
  const scopeGroupIds = [...new Set(scopeOrders.map((o) => o.paymentGroupId).filter(Boolean))] as string[];

  console.log("\n=== D. Ledger txns in scope (correct debit/credit) ===");
  const scopeTxns = await db.ledgerTransaction.findMany({
    where: { OR: [{ refType: "order", refId: { in: scopeOrderIds } }, { refType: "payment_group", refId: { in: scopeGroupIds } }] },
    select: { id: true, txnType: true, refType: true, refId: true },
  });
  const byType: Record<string, number> = {};
  for (const t of scopeTxns) byType[t.txnType] = (byType[t.txnType] ?? 0) + 1;
  console.log(`  txns: ${scopeTxns.length} by type: ${JSON.stringify(byType)}`);
  const scopeLines = await db.ledgerLine.findMany({
    where: { OR: [{ txnId: { in: scopeTxns.map((t) => t.id) } }, { refType: "order", refId: { in: scopeOrderIds } }] },
    select: { accountCode: true, direction: true, amountMinor: true, walletId: true, memo: true },
  });
  console.log(`  lines: ${scopeLines.length}`);
  const agg: Record<string, { dr: number; cr: number }> = {};
  for (const l of scopeLines) {
    agg[l.accountCode] ??= { dr: 0, cr: 0 };
    if (l.direction === "debit") agg[l.accountCode].dr += l.amountMinor; else agg[l.accountCode].cr += l.amountMinor;
  }
  for (const [k, v] of Object.entries(agg).sort()) console.log(`    ${k}: DR ${money(v.dr)} / CR ${money(v.cr)}`);
  const scopeWalletIds = [...new Set(scopeLines.map((l) => l.walletId).filter(Boolean))] as string[];

  console.log("\n=== E. Affiliate-payout txns (not order-scoped) ===");
  const affPayoutTxns = await db.ledgerTransaction.findMany({ where: { txnType: { contains: "affiliate_payout" } }, select: { id: true, txnType: true, refId: true } });
  console.log(`  affiliate_payout* txns: ${affPayoutTxns.length}`);
  for (const t of affPayoutTxns) console.log(`    ${t.id} ${t.txnType} ref=${t.refId}`);

  console.log("\n=== F. Seller Payout rows/batches touching LT sellers or in-scope wallets ===");
  const ltPayouts = await db.payout.findMany({
    where: { OR: [{ sellerId: { in: ltSellerIds } }, { walletId: { in: scopeWalletIds } }] },
    select: { id: true, sellerId: true, walletId: true, amountMinor: true, status: true, referenceNo: true, createdAt: true, batchId: true },
  });
  console.log(`  payouts on LT sellers / scope wallets: ${ltPayouts.length}`);
  for (const p of ltPayouts) console.log(`    ${p.id} wallet=${p.walletId} ${money(p.amountMinor)} ${p.status} ref=${p.referenceNo} batch=${p.batchId ?? "-"} ${p.createdAt.toISOString()}`);
  const payoutTxns = await db.ledgerTransaction.findMany({
    where: { OR: [{ txnType: "payout_initiated" }, { txnType: "payout_confirmed" }, { txnType: "payout_failed" }] },
    select: { id: true, txnType: true, refId: true, lines: { select: { accountCode: true, direction: true, amountMinor: true, walletId: true } } },
  });
  console.log(`  payout* txns total: ${payoutTxns.length}`);
  const payoutWallets: Record<string, { dr: number; cr: number; types: string[] }> = {};
  for (const t of payoutTxns) for (const l of t.lines) {
    if (!l.walletId) continue;
    payoutWallets[l.walletId] ??= { dr: 0, cr: 0, types: [] };
    if (l.direction === "debit") payoutWallets[l.walletId].dr += l.amountMinor; else payoutWallets[l.walletId].cr += l.amountMinor;
    if (!payoutWallets[l.walletId].types.includes(t.txnType)) payoutWallets[l.walletId].types.push(t.txnType);
  }
  for (const [wid, v] of Object.entries(payoutWallets)) console.log(`    wallet ${wid}: DR ${money(v.dr)} / CR ${money(v.cr)} [${v.types.join(",")}]`);

  console.log("\n=== G. Simulated post-purge wallet truth (scope wallets) ===");
  for (const wid of scopeWalletIds) {
    const allLines = await db.ledgerLine.findMany({ where: { walletId: wid }, select: { direction: true, amountMinor: true, availableAt: true, txnId: true } });
    const now = new Date();
    const keep = allLines.filter((l) => !scopeTxns.some((t) => t.id === l.txnId));
    const curPending = allLines.filter((l) => l.direction === "credit" && l.availableAt && l.availableAt > now).reduce((s, l) => s + l.amountMinor, 0);
    const curAvail = allLines.filter((l) => l.direction === "credit" && (!l.availableAt || l.availableAt <= now)).reduce((s, l) => s + l.amountMinor, 0)
      - allLines.filter((l) => l.direction === "debit").reduce((s, l) => s + l.amountMinor, 0);
    const newPending = keep.filter((l) => l.direction === "credit" && l.availableAt && l.availableAt > now).reduce((s, l) => s + l.amountMinor, 0);
    const newAvail = keep.filter((l) => l.direction === "credit" && (!l.availableAt || l.availableAt <= now)).reduce((s, l) => s + l.amountMinor, 0)
      - keep.filter((l) => l.direction === "debit").reduce((s, l) => s + l.amountMinor, 0);
    const w = await db.wallet.findUnique({ where: { id: wid }, select: { sellerId: true, seller: { select: { store: { select: { slug: true, name: true } } } } } });
    console.log(`    ${w?.seller?.store?.slug} (${w?.seller?.store?.name}): pending ${money(curPending)}→${money(newPending)}, available ${money(curAvail)}→${money(newAvail)} ${newAvail < 0 || newPending < 0 ? "⚠ NEGATIVE AFTER PURGE" : ""}`);
  }

  console.log("\n=== H. nomofee.test local-part scan (find non-demo test-suite orders) ===");
  const nomoOrders = await db.order.findMany({
    where: { customerEmail: { endsWith: "@nomofee.test" } },
    select: { customerEmail: true, orderNumber: true, createdAt: true, store: { select: { slug: true } }, status: true },
    orderBy: { createdAt: "asc" },
  });
  const byEmail: Record<string, { n: number; first: string; last: string; stores: Set<string> }> = {};
  for (const o of nomoOrders) {
    byEmail[o.customerEmail] ??= { n: 0, first: o.createdAt.toISOString().slice(0, 10), last: o.createdAt.toISOString().slice(0, 10), stores: new Set() };
    byEmail[o.customerEmail].n++;
    byEmail[o.customerEmail].last = o.createdAt.toISOString().slice(0, 10);
    byEmail[o.customerEmail].stores.add(o.store.slug);
  }
  for (const [e, v] of Object.entries(byEmail).sort((a, b) => b[1].n - a[1].n)) console.log(`    ${e}: ${v.n} (${v.first}..${v.last}) [${[...v.stores].join(",")}]`);

  console.log("\n=== I. tradecasm footprint ===");
  const tc = await db.affiliateProfile.findFirst({ where: { slug: "tradecasm-network" }, select: { id: true, user: { select: { email: true, createdAt: true } }, links: { select: { id: true, slug: true } }, commissions: { select: { id: true } } } });
  if (tc) {
    console.log(`  profile id=${tc.id} user=${tc.user?.email} created=${tc.user?.createdAt?.toISOString()}`);
    console.log(`  links: ${tc.links.length}, commissions: ${tc.commissions.length}`);
  }

  console.log("\n=== J. affiliate link/collection/touch rows for e2e test profiles ===");
  const testProfileIds = (await db.affiliateProfile.findMany({
    where: { user: { email: { endsWith: "@verify.nomofee.io" } } },
    select: { id: true, slug: true, user: { select: { email: true } } },
  })).filter((p) => p.user.email !== "aff-alpha@verify.nomofee.io");
  for (const p of testProfileIds) {
    const links = await db.affiliateLink.count({ where: { affiliateId: p.id } });
    const collections = await db.affiliateCollection.count({ where: { affiliateId: p.id } });
    const touches = await db.affiliateReferralTouch.count({ where: { affiliateId: p.id } });
    const attrTouches = await db.affiliateAttributionTouch.count({ where: { affiliateId: p.id } });
    const audits = await db.affiliateSponsorAudit.count({ where: { OR: [{ sponsorId: p.id }, { childId: p.id }] } });
    console.log(`    ${p.slug} (${p.user.email}): links=${links} collections=${collections} touches=${touches} attrTouches=${attrTouches} sponsorAudits=${audits}`);
  }
  const seededAlpha = await db.affiliateProfile.findFirst({ where: { user: { email: "aff-alpha@verify.nomofee.io" } }, select: { id: true, slug: true } });
  if (seededAlpha) {
    console.log(`    SEEDED ${seededAlpha.slug}: links=${await db.affiliateLink.count({ where: { affiliateId: seededAlpha.id } })} commissions=${await db.affiliateCommission.count({ where: { affiliateId: seededAlpha.id } })} (keep — demo)`);
  }

  console.log("\n=== K. NM-PDPATEST detail ===");
  for (const num of ["NM-PDPATEST1", "NM-PDPATEST2"]) {
    const o = await db.order.findUnique({ where: { orderNumber: num }, select: { id: true, status: true, totalMinor: true, store: { select: { slug: true } }, items: { select: { title: true, lineSubtotalMinor: true, qty: true } }, createdAt: true } });
    if (o) console.log(`  ${num}: ${o.store.slug} ${o.status} ${money(o.totalMinor)} items=${o.items.map((i) => `${i.title}×${i.qty}(${money(i.lineSubtotalMinor)})`).join(", ")} ${o.createdAt.toISOString()}`);
  }

  console.log("\n=== L. Scope shoppers on REAL stores (who they are) ===");
  const realStoreScopeOrders = scopeOrders.filter((o) => !ltStoreIds.includes(o.storeId));
  const emailAgg: Record<string, number> = {};
  for (const o of realStoreScopeOrders) {
    const key = o.customerEmail || "(empty)";
    emailAgg[key] = (emailAgg[key] ?? 0) + 1;
  }
  const top = Object.entries(emailAgg).sort((a, b) => b[1] - a[1]).slice(0, 15);
  for (const [e, n] of top) console.log(`    ${e}: ${n}`);
  console.log(`    … ${(Object.keys(emailAgg).length)} distinct emails, ${realStoreScopeOrders.length} orders on real stores`);

  console.log("\nSurvey v3 complete (read-only).");
}

main()
  .catch((e) => { console.error("FATAL:", e); process.exitCode = 1; })
  .finally(() => db.$disconnect());
