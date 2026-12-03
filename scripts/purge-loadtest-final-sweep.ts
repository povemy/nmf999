/**
 * purge-loadtest-final-sweep.ts — tail cleanup after the main purge
 * (scripts/purge-loadtest-data-2026-12-04.ts). Three residual classes the
 * main scope could not see (their orders were deleted in PREVIOUS sessions,
 * so no order row led to them):
 *
 *   1. 45 orphan PaymentGroups (no orders) from the 2026-10-19/20 purchase-
 *      scenario era — shopper qa.shopper@nomofee.test (44) + tradecasm (1)
 *      — plus their webhook logs / PSP refund records / reconciliations.
 *   2. Inert test accounts that escaped the lt-* pattern:
 *      ltw1-shopper@nomofee.test (2026-11-04, zero footprint) and
 *      ui.test@nomofee.test (2026-11-23, 2 vouchers + 1 activity).
 *      Voucher claimedCount decremented for ui.test's claims.
 *   3. qa.shopper's stale load-test cart (1 item from 2026-10-23).
 *
 * Kept: tradecasm's account + recent orders (real user), guest carts
 * (ephemeral visitor state, Nov–Dec browsing), aisyah's cart.
 *
 * Idempotent + audit-logged. Usage: bun scripts/purge-loadtest-final-sweep.ts [--dry-run]
 */
import { db } from "../src/lib/db";
import { Prisma } from "@prisma/client";

const DRY_RUN = process.argv.includes("--dry-run");
const money = (m: number) => `RM ${(m / 100).toFixed(2)}`;

async function main(): Promise<number> {
  console.log(DRY_RUN ? "=== FINAL SWEEP DRY RUN ===" : "=== FINAL SWEEP (live) ===");
  let changed = false;

  // 1. orphan payment groups (orderless, pre-Nov era) + their peripheral rows
  const groupsWithOrders = new Set(
    (await db.order.findMany({ where: { paymentGroupId: { not: null } }, select: { paymentGroupId: true } })).map((o) => o.paymentGroupId)
  );
  const orphans = (await db.paymentGroup.findMany({
    where: { createdAt: { lt: new Date("2026-11-01T00:00:00Z") } },
    select: { id: true, ref: true, status: true, totalMinor: true, createdAt: true, shopperId: true },
  })).filter((g) => !groupsWithOrders.has(g.id));
  console.log(`[1] orphan payment groups (orderless, <2026-11-01): ${orphans.length}`);
  for (const g of orphans) {
    const shopper = g.shopperId ? (await db.shopperUser.findUnique({ where: { id: g.shopperId }, select: { email: true } }))?.email : "guest";
    console.log(`    ${g.ref} ${g.status} ${money(g.totalMinor)} ${g.createdAt.toISOString().slice(0, 10)} ${shopper}`);
  }
  if (!DRY_RUN && orphans.length > 0) {
    const ids = orphans.map((g) => g.id);
    const refs = orphans.map((g) => g.ref);
    let n = 0;
    n += (await db.paymentWebhookLog.deleteMany({ where: { providerRef: { in: refs } } })).count;
    n += (await db.pspRefundRecord.deleteMany({ where: { providerRef: { in: refs } } })).count;
    n += (await db.paymentReconciliation.deleteMany({ where: { providerRef: { in: refs } } })).count;
    n += (await db.paymentGroup.deleteMany({ where: { id: { in: ids } } })).count;
    console.log(`  ✗ deleted ${n} rows (groups + peripheral)`);
    changed = true;
  }

  // 2. inert test accounts
  console.log(`[2] inert test accounts`);
  for (const email of ["ltw1-shopper@nomofee.test", "ui.test@nomofee.test"]) {
    const s = await db.shopperUser.findUnique({ where: { email }, select: { id: true, createdAt: true } });
    if (!s) { console.log(`  • ${email}: already gone`); continue; }
    if (!DRY_RUN) {
      // decrement claimedCount for vouchers this account held (quota honesty)
      const held = await db.userVoucher.findMany({ where: { userId: s.id }, select: { voucherId: true } });
      for (const h of held) {
        await db.voucher.updateMany({ where: { id: h.voucherId, claimedCount: { gt: 0 } }, data: { claimedCount: { decrement: 1 } } });
      }
      await db.shopperUser.delete({ where: { id: s.id } });
      console.log(`  ✗ deleted ${email} (created ${s.createdAt.toISOString().slice(0, 10)}, held ${held.length} vouchers)`);
      changed = true;
    } else {
      const held = await db.userVoucher.count({ where: { userId: s.id } });
      console.log(`  [dry-run] would delete ${email} (held ${held} vouchers)`);
    }
  }

  // 3. qa.shopper's stale load-test cart (account kept — demo login)
  const qaCart = await db.cart.findFirst({ where: { shopper: { email: "qa.shopper@nomofee.test" } }, select: { id: true, _count: { select: { items: true } } } });
  console.log(`[3] qa.shopper stale cart: ${qaCart ? `${qaCart._count.items} items` : "none"}`);
  if (!DRY_RUN && qaCart) {
    await db.cartItem.deleteMany({ where: { cartId: qaCart.id } });
    await db.cart.delete({ where: { id: qaCart.id } });
    console.log("  ✗ deleted qa.shopper's load-test cart");
    changed = true;
  }

  // 4. sessions of deleted accounts (plain table, no cascade)
  const remainingShopperIds = (await db.shopperUser.findMany({ select: { id: true } })).map((s) => s.id);
  const staleSessions = await db.session.count({ where: { userType: "shopper", userId: { notIn: remainingShopperIds } } });
  console.log(`[4] stale shopper sessions: ${staleSessions}`);
  if (!DRY_RUN && staleSessions > 0) {
    const r: Prisma.BatchPayload = await db.session.deleteMany({ where: { userType: "shopper", userId: { notIn: remainingShopperIds } } });
    console.log(`  ✗ deleted ${r.count} sessions`);
    changed = true;
  }

  if (DRY_RUN) { console.log("\n[dry-run] no changes written."); return 0; }

  if (changed) {
    const admin = await db.adminUser.findUnique({ where: { email: "admin@nomofee.io" } });
    if (admin) {
      await db.adminAuditLog.create({
        data: {
          adminId: admin.id, adminEmail: admin.email,
          action: "data.purge.loadtest.sweep", entityType: "platform", entityId: "loadtest-purge-2026-12-04-sweep",
          beforeJson: JSON.stringify({ orphanGroups: orphans.length }),
          afterJson: JSON.stringify({ orphanGroupsDeleted: orphans.length, inertAccountsDeleted: 2 }),
        },
      });
      console.log("\n✓ audit logged");
    }
  } else {
    console.log("\n• nothing changed (idempotent no-op)");
  }

  // final verification
  const leftoverGroups = (await db.paymentGroup.findMany({ select: { id: true, ref: true } })).filter(async (g) => !groupsWithOrders.has(g.id));
  console.log(`\nfinal: paymentGroups=${await db.paymentGroup.count()} shoppers=${await db.shopperUser.count()} orders=${await db.order.count()} ledgerTxns=${await db.ledgerTransaction.count()}`);
  void leftoverGroups;
  return 0;
}

main()
  .catch((e) => { console.error("FATAL:", e); process.exitCode = 1; })
  .finally(() => db.$disconnect());
