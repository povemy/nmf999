/**
 * purge-loadtest-data-2026-12-04.ts — operator-directed scrape of ALL
 * load-test / e2e / probe artifacts from the marketplace DB to NONE, so the
 * platform can be backtested on the current (seeded + real demo) dataset.
 *
 * FOLLOW-UP to docs/finance/2026-12-04-finance-audit.md findings F-1 (orphaned
 * PLATFORM:AFFILIATE_LIABILITY credits) + F-4 (synthetic NM-PDPATEST orders).
 * The full survey behind this scope is in the companion report
 * (docs/finance/2026-12-04-loadtest-purge.md).
 *
 * WHAT IS PURGED (verified by read-only surveys 2026-12-04/05):
 *   1. [LT]/lt-* stores (42) + probe-store + c3-audit-smoke stores, their
 *      sellers, wallets, products, and every store-scoped child.
 *   2. Test shopper accounts: lt-* (1112), e2e @verify.nomofee.io (39, minus
 *      the SEEDED demo affiliate aff-alpha), @probe.local (13), plus inert
 *      test accounts (r7-*, qa.mobile, themecheck, testbuyer, lumina buyer
 *      alias, guest-merge-test, audit-newprobe). KEPT demo logins: aisyah@,
 *      qa.shopper@ (accounts kept; their LOAD-TEST ORDER TRAFFIC is purged —
 *      197+1 orders of the purchase scenario's perf product).
 *   3. Test orders: 1,184 rows — on test stores, by test shoppers/emails,
 *      the 18 k6 deployment-smoke / affiliate-e2e orders on REAL stores
 *      (NM-103656..103673, incl. the audit's 6 orphaned-liability orders),
 *      the 5 @probe.local orders, the qa.shopper purchase-storm, and the
 *      synthetic NM-PDPATEST1/2.
 *   4. Financial records minted ONLY by that traffic:
 *      - T1/refund/settlement ledger txns scoped to those orders/groups
 *        (this removes the ENTIRE PLATFORM:AFFILIATE_LIABILITY account —
 *        every credit was test-minted; the orphaned RM 86.40 + the extra
 *        RM 9.95 + all e2e-backed credits go to exactly ZERO);
 *      - 12 AffiliateCommissions + 17 entries (all on e2e orders);
 *      - 3 AffiliatePayouts + 6 T-A3/T-A4 txns (E2E-BANK-001);
 *      - Seller payouts PO-100002..100035 + batches (Oct-31 FIN-4 probes,
 *        Nov-07 verification batch that paid 28 LT wallets RM 36,644.59,
 *        Dec-01 batch) — every payout EXCEPT the SEEDED PO-100001. These
 *        payouts distributed load-test money; keeping them would drive every
 *        real-store wallet negative (verified by simulation).
 *   5. Stock + salesCount restoration for SURVIVING variants/products:
 *      replay-undo of InventoryLog deltas tied to purged orders/refs and of
 *      test drains (cas-race-test / restore-after-test / refund_restock of
 *      purged refunds), then delete those log rows. Idempotent: the undo is
 *      computed from rows that are deleted in the same step.
 *   6. Peripheral test residue: sessions, OTP challenges, carts, webhook
 *      logs, PSP refund records, payment reconciliations, notifications,
 *      notification/email delivery + suppression rows, coupon redemptions,
 *      activity logs, chat threads, support tickets of test stores/sellers,
 *      "[LT] *" categories + smoke products in real stores, e2e affiliate
 *      profiles/links/collections/touches/audits.
 *
 * WHAT IS KEPT (the current dataset): seeded demo data (stores, products,
 * orders NM-1000xx, PO-100001 + its T3/T4, banners, campaigns, vouchers),
 * real demo traffic (aisyah, gmail, example.com guests), the 2026-12-04
 * finance-audit verification orders, admin audit log (full history — the
 * purge itself is appended to it), the seeded affiliate aff-alpha and the
 * real affiliate tradecasm-network.
 *
 * INTEGRITY CONTRACT: after the purge every ledger txn still balances
 * (DR=CR), every surviving wallet cache equals recomputed ledger truth, the
 * AFFILIATE_LIABILITY account is exactly ZERO (0 lines, 0 entries, 0
 * balance), and no order/store/shopper/seller matching a test pattern
 * remains. The script VERIFIES all of this after mutation and refuses to
 * report success otherwise.
 *
 * Idempotent: safe to re-run (second run is a no-op).
 * Usage: bun scripts/purge-loadtest-data-2026-12-04.ts [--dry-run]
 */
import { db } from "../src/lib/db";
import { refreshWalletCache } from "../src/lib/ledger";
import type { Prisma } from "@prisma/client";

const DRY_RUN = process.argv.includes("--dry-run");
const money = (m: number) => `RM ${(m / 100).toFixed(2)}`;
const REPORT = "docs/finance/2026-12-04-loadtest-purge.md";
const NOTE = `2026-12-04 load-test data purge (operator-directed): scrape all load-test/e2e/probe artifacts to none for clean backtesting. Scope + evidence: ${REPORT}`;

