// ============================================================================
// BENCH-PREFLIGHT — TEST 1 (Environment Preflight) of the Sandbox Performance
// Benchmark programme. READ-ONLY inventory of the development database and
// current [LT] synthetic footprint; every number lands in
// reports/benchmark/sandbox/preflight-db.json as the starting reference for
//   A. SANDBOX-ENVIRONMENT-INVENTORY.md
//   B. SANDBOX-DATABASE-TEST-DATA-REGISTER.md
// No writes. No mutations. Pure observation.
// Run: bun scripts/bench-preflight.ts
// @ts-nocheck
import { db } from "../src/lib/db";
import { writeFileSync, mkdirSync } from "node:fs";

const out = {
  suite: "sandbox-benchmark-preflight",
  at: new Date().toISOString(),
};

// ---- PostgreSQL engine + config -------------------------------------------------
out.pgVersion = (await db.$queryRaw`SELECT current_setting('server_version') AS v`)[0]?.v;
out.pgSettings = await db.$queryRaw`
  SELECT name, setting FROM pg_settings
   WHERE name IN ('max_connections','shared_buffers','statement_timeout',
                  'idle_in_transaction_session_timeout','work_mem',
                  'effective_cache_size','max_worker_processes')
   ORDER BY name`;
out.serverUptime = (await db.$queryRaw`
  SELECT (now() - pg_postmaster_start_time())::text AS uptime`)[0]?.uptime;

// ---- Connection state ------------------------------------------------------------
out.activity = await db.$queryRaw`
  SELECT state, count(*)::int AS n FROM pg_stat_activity GROUP BY state ORDER BY state`;
out.connectionsTotal = (await db.$queryRaw`SELECT count(*)::int AS n FROM pg_stat_activity`)[0]?.n;
out.appConnections = await db.$queryRaw`
  SELECT application_name, count(*)::int AS n FROM pg_stat_activity
   WHERE application_name ILIKE '%prisma%' OR application_name ILIKE '%node%'
   GROUP BY application_name`;

// ---- Statement stats ---------------------------------------------------------------
out.statementsTotals = (await db.$queryRaw`
  SELECT sum(calls)::float8 AS calls, sum(total_exec_time)::float8 AS total_ms,
         round(avg(mean_exec_time)::numeric,3) AS avg_mean_ms
    FROM pg_stat_statements`)[0];
out.topStatements = await db.$queryRaw`
  SELECT left(query, 80) AS q, calls::float8 AS calls,
         round(mean_exec_time::numeric,2) AS mean_ms
    FROM pg_stat_statements ORDER BY mean_exec_time DESC LIMIT 10`;

// ---- Database size + cache ----------------------------------------------------------
out.dbSize = (await db.$queryRaw`
  SELECT pg_size_pretty(pg_database_size(current_database())) AS size,
         pg_database_size(current_database())::float8 AS bytes`)[0];
out.cacheHit = (await db.$queryRaw`
  SELECT blks_hit::float8 AS hit, blks_read::float8 AS read FROM pg_stat_database
   WHERE datname = current_database()`)[0];

// ---- Table row counts + sizes ----------------------------------------------------------
const tables = await db.$queryRaw`
  SELECT relname AS name, n_live_tup::int AS rows_estimate,
         pg_total_relation_size(relid)::float8 AS bytes
    FROM pg_stat_user_tables ORDER BY pg_total_relation_size(relid) DESC LIMIT 30`;
out.tables = tables;
out.dbSizePretty = (await db.$queryRaw`
  SELECT pg_size_pretty(pg_database_size(current_database())) AS s`)[0]?.s;

// ---- Exact counts of business entities (the data register's baseline) ------------
const counts = {};
for (const [key, model, where] of [
  ["stores", "store", undefined],
  ["products", "product", undefined],
  ["productsActive", "product", { status: "active" }],
  ["productVariants", "productVariant", undefined],
  ["orders", "order", undefined],
  ["ordersPaid", "order", { status: "paid" }],
  ["ordersPaymentPending", "order", { status: "payment_pending" }],
  ["shopperUsers", "shopperUser", undefined],
  ["sellerUsers", "sellerUser", undefined],
  ["ledgerTransactions", "ledgerTransaction", undefined],
  ["paymentGroups", "paymentGroup", undefined],
  ["sessions", "session", undefined],
  ["carts", "cart", undefined],
  ["inventoryLogs", "inventoryLog", undefined],
]) {
  try {
    counts[key] = await db[model].count(where ? { where } : {});
  } catch (e) {
    counts[key] = `n/a(${String(e).slice(0, 40)})`;
  }
}
out.businessCounts = counts;

// ---- Existing [LT] synthetic footprint (what prior runs left behind) --------------
out.ltFootprint = {
  productsLt: await db.product.count({ where: { slug: { startsWith: "lt-" } } }),
  shoppersLt: await db.shopperUser.count({ where: { email: { startsWith: "lt-" } } }),
  ordersLt: await db.order.count({ where: { idemKey: { startsWith: "lt-p3-" } } }),
  sessionsLt: await db.session.count({ where: {} }),
};

// ---- Existing dev data (must NOT be touched by the benchmark) ---------------------
out.devTenants = await db.store.findMany({
  select: { slug: true, name: true, status: true },
  take: 20,
});

mkdirSync("reports/benchmark/sandbox", { recursive: true });
writeFileSync("reports/benchmark/sandbox/preflight-db.json", JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
console.log("\npreflight written: reports/benchmark/sandbox/preflight-db.json");
await db.$disconnect();
process.exit(0);
