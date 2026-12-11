/**
 * finance-correction-2026-12-12.ts — one-off ledger remediation for the two
 * mis-posted refunds found by the 2026-12-12 financial audit of the
 * returns/refunds/cancel flow (owner question 5: "is the financial part wired
 * perfectly?"). Answer: it was NOT — three real bugs, two of which left
 * phantom money on LIVE rows. The CODE is fixed in this same commit
 * (progressive-snapshot commission reversal, seller-share wallet guard); this
 * script repairs the two historical ledger imbalances so the nightly
 * invariants pass again. Both corrections are idempotent (dedupKey).
 *
 * WHAT IT CORRECTS
 *
 * 1) NM-103708 — commission reversal mis-derived for a PROGRESSIVE-priced
 *    order (Gap 1): T5 posted DR REVENUE_COMMISSION 194 against a frozen
 *    commission of 178 (the legacy fallback derived 2% of the FULL refund
 *    including the RM8 shipping). Net effect: seller wallet +16 phantom,
 *    REVENUE_COMMISSION -16.
 *    Correction: DR SELLER:PAYABLE 16 | CR PLATFORM:REVENUE_COMMISSION 16.
 *
 * 2) NM-103693 — T6 refund-float recovery leaked (Gap 2): the wallet guard
 *    demanded the FULL refund (9700) so the admin floated the full amount,
 *    but T5 debits only the seller share (9600) — the 100 residual (the
 *    commission reversal) stayed in the seller wallet, withdrawable, funded
 *    by PLATFORM:REVENUE_ADJUST.
 *    Correction: DR SELLER:PAYABLE 100 | CR PLATFORM:REVENUE_ADJUST 100.
 *
 * Run: bun scripts/finance-correction-2026-12-12.ts
 * Safe to re-run: dedupKeys finance-correction:2026-12-12:{orderNumber}.
 */
import { db } from "../src/lib/db";
import { ACCOUNTS, postTransaction, refreshWalletCache } from "../src/lib/ledger";

const CORRECTIONS: { orderNumber: string; creditAccount: () => string; amountMinor: number; why: string }[] = [
  {
    orderNumber: "NM-103708",
    creditAccount: ACCOUNTS.revenueCommission,
    amountMinor: 16,
    why: "Gap 1 — reclaim seller-side phantom from the over-derived progressive commission reversal (194 posted vs 178 frozen)",
  },
  {
    orderNumber: "NM-103693",
    creditAccount: ACCOUNTS.revenueAdjust,
    amountMinor: 100,
    why: "Gap 2 — reclaim the unused T6 refund-float residual (float 9700, T5 seller debit 9600)",
  },
];

async function netForOrder(orderId: string): Promise<Record<string, number>> {
  const txns = await db.ledgerTransaction.findMany({
    where: { refType: "order", refId: orderId },
    select: { lines: { select: { accountCode: true, direction: true, amountMinor: true } } },
  });
  const net: Record<string, number> = {};
  for (const t of txns) {
    for (const l of t.lines) {
      net[l.accountCode] = (net[l.accountCode] ?? 0) + (l.direction === "debit" ? l.amountMinor : -l.amountMinor);
    }
  }
  return net;
}

async function main() {
  for (const c of CORRECTIONS) {
    const order = await db.order.findUnique({
      where: { orderNumber: c.orderNumber },
      select: { id: true, orderNumber: true, store: { select: { seller: { select: { wallet: { select: { id: true } } } } } } },
    });
    if (!order) {
      console.log(`[skip] ${c.orderNumber} — not found`);
      continue;
    }
    const walletId = order.store.seller.wallet?.id;
    if (!walletId) {
      console.log(`[skip] ${c.orderNumber} — seller has no wallet`);
      continue;
    }
    const before = await netForOrder(order.id);
    console.log(`\n=== ${c.orderNumber} — net ledger before correction ===`);
    for (const [code, v] of Object.entries(before).sort()) console.log(`  ${code}: ${v > 0 ? "DR" : "CR"} ${Math.abs(v)}`);

    const t = await postTransaction({
      txnType: "admin_adjustment",
      refType: "order",
      refId: order.id,
      description: `Finance correction 2026-12-12 — ${c.why}`,
      dedupKey: `finance-correction:2026-12-12:${c.orderNumber}`,
      lines: [
        { accountCode: ACCOUNTS.sellerPayable(walletId), direction: "debit", amountMinor: c.amountMinor, walletId, memo: `Correction — ${c.orderNumber}` },
        { accountCode: c.creditAccount(), direction: "credit", amountMinor: c.amountMinor, memo: `Correction — ${c.orderNumber}` },
      ],
    });
    await refreshWalletCache(walletId);
    console.log(
      `  -> ${t.idempotentReplay ? "already applied (idempotent replay)" : `posted correction txn ${t.id}`}: DR SELLER:PAYABLE ${c.amountMinor} | CR ${c.creditAccount()} ${c.amountMinor}`
    );

    const after = await netForOrder(order.id);
    console.log(`  net after:`);
    for (const [code, v] of Object.entries(after).sort()) console.log(`    ${code}: ${v > 0 ? "DR" : "CR"} ${Math.abs(v)}`);
  }
  console.log("\nDone.");
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
