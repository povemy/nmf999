// Vertical finance audit probe — read-only. Run: bun scripts/audit-finance-probe.ts
import { PrismaClient } from "@prisma/client";

const db = new PrismaClient();

const fmt = (minor: number) => `RM ${(minor / 100).toFixed(2)}`;

async function main() {
  console.log("=== 1. LEDGER INTEGRITY — all transactions balanced? ===");
  const txns = await db.ledgerTransaction.findMany({ include: { lines: true }, orderBy: { occurredAt: "asc" } });
  let unbalanced = 0;
  const byType = new Map<string, number>();
  for (const t of txns) {
    const d = t.lines.filter((l) => l.direction === "debit").reduce((s, l) => s + l.amountMinor, 0);
    const c = t.lines.filter((l) => l.direction === "credit").reduce((s, l) => s + l.amountMinor, 0);
    if (d !== c) {
      unbalanced++;
      console.log(`  UNBALANCED txn ${t.id} (${t.txnType}) D=${d} C=${c}`);
    }
    byType.set(t.txnType, (byType.get(t.txnType) ?? 0) + 1);
  }
  console.log(`  total txns: ${txns.length}, unbalanced: ${unbalanced}`);
  console.log("  by type:", Object.fromEntries(byType));

  console.log("\n=== 2. PLATFORM ACCOUNT BALANCES ===");
  const accounts = await db.ledgerAccount.findMany({ orderBy: { code: "asc" } });
  for (const a of accounts) {
    if (a.code.startsWith("SELLER:")) continue;
    const lines = await db.ledgerLine.findMany({ where: { accountCode: a.code }, select: { direction: true, amountMinor: true } });
    const bal = lines.reduce((s, l) => s + (l.direction === "debit" ? l.amountMinor : -l.amountMinor), 0);
    console.log(`  ${a.code.padEnd(36)} ${a.type.padEnd(10)} net DR-CR: ${fmt(bal)}  (${lines.length} lines)`);
  }

  console.log("\n=== 3. REFUNDS + their T5 postings ===");
  const refunds = await db.refund.findMany({
    orderBy: { createdAt: "desc" },
    take: 25,
    include: { order: { select: { orderNumber: true, status: true, totalMinor: true, paymentProvider: true } } },
  });
  for (const r of refunds) {
    const t5 = txns.find((t) => t.dedupKey === `refund:refund:${r.id}`);
    console.log(
      `  ${r.order.orderNumber} refund ${r.id.slice(-6)} status=${r.status.padEnd(9)} amt=${fmt(r.amountMinor)} ` +
        `commRev=${fmt(r.commissionReversalMinor)} affRev=${fmt(r.affiliateReversalMinor)} ` +
        `by=${r.requestedBy.padEnd(7)} orderStatus=${r.order.status.padEnd(15)} T5=${t5 ? "POSTED" : "—"} ` +
        `retLink=${r.returnRequestId ? "yes" : "no"} pspRef=${r.pspRefundRef ?? "—"} pspFee=${r.pspRefundFeeMinor ?? "—"}`
    );
  }

  console.log("\n=== 4. ADMIN WALLET ADJUSTMENTS (T6) ===");
  const adj = txns.filter((t) => t.txnType === "admin_adjustment");
  for (const t of adj) {
    const sellerLines = t.lines.filter((l) => l.accountCode.startsWith("SELLER:"));
    const dir = sellerLines[0]?.direction === "credit" ? "CREDIT(+seller)" : "DEBIT(−seller)";
    console.log(`  ${t.occurredAt.toISOString().slice(0, 19)} ${dir} ${fmt(sellerLines[0]?.amountMinor ?? 0)} — ${t.description}`);
  }
  if (adj.length === 0) console.log("  (none in ledger)");

  console.log("\n=== 5. CANCELLED ORDERS — refund coverage ===");
  const cancelled = await db.order.findMany({
    where: { status: "cancelled" },
    orderBy: { cancelledAt: "desc" },
    take: 15,
    select: {
      orderNumber: true, totalMinor: true, cancelledAt: true,
      refunds: { select: { id: true, status: true, amountMinor: true, requestedBy: true } },
    },
  });
  for (const o of cancelled) {
    const processed = o.refunds.filter((r) => r.status === "processed").reduce((s, r) => s + r.amountMinor, 0);
    const approved = o.refunds.filter((r) => r.status === "approved").reduce((s, r) => s + r.amountMinor, 0);
    console.log(
      `  ${o.orderNumber} total=${fmt(o.totalMinor)} cancelledAt=${o.cancelledAt?.toISOString().slice(0, 19) ?? "—"} ` +
        `refunds: ${o.refunds.length} processed=${fmt(processed)} approvedAwaiting=${fmt(approved)} ` +
        `${o.refunds.map((r) => `${r.status}/${r.requestedBy}`).join(",") || "NONE"}`
    );
  }

  console.log("\n=== 6. WALLET CACHE vs TRUTH drift ===");
  const wallets = await db.wallet.findMany({ include: { seller: { select: { email: true, store: { select: { name: true } } } } } });
  for (const w of wallets) {
    const payable = `SELLER:${w.id}:PAYABLE`;
    const lines = await db.ledgerLine.findMany({ where: { accountCode: payable }, select: { direction: true, amountMinor: true, availableAt: true } });
    const now = new Date();
    let credits = 0, matured = 0, debits = 0;
    for (const l of lines) {
      if (l.direction === "credit") {
        credits += l.amountMinor;
        if (!l.availableAt || l.availableAt <= now) matured += l.amountMinor;
      } else debits += l.amountMinor;
    }
    const truthAvail = matured - debits;
    const truthPend = credits - matured;
    const driftA = w.availableMinor - truthAvail;
    const driftP = w.pendingMinor - truthPend;
    const flag = driftA !== 0 || driftP !== 0 ? "  <-- DRIFT" : "";
    console.log(
      `  ${w.seller.email.padEnd(28)} cache avail=${fmt(w.availableMinor)} pend=${fmt(w.pendingMinor)} | truth avail=${fmt(truthAvail)} pend=${fmt(truthPend)}${flag}`
    );
  }

  console.log("\n=== 7. AFFILIATE reversal entries (refunds touching affiliate pools) ===");
  const affOrders = await db.orderItem.findMany({
    where: { affiliatePoolMinor: { gt: 0 } },
    select: { orderId: true, affiliatePoolMinor: true, order: { select: { orderNumber: true, status: true, refunds: { select: { status: true, affiliateReversalMinor: true } } } } },
    take: 50,
  });
  const byOrder = new Map<string, { orderNumber: string; status: string; pool: number; reversed: number }>();
  for (const it of affOrders) {
    const e = byOrder.get(it.orderId) ?? { orderNumber: it.order.orderNumber, status: it.order.status, pool: 0, reversed: 0 };
    e.pool += it.affiliatePoolMinor;
    e.reversed += it.order.refunds.filter((r) => r.status === "processed").reduce((s, r) => s + r.affiliateReversalMinor, 0);
    byOrder.set(it.orderId, e);
  }
  for (const e of byOrder.values()) {
    console.log(`  ${e.orderNumber} status=${e.status.padEnd(15)} pool=${fmt(e.pool)} reversed=${fmt(e.reversed)} ${e.reversed > 0 ? "" : "(no reversal)"}`);
  }

  console.log("\n=== 8. PSP CHARGES (T1 pspFee lines + T8 true-ups) ===");
  const t8 = txns.filter((t) => t.txnType === "psp_charge");
  const t1WithFee = txns.filter((t) => t.txnType === "order_paid" && t.lines.some((l) => l.accountCode === "PLATFORM:PSP_PASS_THROUGH"));
  console.log(`  order_paid txns with PSP fee line at T1: ${t1WithFee.length}`);
  console.log(`  T8 psp_charge true-ups: ${t8.length}`);
  for (const t of t8) {
    console.log(`    ${t.occurredAt.toISOString().slice(0, 19)} ${t.description} key=${t.dedupKey}`);
  }

  console.log("\n=== 9. SETTINGS — kill-switch + interlock state ===");
  const keys = ["orders.self_cancel_auto_refund", "payments.providers.availability", "psp.split.auto_settle"];
  for (const k of keys) {
    const row = await db.setting.findUnique({ where: { key: k } });
    console.log(`  ${k} = ${row ? row.valueJson : "(unset → default)"}`);
  }

  console.log("\n=== 10. RETURN REQUESTS with fee settlement ===");
  const rr = await db.returnRequest.findMany({
    orderBy: { createdAt: "desc" },
    take: 15,
    select: { id: true, type: true, status: true, reasonCode: true, faultParty: true, feeBearer: true, feeSettlement: true, returnFeeMinor: true, redeliveryFeeMinor: true, createdAt: true },
  });
  for (const r of rr) {
    console.log(
      `  ${r.createdAt.toISOString().slice(0, 10)} ${r.type.padEnd(8)} ${r.status.padEnd(16)} reason=${(r.reasonCode ?? "—").padEnd(20)} fault=${(r.faultParty ?? "—").padEnd(6)} bearer=${(r.feeBearer ?? "—").padEnd(6)} settle=${(r.feeSettlement ?? "—").padEnd(20)} fees=${fmt(r.returnFeeMinor ?? 0)}/${fmt(r.redeliveryFeeMinor ?? 0)}`
    );
  }
}

main()
  .catch((e) => {
    console.error("PROBE FAILED:", e);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
