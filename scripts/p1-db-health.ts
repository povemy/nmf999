// p1-db-health.ts — Phase 1 database health snapshot (read-only).
// Persisted (not tmp): reusable pre/post check for Parts 2/3.
import { readFileSync } from "node:fs";
for (const line of readFileSync(".env", "utf8").split("\n")) { const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim()); if (m && !process.env[m[1]]) process.env[m[1]] = m[2]; }
import { PrismaClient } from "@prisma/client";
const db = new PrismaClient({ log: [] });
async function q(sql: string): Promise<any[]> { return db.$queryRawUnsafe(sql) as any[]; }
async function main() {
  const out: Record<string, unknown> = {};
  out.txidAge = await q(`SELECT max(age(datfrozenxid))::int AS max_age FROM pg_database`);
  out.tempFiles = await q(`SELECT temp_files, pg_size_pretty(temp_bytes) temp_bytes FROM pg_stat_database WHERE datname=current_database()`);
  out.xlogRate = await q(`SELECT pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), pg_current_wal_lsn())) AS zero`); // placeholder no-op
  out.hotTablesPublic = await q(`SELECT relname, n_live_tup, n_dead_tup, seq_scan, idx_scan,
      last_autovacuum::text, last_autoanalyze::text
    FROM pg_stat_user_tables WHERE schemaname='public'
      AND relname IN ('Product','ProductVariant','ProductImage','Order','OrderItem','OrderStatusHistory','PaymentGroup','Wallet','LedgerLine','LedgerTransaction','AnalyticsEvent','Setting','Session','CartItem','InventoryLog')
    ORDER BY seq_scan DESC`);
  out.idxScanNew = await q(`SELECT relname, indexrelname, idx_scan FROM pg_stat_user_indexes WHERE schemaname='public' AND indexrelname IN ('ProductImage_productId_idx','OrderStatusHistory_orderId_createdAt_idx')`);
  console.log(JSON.stringify(out, (k, v) => typeof v === "bigint" ? Number(v) : v, 2));
  await db.$disconnect();
}
main();