const SEED_PAYOUT_REF = "PO-100001"; // seeded demo payout — the only payout kept
const KEEP_SHOPPER_EMAILS = new Set([
  "aff-alpha@verify.nomofee.io", // seeded demo affiliate (ensure-demo-accounts.ts)
]);
const KEEP_ACCOUNT_EMAILS = new Set([
  "aisyah@nomofee.test", // seeded demo buyer (wallet/vouchers decorated)
  "qa.shopper@nomofee.test", // demo login kept — its load-test ORDER traffic is purged
]);
const EXTRA_TEST_ACCOUNTS = [
  "qa.browser.final@nomofee.test", // browser final-check order (Pulse, RM199, 2026-10-25)
  "r7-tos-probe@nomofee.test",
  "r7-e2e@nomofee.test",
  "qa.mobile@nomofee.io",
  "themecheck@nomofee.io",
  "testbuyer@nomofee.io",
  "lumina@nomofee.io", // "buyer alias" account (2026-11-06, zero footprint)
  "guest-merge-test-1793@example.com",
  "audit-newprobe@example.com",
];
// Order emails purged even though the ACCOUNT is kept (load-test purchase traffic):
const PURGE_ORDER_ONLY_EMAILS = ["qa.shopper@nomofee.test", "qa.browser.final@nomofee.test"];
const TEST_STORE_SLUGS = ["probe-store", "c3-audit-smoke", "c3-audit-smokes-store"];

const chunks = <T>(arr: T[], n = 500): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
};

let changed = false;

async function delMany(label: string, fn: (ids: string[]) => Promise<Prisma.BatchPayload>, ids: string[]): Promise<number> {
  let total = 0;
  for (const c of chunks(ids)) total += (await fn(c)).count;
  if (total > 0) {
    console.log(`  ✗ ${label}: ${total}`);
    changed = true;
  }
  return total;
}

async function audit(action: string, entityType: string, entityId: string, before: unknown, after: unknown) {
  const admin = await db.adminUser.findUnique({ where: { email: "admin@nomofee.io" } });
  if (!admin) throw new Error("superadmin account not found");
  await db.adminAuditLog.create({
    data: {
      adminId: admin.id,
      adminEmail: admin.email,
      action,
      entityType,
      entityId,
      beforeJson: before != null ? JSON.stringify(before) : null,
      afterJson: after != null ? JSON.stringify(after) : null,
    },
  });
  await db.activityLog.create({
    data: {
      actorType: "admin",
      actorId: admin.id,
      actorLabel: admin.email,
      action,
      entityType,
      entityId,
      metaJson: JSON.stringify({ note: NOTE, after }),
    },
  });
}

