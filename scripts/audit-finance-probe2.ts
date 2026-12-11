import { PrismaClient } from "@prisma/client";
const db = new PrismaClient();
const fmt = (m: number) => `RM ${(m / 100).toFixed(2)}`;
async function main() {
  console.log("=== A. PSP CREDENTIALS (interlock condition) ===");
  const creds = await db.pspCredential.findMany({ select: { provider: true, status: true, environment: true, createdAt: true } });
  console.log(`  staged/any credentials: ${creds.length}`);
  for (const c of creds) console.log(`  ${c.provider} status=${c.status} mode=${c.mode}`);

  console.log("\n=== B. NM-100011 legacy cancelled order (no refund) ===");
  const o = await db.order.findUnique({ where: { orderNumber: "NM-100011" }, select: { status: true, totalMinor: true, paymentProvider: true, paidAt: true, cancelledAt: true, refunds: { select: { status: true } } } });
  console.log(" ", JSON.stringify(o, null, 1));
  const t1 = await db.ledgerTransaction.findMany({ where: { txnType: "order_paid", refType: "order", refId: o?.id ?? "" } });
  console.log(`  T1 order_paid postings: ${t1.length}`);

  console.log("\n=== C. NM-103698 degraded refund — activity trail ===");
  const r = await db.refund.findFirst({ where: { status: "approved", requestedBy: "system" }, orderBy: { createdAt: "desc" }, include: { order: { select: { orderNumber: true } } } });
  if (r) {
    console.log(`  refund ${r.id} order=${r.order.orderNumber} amount=${fmt(r.amountMinor)} reason=${r.reason}`);
    const logs = await db.activityLog.findMany({ where: { OR: [{ entityType: "refund", entityId: r.id }, { entityType: "order", entityId: r.orderId ?? "" }] }, orderBy: { createdAt: "asc" } });
    for (const l of logs.slice(0, 6)) console.log(`  [${l.createdAt.toISOString().slice(0, 19)}] ${l.action}: ${(l.metaJson ?? "").slice(0, 160)}`);
  }

  console.log("\n=== D. Buyer-visible refund records (me orders API shape) ===");
  const orderWithRefund = await db.order.findFirst({ where: { refunds: { some: { status: "processed" } } }, select: { orderNumber: true, refunds: { select: { amountMinor: true, status: true, reason: true, processedAt: true } } } });
  console.log("  sample:", orderWithRefund?.orderNumber, JSON.stringify(orderWithRefund?.refunds));

  console.log("\n=== E. AuditLog for wallet.adjust entries ===");
  const audits = await db.adminAuditLog.findMany({ where: { action: "wallet.adjust" }, orderBy: { createdAt: "asc" } });
  for (const a of audits) {
    const b = JSON.parse(a.beforeJson ?? "{}");
    const af = JSON.parse(a.afterJson ?? "{}");
    console.log(`  ${a.createdAt.toISOString().slice(0, 19)} by=${a.adminEmail} seller=${b.sellerEmail} ${af.direction} ${fmt(af.amountMinor)} reason="${(af.reason ?? "").slice(0, 70)}"`);
  }

  console.log("\n=== F. Payout lifecycle (T3/T4) ===");
  const payouts = await db.payout.findMany({ orderBy: { createdAt: "asc" }, select: { referenceNo: true, status: true, amountMinor: true, createdAt: true } });
  for (const p of payouts) console.log(`  ${p.createdAt.toISOString().slice(0, 10)} ${p.referenceNo} status=${p.status} ${fmt(p.amountMinor)}`);

  console.log("\n=== G. Gateway settlement (T2) refs ===");
  const t2 = await db.ledgerTransaction.findMany({ where: { txnType: "gateway_settlement" } });
  for (const t of t2) console.log(`  ${t.description}`);

  console.log("\n=== H. Return-linked refunds — verify fee allowance wiring ===");
  const linked = await db.refund.findMany({ where: { returnRequestId: { not: null } }, orderBy: { createdAt: "asc" } });
  for (const r of linked) {
    const rr = r.returnRequestId ? await db.returnRequest.findUnique({ where: { id: r.returnRequestId }, select: { type: true, status: true, reasonCode: true, feeSettlement: true, returnFeeMinor: true } }) : null;
    const ord = await db.order.findUnique({ where: { id: r.orderId }, select: { orderNumber: true, totalMinor: true } });
    const excess = r.amountMinor - (ord?.totalMinor ?? 0);
    console.log(`  ${ord?.orderNumber} refund=${fmt(r.amountMinor)} orderTotal=${fmt(ord?.totalMinor ?? 0)} ${excess > 0 ? "EXCEEDS TOTAL by " + fmt(excess) + " (fee top-up)" : ""} rr=${rr?.type}/${rr?.status} reason=${rr?.reasonCode} settle=${rr?.feeSettlement} fee=${fmt(rr?.returnFeeMinor ?? 0)} refundStatus=${r.status}`);
  }
}
main().catch((e) => { console.error("FAIL", e); process.exitCode = 1; }).finally(() => db.$disconnect());
