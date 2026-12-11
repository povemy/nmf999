import { PrismaClient } from "@prisma/client";
const db = new PrismaClient();
const fmt = (m: number) => `RM ${(m / 100).toFixed(2)}`;
async function main() {
  console.log("=== REVENUE_ADJUST lines (all) ===");
  const lines = await db.ledgerLine.findMany({
    where: { accountCode: "PLATFORM:REVENUE_ADJUST" },
    orderBy: { id: "asc" },
    include: { txn: { select: { txnType: true, description: true, occurredAt: true, id: true } } },
  });
  let net = 0;
  for (const l of lines) {
    const sign = l.direction === "debit" ? 1 : -1;
    net += sign * l.amountMinor;
    console.log(`  ${l.txn.occurredAt.toISOString().slice(0, 19)} ${l.txn.txnType} ${l.direction} ${fmt(l.amountMinor)} | ${l.txn.description.slice(0, 90)}`);
  }
  console.log(`  NET (DR−CR) = ${fmt(net)}`);
  console.log("\n=== admin_adjustment txns: lines per txn ===");
  const adj = await db.ledgerTransaction.findMany({ where: { txnType: "admin_adjustment" }, include: { lines: true }, orderBy: { occurredAt: "asc" } });
  for (const t of adj) {
    console.log(`  ${t.occurredAt.toISOString().slice(0, 19)} lines=${t.lines.length}: ${t.lines.map((l) => `${l.direction} ${l.accountCode} ${fmt(l.amountMinor)}`).join(" | ")}`);
  }
  console.log("\n=== AdminAuditLog vs ledger count ===");
  const audits = await db.adminAuditLog.count({ where: { action: "wallet.adjust" } });
  console.log(`  ledger admin_adjustment txns: ${adj.length}, AdminAuditLog wallet.adjust rows: ${audits}`);
}
main().catch((e) => { console.error("FAIL", e); process.exitCode = 1; }).finally(() => db.$disconnect());