async function main(): Promise<number> {
  console.log(DRY_RUN ? "=== DRY RUN — no changes will be written ===\n" : "=== LOAD-TEST DATA PURGE (live) ===\n");

  // ============================================================ 0. SCOPE
  console.log("[0] Computing purge scope…");
  const testStores = await db.store.findMany({
    where: { OR: [{ name: { startsWith: "[LT]" } }, { slug: { startsWith: "lt-" } }, { slug: { in: TEST_STORE_SLUGS } }] },
    select: { id: true, slug: true, sellerId: true, name: true },
  });
  const testStoreIds = testStores.map((s) => s.id);
  const testSellerIds = [...new Set(testStores.map((s) => s.sellerId).filter(Boolean))] as string[];
  // test-pattern sellers without a store link (c3-audit-smoke@test.local etc.)
  const extraSellers = await db.seller.findMany({
    where: { OR: [{ email: { startsWith: "lt-" } }, { email: { endsWith: "@lt.test" } }, { email: { endsWith: "@lt.nomofee.test" } }, { email: { endsWith: "@probe.local" } }, { email: { endsWith: "@test.local" } }] },
    select: { id: true, email: true },
  });
  const allTestSellerIds = [...new Set([...testSellerIds, ...extraSellers.map((s) => s.id)])];

  const testShoppers = await db.shopperUser.findMany({
    where: {
      OR: [
        { email: { startsWith: "lt-" } },
        { email: { endsWith: "@lt.test" } },
        { email: { endsWith: "@lt.nomofee.test" } },
        { email: { endsWith: "@probe.local" } },
        { email: { endsWith: "@verify.nomofee.io" } },
        { email: { in: EXTRA_TEST_ACCOUNTS } },
      ],
    },
    select: { id: true, email: true },
  });
  const shoppersToDelete = testShoppers.filter((s) => !KEEP_SHOPPER_EMAILS.has(s.email));
  const testShopperIds = shoppersToDelete.map((s) => s.id);
  const testShopperEmails = shoppersToDelete.map((s) => s.email);
  // safety: never delete the seeded demo buyer accounts
  if (shoppersToDelete.some((s) => KEEP_ACCOUNT_EMAILS.has(s.email))) throw new Error("scope guard: demo buyer account caught in delete list");

  const testOrders = await db.order.findMany({
    where: {
      OR: [
        { storeId: { in: testStoreIds } },
        { shopperId: { in: testShopperIds } },
        { customerEmail: { in: [...testShopperEmails, ...PURGE_ORDER_ONLY_EMAILS] } },
        { customerEmail: { startsWith: "lt-" } },
        { customerEmail: { endsWith: "@lt.test" } },
        { customerEmail: { endsWith: "@lt.nomofee.test" } },
        { customerEmail: { endsWith: "@probe.local" } },
        { customerEmail: { endsWith: "@verify.nomofee.io" } },
        { orderNumber: { startsWith: "NM-PDPATEST" } },
      ],
    },
    select: { id: true, orderNumber: true, storeId: true, status: true, totalMinor: true, paymentGroupId: true, customerEmail: true },
  });
  const testOrderIds = testOrders.map((o) => o.id);
  const testGroupIds = [...new Set(testOrders.map((o) => o.paymentGroupId).filter(Boolean))] as string[];
  const testGroups = await db.paymentGroup.findMany({ where: { id: { in: testGroupIds } }, select: { id: true, ref: true } });
  const testGroupRefs = testGroups.map((g) => g.ref);

  const testProducts = await db.product.findMany({
    where: { OR: [{ storeId: { in: testStoreIds } }, { title: { startsWith: "[LT]" } }] },
    select: { id: true, slug: true },
  });
  const testProductIds = testProducts.map((p) => p.id);

  // payouts: everything except the seeded PO-100001
  const seedPayout = await db.payout.findUnique({ where: { referenceNo: SEED_PAYOUT_REF }, select: { id: true, batchId: true, walletId: true } });
  if (!seedPayout) throw new Error("seeded payout PO-100001 missing — refusing to run (payout guard)");
  const payoutsToDelete = await db.payout.findMany({ where: { id: { not: seedPayout.id } }, select: { id: true, referenceNo: true, batchId: true, amountMinor: true, status: true } });
  const payoutIdsToDelete = payoutsToDelete.map((p) => p.id);
  const batchIdsToDelete = [...new Set(payoutsToDelete.map((p) => p.batchId).filter((b): b is string => b != null && b !== seedPayout.batchId))];

  // affiliate scope: profiles of test shoppers (minus kept demo affiliate)
  const e2eProfiles = await db.affiliateProfile.findMany({
    where: { userId: { in: testShopperIds } },
    select: { id: true, slug: true, userId: true },
  });
  const e2eProfileIds = e2eProfiles.map((p) => p.id);
  const affiliateCommissions = await db.affiliateCommission.findMany({
    where: { OR: [{ orderId: { in: testOrderIds } }, { affiliateId: { in: e2eProfileIds } }] },
    select: { id: true, orderNumber: true, affiliateId: true },
  });
  const affiliatePayouts = await db.affiliatePayout.findMany({ where: { affiliateId: { in: e2eProfileIds } }, select: { id: true, reference: true } });
  // ALL affiliate_payout txns (verified: every one belongs to e2e payouts or their orphaned refs)
  const affiliatePayoutTxns = await db.ledgerTransaction.findMany({ where: { refType: "affiliate_payout" }, select: { id: true, refId: true, txnType: true } });

  const orderTxns = await db.ledgerTransaction.findMany({
    where: {
      OR: [
        { refType: "order", refId: { in: testOrderIds } },
        { refType: "payment_group", refId: { in: testGroupIds } },
        { refType: "settlement", refId: { in: testGroupRefs } },
        { refType: "payout", refId: { in: payoutIdsToDelete } },
        { refType: "affiliate_payout" },
      ],
    },
    select: { id: true, txnType: true, refType: true, refId: true },
  });
  const txnIdsToDelete = [...new Set([...orderTxns.map((t) => t.id), ...affiliatePayoutTxns.map((t) => t.id)])];

  const gmv = testOrders.filter((o) => !["payment_pending", "cancelled", "payment_expired", "failed"].includes(o.status)).reduce((s, o) => s + o.totalMinor, 0);
  // snapshots captured BEFORE deletion (cascades wipe orderItems/refunds with the orders):
  const testOrderItems = await db.orderItem.findMany({
    where: { orderId: { in: testOrderIds } },
    select: { productId: true, variantId: true, qty: true },
  });
  const testRefundIds = (await db.refund.findMany({ where: { orderId: { in: testOrderIds } }, select: { id: true } })).map((r) => r.id);
  console.log(`    test stores: ${testStores.length} (sellers ${allTestSellerIds.length})`);
  console.log(`    test shoppers: ${shoppersToDelete.length} (kept: ${testShoppers.length - shoppersToDelete.length})`);
  console.log(`    test orders: ${testOrders.length} (money-moving GMV ${money(gmv)}) + ${testGroupIds.length} payment groups`);
  console.log(`    test products: ${testProducts.length}`);
  console.log(`    ledger txns to delete: ${txnIdsToDelete.length} (${[...new Set(orderTxns.map((t) => t.txnType))].join(", ")})`);
  console.log(`    seller payouts to delete: ${payoutsToDelete.length} (kept: ${SEED_PAYOUT_REF} seed) + ${batchIdsToDelete.length} batches`);
  console.log(`    affiliate: ${e2eProfiles.length} e2e profiles, ${affiliateCommissions.length} commissions, ${affiliatePayouts.length} payouts + ${affiliatePayoutTxns.length} txns`);

  const remainingOrdersBefore = await db.order.count();
  console.log(`    orders total now: ${remainingOrdersBefore} → after purge: ${remainingOrdersBefore - testOrders.length}`);

  if (DRY_RUN) {
    // Simulate the post-purge wallet truth for surviving wallets (the critical check)
    console.log("\n[dry-run] post-purge wallet simulation (surviving wallets, walletTruth semantics — payable account lines only):");
    const deletedTxnSet = new Set(txnIdsToDelete);
    const survivingWallets = await db.wallet.findMany({
      where: { sellerId: { notIn: allTestSellerIds } },
      select: { id: true, sellerId: true, seller: { select: { store: { select: { slug: true } } } } },
    });
    for (const w of survivingWallets) {
      // walletTruth semantics: ONLY the seller-payable account lines count for
      // pending/available (commission revenue lines carry walletId but are not spendable)
      const payableCode = `SELLER:${w.id}:PAYABLE`;
      const lines = await db.ledgerLine.findMany({ where: { accountCode: payableCode }, select: { direction: true, amountMinor: true, availableAt: true, txnId: true } });
      const keep = lines.filter((l) => !deletedTxnSet.has(l.txnId));
      const now = new Date();
      let totalCredits = 0, matured = 0, debits = 0;
      for (const l of keep) {
        if (l.direction === "credit") { totalCredits += l.amountMinor; if (!l.availableAt || l.availableAt <= now) matured += l.amountMinor; }
        else debits += l.amountMinor;
      }
      const pending = totalCredits - matured;
      const avail = matured - debits;
      const cur = await db.wallet.findUnique({ where: { id: w.id }, select: { pendingMinor: true, availableMinor: true } });
      console.log(`    ${w.seller.store?.slug}: pending ${money(cur?.pendingMinor ?? 0)}→${money(pending)}, available ${money(cur?.availableMinor ?? 0)}→${money(avail)}${avail < 0 || pending < 0 ? "  ⚠ NEGATIVE — ABORT WOULD BE NEEDED" : ""}`);
    }
    console.log("\n[dry-run] no changes written.");
    return 0;
  }

  // ============================================== 1. AFFILIATE FINANCIAL (before orders — Restrict FK)
  console.log("\n[1] Affiliate financial records…");
  {
    const commissionIds = affiliateCommissions.map((c) => c.id);
    await delMany("affiliateCommissionEntry", (ids) => db.affiliateCommissionEntry.deleteMany({ where: { commissionId: { in: ids } } }), commissionIds);
    await delMany("affiliateCommission", (ids) => db.affiliateCommission.deleteMany({ where: { id: { in: ids } } }), commissionIds);
    await delMany("affiliatePayout", (ids) => db.affiliatePayout.deleteMany({ where: { id: { in: ids } } }), affiliatePayouts.map((x) => x.id));
  }

  // ============================================== 2. SELLER PAYOUTS + BATCHES (all but the seed)
  console.log("\n[2] Test-run seller payouts (Oct-31 probes, Nov-07 batch, Dec-01 batch)…");
  {
    await delMany("payout", (ids) => db.payout.deleteMany({ where: { id: { in: ids } } }), payoutIdsToDelete);
    await delMany("payoutBatch", (ids) => db.payoutBatch.deleteMany({ where: { id: { in: ids } } }), batchIdsToDelete);
  }

  // ============================================== 3. LEDGER TRANSACTIONS + LINES
  console.log("\n[3] Ledger transactions scoped to purge…");
  {
    await delMany("ledgerLine (scoped txns + order refs)", (ids) => db.ledgerLine.deleteMany({ where: { OR: [{ txnId: { in: ids } }, { refType: "order", refId: { in: testOrderIds } }] } }), txnIdsToDelete);
    await delMany("ledgerTransaction", (ids) => db.ledgerTransaction.deleteMany({ where: { id: { in: ids } } }), txnIdsToDelete);
  }

  // ============================================== 4. ORDER-ADJACENT PLAIN TABLES
  console.log("\n[4] Order-adjacent records…");
  {
    await delMany("paymentWebhookLog (orders)", (ids) => db.paymentWebhookLog.deleteMany({ where: { orderId: { in: ids } } }), testOrderIds);
    await delMany("paymentWebhookLog (group refs)", (refs) => db.paymentWebhookLog.deleteMany({ where: { providerRef: { in: refs } } }), testGroupRefs);
    await delMany("emailOtpChallenge (guest-order)", (ids) => db.emailOtpChallenge.deleteMany({ where: { purpose: "guest-order", subjectId: { in: ids } } }), testOrderIds);
    await delMany("couponRedemption", (ids) => db.couponRedemption.deleteMany({ where: { orderId: { in: ids } } }), testOrderIds);
    await delMany("pspRefundRecord", (refs) => db.pspRefundRecord.deleteMany({ where: { providerRef: { in: refs } } }), testGroupRefs);
    await delMany("paymentReconciliation", (refs) => db.paymentReconciliation.deleteMany({ where: { providerRef: { in: refs } } }), testGroupRefs);
    await delMany("membershipReward (test reviews)", (ids) => db.membershipReward.deleteMany({ where: { reviewId: { in: ids } } }),
      (await db.review.findMany({ where: { OR: [{ orderId: { in: testOrderIds } }, { shopperId: { in: testShopperIds } }] }, select: { id: true } })).map((r) => r.id));
    await delMany("review (test orders/shoppers)", (ids) => db.review.deleteMany({ where: { id: { in: ids } } }),
      (await db.review.findMany({ where: { OR: [{ orderId: { in: testOrderIds } }, { shopperId: { in: testShopperIds } }] }, select: { id: true } })).map((r) => r.id));
    await delMany("activityLog (purged orders)", (ids) => db.activityLog.deleteMany({ where: { entityType: "order", entityId: { in: ids } } }), testOrderIds);
  }

  // ============================================== 5. ORDERS (+ cascades: items, history, shipments, intents, refunds, disputes)
  console.log("\n[5] Orders…");
  await delMany("order", (ids) => db.order.deleteMany({ where: { id: { in: ids } } }), testOrderIds);

  // ============================================== 6. PAYMENT GROUPS (after orders)
  console.log("\n[6] Payment groups…");
  {
    // only groups that now have no surviving orders
    const survivingGroupRefs = (await db.order.findMany({ where: { paymentGroupId: { not: null } }, select: { paymentGroupId: true } })).map((o) => o.paymentGroupId);
    const orphanGroups = testGroupIds.filter((g) => !survivingGroupRefs.includes(g));
    await delMany("paymentGroup", (ids) => db.paymentGroup.deleteMany({ where: { id: { in: ids } } }), orphanGroups);
  }

  // ============================================== 7. INVENTORY + SALES RESTORATION (surviving variants/products)
  console.log("\n[7] Stock + salesCount restoration (surviving products)…");
  {
    const deletedOrderNumbers = new Set(testOrders.map((o) => o.orderNumber));
    const deletedGroupRefSet = new Set(testGroupRefs);
    const deletedRefundIdSet = new Set(testRefundIds);
    const logs = await db.inventoryLog.findMany({
      where: { variant: { product: { storeId: { notIn: testStoreIds } } } }, // surviving stores only
      select: { id: true, variantId: true, delta: true, reason: true, refId: true },
    });
    const toUndo = logs.filter((l) => {
      if (l.reason.startsWith("order:") && deletedOrderNumbers.has(l.reason.slice(6))) return true;
      if (l.reason.startsWith("expired unpaid:") && deletedOrderNumbers.has(l.reason.slice(15))) return true;
      if (l.reason.startsWith("payment failed:") && deletedOrderNumbers.has(l.reason.slice(15))) return true;
      if ((l.reason === "expiry" || l.reason === "late_payment_reserve") && l.refId && deletedGroupRefSet.has(l.refId)) return true;
      if (l.reason === "refund_restock" && l.refId && deletedRefundIdSet.has(l.refId)) return true;
      if (l.reason === "cas-race-test" || l.reason === "restore-after-test") return true;
      return false;
    });
    if (toUndo.length > 0) {
      const byVariant = new Map<string, number>();
      for (const l of toUndo) byVariant.set(l.variantId, (byVariant.get(l.variantId) ?? 0) - l.delta); // undo = subtract delta
      for (const [variantId, restore] of byVariant) {
        await db.$transaction(async (tx) => {
          await tx.productVariant.update({ where: { id: variantId }, data: { stock: { increment: restore } } });
          await tx.inventoryLog.deleteMany({ where: { variantId, id: { in: toUndo.filter((l) => l.variantId === variantId).map((l) => l.id) } } });
        });
      }
      console.log(`  ✗ inventory: ${toUndo.length} test log rows undone across ${byVariant.size} surviving variants (net restore ${[...byVariant.values()].reduce((s, v) => s + v, 0)} units)`);
      changed = true;
    }
    // salesCount moved AT CHECKOUT (create/route.ts) for every deleted order —
    // decrement per surviving product from the PRE-DELETE item snapshot
    const byProduct = new Map<string, number>();
    for (const it of testOrderItems) {
      if (!it.productId) continue;
      byProduct.set(it.productId, (byProduct.get(it.productId) ?? 0) + it.qty);
    }
    const survivingProductIds = new Set(
      (await db.product.findMany({ where: { storeId: { notIn: testStoreIds }, title: { not: { startsWith: "[LT]" } } }, select: { id: true } })).map((p) => p.id)
    );
    // IDEMPOTENCY GUARD: run 1 of this script already applied the decrement
    // (2026-12-04); a Setting marker prevents a second application.
    const SALES_MARKER = "purge.lt.2026-12-04.salesCount";
    const alreadyApplied = await db.setting.findUnique({ where: { key: SALES_MARKER } });
    if (alreadyApplied) {
      console.log("  • salesCount restore already applied (marker present) — skip");
    } else {
      let salesFixed = 0;
      for (const [pid, qty] of byProduct) {
        if (!survivingProductIds.has(pid)) continue;
        const p = await db.product.update({ where: { id: pid }, data: { salesCount: { decrement: qty } } });
        if (p.salesCount < 0) await db.product.update({ where: { id: pid }, data: { salesCount: 0 } });
        salesFixed++;
      }
      if (salesFixed > 0) {
        console.log(`  ✗ salesCount restored on ${salesFixed} surviving products`);
        changed = true;
      }
      await db.setting.upsert({
        where: { key: SALES_MARKER },
        create: { key: SALES_MARKER, valueJson: '"done"', description: "load-test purge: salesCount restore applied (see docs/finance/2026-12-04-loadtest-purge.md)" },
        update: { valueJson: '"done"' },
      });
    }
  }

  // ============================================== 8. SHOPPER PERIPHERAL (before shopper rows)
  console.log("\n[8] Shopper peripheral records…");
  {
    await delMany("session (test shoppers+sellers)", (ids) => db.session.deleteMany({ where: { userId: { in: ids } } }), [...testShopperIds, ...allTestSellerIds]);
    await delMany("emailOtpChallenge (test subjects)", (ids) => db.emailOtpChallenge.deleteMany({ where: { subjectId: { in: ids } } }), [...testShopperIds, ...allTestSellerIds]);
    const testCarts = await db.cart.findMany({ where: { shopperId: { in: testShopperIds } }, select: { id: true } });
    await delMany("cartItem (test carts)", (ids) => db.cartItem.deleteMany({ where: { cartId: { in: ids } } }), testCarts.map((c) => c.id));
    await delMany("cart (test shoppers)", (ids) => db.cart.deleteMany({ where: { shopperId: { in: ids } } }), testShopperIds);
    await delMany("notificationLog (test emails)", (emails) => db.notificationLog.deleteMany({ where: { recipient: { in: emails } } }), testShopperEmails);
    await delMany("emailSuppression (test emails)", (emails) => db.emailSuppression.deleteMany({ where: { email: { in: emails } } }), testShopperEmails);
    await delMany("emailDeliveryEvent (test emails)", (emails) => db.emailDeliveryEvent.deleteMany({ where: { email: { in: emails } } }), testShopperEmails);
    // chat threads of test stores or test shoppers (messages cascade)
    const threads = await db.chatThread.findMany({
      where: { OR: [{ storeId: { in: testStoreIds } }, { shopperId: { in: testShopperIds } }] },
      select: { id: true },
    });
    await delMany("chatThread (+messages)", (ids) => db.chatThread.deleteMany({ where: { id: { in: ids } } }), threads.map((t) => t.id));
    // support tickets of test stores/sellers
    const testSellerEmails = (await db.seller.findMany({ where: { id: { in: allTestSellerIds } }, select: { email: true } })).map((s) => s.email);
    const tickets = await db.supportTicket.findMany({ where: { OR: [{ storeId: { in: testStoreIds } }, { sellerEmail: { in: testSellerEmails } }] }, select: { id: true } });
    await delMany("supportTicket (+messages)", (ids) => db.supportTicket.deleteMany({ where: { id: { in: ids } } }), tickets.map((t) => t.id));
  }

  // ============================================== 9. E2E AFFILIATE PROFILES (before shoppers — Restrict FK)
  console.log("\n[9] E2E affiliate profiles…");
  {
    for (const pid of e2eProfileIds) {
      await db.affiliateAttributionTouch.deleteMany({ where: { affiliateId: pid } });
      await db.affiliateReferralTouch.deleteMany({ where: { affiliateId: pid } });
      await db.affiliateSponsorAudit.deleteMany({ where: { OR: [{ affiliateId: pid }, { toSponsorId: pid }, { fromSponsorId: pid }] } });
      await db.affiliateLink.deleteMany({ where: { affiliateId: pid } });
      const colls = await db.affiliateCollection.findMany({ where: { affiliateId: pid }, select: { id: true } });
      for (const c of colls) await db.affiliateCollectionItem.deleteMany({ where: { collectionId: c.id } });
      await db.affiliateCollection.deleteMany({ where: { affiliateId: pid } });
    }
    await delMany("affiliateProfile (e2e)", (ids) => db.affiliateProfile.deleteMany({ where: { id: { in: ids } } }), e2eProfileIds);
  }

  // ============================================== 10. TEST SHOPPERS (after orders/groups/profiles)
  console.log("\n[10] Test shopper accounts…");
  await delMany("shopperUser (test)", (ids) => db.shopperUser.deleteMany({ where: { id: { in: ids } } }), testShopperIds);

  // ============================================== 11. STORES + SELLERS
  console.log("\n[11] Test stores + sellers…");
  {
    // Restrict children first
    await delMany("affiliateCollectionItem (test products)", (ids) => db.affiliateCollectionItem.deleteMany({ where: { productId: { in: ids } } }), testProductIds);
    await delMany("importJobItem (test products)", (ids) => db.importJobItem.deleteMany({ where: { productId: { in: ids } } }), testProductIds);
    const importJobs = await db.importJob.findMany({ where: { storeId: { in: testStoreIds } }, select: { id: true } });
    await delMany("importJob", (ids) => db.importJob.deleteMany({ where: { id: { in: ids } } }), importJobs.map((j) => j.id));
    const endpoints = await db.webhookEndpoint.findMany({ where: { storeId: { in: testStoreIds } }, select: { id: true } });
    await delMany("webhookEndpoint (+deliveries/attempts)", (ids) => db.webhookEndpoint.deleteMany({ where: { id: { in: ids } } }), endpoints.map((e) => e.id));
    for (const model of ["apiKey", "cmsPage", "storeDomain", "storeIntegration", "marketplaceConnection", "storeClaim", "coupon"] as const) {
      await delMany(model, (ids) => (db[model] as unknown as { deleteMany: (a: { where: { storeId: { in: string[] } } }) => Promise<Prisma.BatchPayload> }).deleteMany({ where: { storeId: { in: ids } } }), testStoreIds);
    }
    const collections = await db.collection.findMany({ where: { storeId: { in: testStoreIds } }, select: { id: true } });
    for (const c of collections) await db.collectionProduct.deleteMany({ where: { collectionId: c.id } });
    await delMany("collection (test stores)", (ids) => db.collection.deleteMany({ where: { id: { in: ids } } }), collections.map((c) => c.id));
    // vouchers scoped to test stores (UserVoucher cascades via voucher)
    const storeVouchers = await db.voucher.findMany({ where: { storeId: { in: testStoreIds } }, select: { id: true } });
    await delMany("voucher (test stores)", (ids) => db.voucher.deleteMany({ where: { id: { in: ids } } }), storeVouchers.map((v) => v.id));
    // products (cascades: images, variants, inventory logs, reviews, featured slots, cart items)
    await delMany("product (test stores + [LT] smoke titles)", (ids) => db.product.deleteMany({ where: { id: { in: ids } } }), testProductIds);
    await delMany('category ("[LT] *")', (_ids) => db.category.deleteMany({ where: { name: { startsWith: "[LT]" } } }), ["[LT]"]);
    // wallets + ledger accounts of test sellers
    const testWallets = await db.wallet.findMany({ where: { sellerId: { in: allTestSellerIds } }, select: { id: true } });
    const testWalletIds = testWallets.map((w) => w.id);
    await delMany("ledgerAccount (test wallets)", (ids) => db.ledgerAccount.deleteMany({ where: { walletId: { in: ids } } }), testWalletIds);
    await delMany("wallet (test sellers)", (ids) => db.wallet.deleteMany({ where: { id: { in: ids } } }), testWalletIds);
    await delMany("bankAccount (test sellers)", (ids) => db.bankAccount.deleteMany({ where: { sellerId: { in: ids } } }), allTestSellerIds);
    await delMany("kycDocument (test sellers)", (ids) => db.kycDocument.deleteMany({ where: { sellerId: { in: ids } } }), allTestSellerIds);
    await delMany("sellerNote (test sellers)", (ids) => db.sellerNote.deleteMany({ where: { sellerId: { in: ids } } }), allTestSellerIds);
    await delMany("store (test)", (ids) => db.store.deleteMany({ where: { id: { in: ids } } }), testStoreIds);
    await delMany("seller (test)", (ids) => db.seller.deleteMany({ where: { id: { in: ids } } }), allTestSellerIds);
  }

  // ============================================== 12. WALLET CACHE REFRESH (surviving wallets)
  console.log("\n[12] Refreshing surviving wallet caches from ledger truth…");
  {
    const surviving = await db.wallet.findMany({ select: { id: true, sellerId: true, seller: { select: { store: { select: { slug: true } } } } } });
    for (const w of surviving) {
      const truth = await refreshWalletCache(w.id);
      console.log(`  ✓ ${w.seller.store?.slug}: pending ${money(truth.pendingMinor)}, available ${money(truth.availableMinor)}, lifetime ${money(truth.lifetimeEarnedMinor)}, commission ${money(truth.lifetimeCommissionMinor)}`);
    }
  }

  // ============================================== 13. VERIFICATION
  console.log("\n[13] Verification…");
  let failures = 0;
  {
    // 13a. every remaining txn balanced
    const txns = await db.ledgerTransaction.findMany({ select: { id: true, txnType: true, lines: { select: { direction: true, amountMinor: true } } } });
    let unbalanced = 0;
    for (const t of txns) {
      const dr = t.lines.filter((l) => l.direction === "debit").reduce((s, l) => s + l.amountMinor, 0);
      const cr = t.lines.filter((l) => l.direction === "credit").reduce((s, l) => s + l.amountMinor, 0);
      if (dr !== cr || dr === 0) { unbalanced++; console.log(`  ⚠ UNBALANCED txn ${t.id} (${t.txnType}) DR=${dr} CR=${cr}`); }
    }
    console.log(`  ${unbalanced === 0 ? "✓" : "✗"} ledger: ${txns.length} txns, ${unbalanced} unbalanced`);
    failures += unbalanced;

    // 13b. wallet caches == truth
    const wallets = await db.wallet.findMany({ select: { id: true, pendingMinor: true, availableMinor: true, seller: { select: { store: { select: { slug: true } } } } } });
    let drift = 0;
    for (const w of wallets) {
      const truth = await refreshWalletCache(w.id);
      if (truth.pendingMinor !== w.pendingMinor || truth.availableMinor !== w.availableMinor) { drift++; console.log(`  ⚠ WALLET DRIFT ${w.seller.store?.slug}`); }
      if (truth.availableMinor < 0 || truth.pendingMinor < 0) { drift++; console.log(`  ⚠ NEGATIVE WALLET ${w.seller.store?.slug}: ${money(truth.availableMinor)}/${money(truth.pendingMinor)}`); }
    }
    console.log(`  ${drift === 0 ? "✓" : "✗"} wallets: ${wallets.length} surviving, ${drift} drifted/negative`);
    failures += drift;

    // 13c. AFFILIATE_LIABILITY exactly zero
    const affLines = await db.ledgerLine.count({ where: { accountCode: "PLATFORM:AFFILIATE_LIABILITY" } });
    const affEntries = await db.affiliateCommissionEntry.count();
    const affComms = await db.affiliateCommission.count();
    const affBalLines = await db.ledgerLine.findMany({ where: { accountCode: "PLATFORM:AFFILIATE_LIABILITY" }, select: { direction: true, amountMinor: true } });
    const affBal = affBalLines.reduce((s, l) => s + (l.direction === "credit" ? l.amountMinor : -l.amountMinor), 0);
    const okAff = affLines === 0 && affEntries === 0 && affComms === 0 && affBal === 0;
    console.log(`  ${okAff ? "✓" : "✗"} affiliate liability: ${affLines} lines, ${affComms} commissions, ${affEntries} entries, balance ${money(affBal)} (orphaned liability = NONE)`);
    if (!okAff) failures++;

    // 13d. no test-pattern data remains
    const leftoverOrders = await db.order.count({
      where: {
        OR: [
          { customerEmail: { startsWith: "lt-" } },
          { customerEmail: { endsWith: "@lt.test" } },
          { customerEmail: { endsWith: "@lt.nomofee.test" } },
          { customerEmail: { endsWith: "@probe.local" } },
          { customerEmail: { endsWith: "@verify.nomofee.io" } },
          { customerEmail: { in: PURGE_ORDER_ONLY_EMAILS } },
          { orderNumber: { startsWith: "NM-PDPATEST" } },
        ],
      },
    });
    const leftoverStores = await db.store.count({ where: { OR: [{ name: { startsWith: "[LT]" } }, { slug: { startsWith: "lt-" } }, { slug: { in: TEST_STORE_SLUGS } }] } });
    const leftoverShoppers = await db.shopperUser.count({ where: { OR: [{ email: { startsWith: "lt-" } }, { email: { endsWith: "@lt.test" } }, { email: { endsWith: "@lt.nomofee.test" } }, { email: { endsWith: "@probe.local" } }, { email: { in: EXTRA_TEST_ACCOUNTS } }] } });
    const leftoverSellers = await db.seller.count({ where: { OR: [{ email: { startsWith: "lt-" } }, { email: { endsWith: "@lt.test" } }, { email: { endsWith: "@lt.nomofee.test" } }, { email: { endsWith: "@probe.local" } }, { email: { endsWith: "@test.local" } }] } });
    const okLeftover = leftoverOrders === 0 && leftoverStores === 0 && leftoverShoppers === 0 && leftoverSellers === 0;
    console.log(`  ${okLeftover ? "✓" : "✗"} leftovers: orders=${leftoverOrders} stores=${leftoverStores} shoppers=${leftoverShoppers} sellers=${leftoverSellers}`);
    if (!okLeftover) failures++;

    // 13e. split invariant on remaining paid orders
    const paidOrders = await db.order.findMany({
      where: { status: { in: ["paid", "processing", "shipped", "delivered", "received", "completed", "partially_refunded"] } },
      select: { orderNumber: true, totalMinor: true, items: { select: { sellerNetMinor: true, commissionMinor: true, affiliatePoolMinor: true, refundedMinor: true } }, refunds: { select: { amountMinor: true, commissionReversalMinor: true, affiliateReversalMinor: true } } },
    });
    let splitBad = 0;
    for (const o of paidOrders) {
      const net = o.items.reduce((s, i) => s + i.sellerNetMinor, 0);
      const comm = o.items.reduce((s, i) => s + i.commissionMinor, 0);
      const pool = o.items.reduce((s, i) => s + i.affiliatePoolMinor, 0);
      if (net + comm + pool !== o.totalMinor) { splitBad++; console.log(`  ⚠ SPLIT INVARIANT ${o.orderNumber}: ${net}+${comm}+${pool} != ${o.totalMinor}`); }
    }
    console.log(`  ${splitBad === 0 ? "✓" : "✗"} split invariant: ${paidOrders.length - splitBad}/${paidOrders.length} paid orders exact`);
    failures += splitBad;

    // 13f. summary of the surviving dataset
    const stores = await db.store.findMany({ select: { slug: true, _count: { select: { orders: true, products: true } } } });
    console.log("  surviving dataset:");
    for (const s of stores.sort((a, b) => b._count.orders - a._count.orders)) console.log(`    ${s.slug}: ${s._count.orders} orders, ${s._count.products} products`);
    const remaining = await db.order.findMany({ select: { orderNumber: true, customerEmail: true, status: true, createdAt: true }, orderBy: { orderNumber: "asc" } });
    console.log(`  remaining orders (${remaining.length}): ${remaining.map((o) => `${o.orderNumber}(${o.customerEmail || "guest"},${o.status})`).join(" ")}`);
  }

  // ============================================== 14. AUDIT
  console.log("\n[14] Audit trail…");
  if (changed) {
    await audit("data.purge.loadtest", "platform", "loadtest-purge-2026-12-04",
      { note: "pre-purge state: load-test/e2e/probe artifacts present (see report)" },
      {
        storesDeleted: testStores.length, sellersDeleted: allTestSellerIds.length, shoppersDeleted: testShopperIds.length,
        ordersDeleted: testOrderIds.length, paymentGroupsDeleted: testGroupIds.length, productsDeleted: testProductIds.length,
        ledgerTxnsDeleted: txnIdsToDelete.length, sellerPayoutsDeleted: payoutIdsToDelete.length, payoutBatchesDeleted: batchIdsToDelete.length,
        affiliateProfilesDeleted: e2eProfileIds.length, affiliateCommissionsDeleted: affiliateCommissions.length, affiliatePayoutsDeleted: affiliatePayouts.length,
        verificationFailures: failures,
      });
    console.log("  ✓ AdminAuditLog + ActivityLog written (actor admin@nomofee.io)");
  } else {
    console.log("  • nothing changed — no audit row needed (idempotent no-op)");
  }

  if (failures > 0) {
    console.error(`\n*** PURGE COMPLETED WITH ${failures} VERIFICATION FAILURE(S) — see above ***`);
    return 1;
  }
  console.log("\nDone. Load-test data scraped to none; the platform now carries only the current dataset.");
  return 0;
}

main()
  .catch((e) => {
    console.error("FATAL:", e);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
