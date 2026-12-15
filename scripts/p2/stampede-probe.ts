// ============================================================================
// p2/stampede-probe.ts — Part 2 (P2-CHG-A2) cache-stampede measurement probe.
// ----------------------------------------------------------------------------
// Measures how many DB LOADER EXECUTIONS a burst of C CONCURRENT IDENTICAL
// cold-cache requests produces on GET /api/market/products (one-off unique
// ?search= token — guaranteed cache-cold), using pg_stat_statements calls on
// the tokenized-search statement family (queries containing ILIKE $1 bind
// patterns) as DB-side ground truth. App-side metrics dbCount cannot see
// inside unstable_cache loader execution (verified: dbCountTotal stays 0 on
// cold hits), so the database's own statement counters are the authority.
//
// Also captures: burst wall time, per-request latency (client side), and the
// warm-hit cost of one follow-up request on the same key.
//
// Usage: bun scripts/p2/stampede-probe.ts [concurrency=16] [phase]
// Output: performance/p2/stampede-<phase>.json
// ============================================================================
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { PrismaClient } from "@prisma/client";

const BASE = process.env.P2_BASE ?? "http://127.0.0.1:3000";
const CONCURRENCY = Number(process.argv[2] ?? 16);
const PHASE = process.argv[3] ?? process.env.P2_PHASE ?? "before";

const db = new PrismaClient({ log: [] });

/** Sum of calls across the tokenized-search statement family (loader ground truth). */
async function tokenizedFamilyCalls(): Promise<{ calls: number; statements: number }> {
  const rows = await db.$queryRawUnsafe<{ calls: string }[]>(
    `SELECT calls::text FROM pg_stat_statements WHERE query ILIKE '%ILIKE%$1%'`
  );
  return { calls: rows.reduce((s, r) => s + Number(r.calls), 0), statements: rows.length };
}

async function main() {
  const key = `p2stampede${Date.now().toString(36)}`;
  const url = `${BASE}/api/market/products?search=${key}&size=10&sort=relevance`;

  const before = await tokenizedFamilyCalls();
  const t0 = performance.now();
  const latencies: number[] = [];
  const results = await Promise.all(
    Array.from({ length: CONCURRENCY }, () => {
      const s = performance.now();
      return fetch(url, { headers: { accept: "application/json" } }).then((r) => {
        latencies.push(Math.round(performance.now() - s));
        return r.status;
      });
    }),
  );
  const burstMs = performance.now() - t0;
  const after = await tokenizedFamilyCalls();
  const loaderExecutionsDelta = after.calls - before.calls;

  // Warm hit: one more request on the SAME key (cache is now warm).
  const beforeWarm = await tokenizedFamilyCalls();
  const wStart = performance.now();
  const warmRes = await fetch(url);
  const warmMs = Math.round(performance.now() - wStart);
  const afterWarm = await tokenizedFamilyCalls();

  latencies.sort((a, b) => a - b);
  const pct = (p: number) => latencies[Math.min(latencies.length - 1, Math.floor((p / 100) * latencies.length))];

  const out = {
    capturedAt: new Date().toISOString(),
    phase: PHASE,
    route: "GET /api/market/products?search=<unique>&sort=relevance",
    concurrency: CONCURRENCY,
    coldKey: key,
    burst: {
      statusCounts: results.reduce<Record<number, number>>((acc, s) => ((acc[s] = (acc[s] ?? 0) + 1), acc), {}),
      wallMs: Math.round(burstMs),
      loaderExecutions: loaderExecutionsDelta,
      loaderExecutionsPerRequest: Number((loaderExecutionsDelta / CONCURRENCY).toFixed(2)),
      loaderStatementsInFamily: after.statements,
      clientLatencyMs: { p50: pct(50), p95: pct(95), max: latencies[latencies.length - 1] },
    },
    warmHit: { status: warmRes.status, wallMs: warmMs, loaderExecutions: afterWarm.calls - beforeWarm.calls },
    verdict: {
      stampedePresent: loaderExecutionsDelta > 2,
      note: "ideal after fix: loaderExecutions == 2 (one findMany + one count) for the WHOLE burst; before: ~2 per request",
    },
  };
  mkdirSync("performance/p2", { recursive: true });
  writeFileSync(`performance/p2/stampede-${PHASE}.json`, JSON.stringify(out, null, 2));
  console.log(JSON.stringify(out, null, 2));
  await db.$disconnect();
}

await main();
