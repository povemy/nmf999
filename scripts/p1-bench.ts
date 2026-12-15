// ============================================================================
// p1-bench.ts — Phase 1 baseline route benchmark (SMALL-SCALE, same-host).
//
// Purpose: repeatable before/after measurement for Part 1 optimisations.
// Scale discipline: per route, warmup 1 request, then N=40 requests at
// concurrency C=4 — a BASELINE calibration, NOT a load test (Part 3 owns
// large-scale k6 with separate generators; safety rule 14/15).
//
// Attribution: /api/metrics (token-gated) is snapshotted before/after each
// route block so per-route dbCount/dbMs deltas are attributable to THIS
// benchmark, alongside client-side latency percentiles.
// Output: performance/p1/<name>.json
// ============================================================================
import { readFileSync } from "node:fs";
import { mkdirSync, writeFileSync } from "node:fs";

const BASE = process.env.BENCH_BASE ?? "http://127.0.0.1:3000";
const TOKEN = process.env.METRICS_TOKEN ?? "";
const N = Number(process.env.BENCH_N ?? 40);
const C = Number(process.env.BENCH_C ?? 4);
const OUT = process.env.BENCH_OUT ?? `performance/p1/${process.env.BENCH_NAME ?? "run"}.json`;

// Minimal .env loader (no dependency on the app runtime).
try {
  for (const line of readFileSync(".env", "utf8").split("\n")) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
  }
} catch {}

const ROUTES: { name: string; path: string }[] = [
  { name: "home-ssr", path: "/" },
  { name: "market-home", path: "/api/market/home" },
  { name: "market-products", path: "/api/market/products?size=12&sort=newest" },
  { name: "pdp", path: `/api/sf/lumina-living/products/linen-cushion-sand` },
  { name: "cart-stock", path: `/api/cart/stock?ids=cmvizi61q006hq7nia0cb57k7` },
  { name: "health-ready", path: "/api/health/ready" },
  { name: "health-live", path: "/api/health/live" },
];

function pct(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const i = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return Math.round(sorted[i] * 100) / 100;
}

async function metricsSnapshot(): Promise<any> {
  if (!TOKEN) return null;
  const res = await fetch(`${BASE}/api/metrics`, { headers: { "x-metrics-token": TOKEN } });
  if (!res.ok) return { error: res.status };
  const j = await res.json();
  return j.data;
}

async function hit(path: string): Promise<{ ok: boolean; status: number; ms: number }> {
  const t0 = performance.now();
  try {
    const res = await fetch(`${BASE}${path}`, { headers: { "accept": "application/json, text/html" } });
    await res.text();
    return { ok: res.ok, status: res.status, ms: performance.now() - t0 };
  } catch (e: any) {
    return { ok: false, status: 0, ms: performance.now() - t0 };
  }
}

async function runRoute(name: string, path: string) {
  await hit(path); // warmup: cache fill
  const before = await metricsSnapshot();
  const lat: number[] = [];
  const statuses = new Map<number, number>();
  let idx = 0;
  const started = performance.now();
  async function worker() {
    for (;;) {
      const i = idx++;
      if (i >= N) return;
      const r = await hit(path);
      lat.push(r.ms);
      statuses.set(r.status, (statuses.get(r.status) ?? 0) + 1);
    }
  }
  await Promise.all(Array.from({ length: C }, () => worker()));
  const wallSec = (performance.now() - started) / 1000;
  const after = await metricsSnapshot();
  const sorted = [...lat].sort((a, b) => a - b);
  const routeBefore = before?.routes?.find((r: any) => r.label.includes(name === "home-ssr" ? "GET /" : name.split("-")[0]) || r.label === name);
  return {
    name, path, n: N, concurrency: C,
    statuses: Object.fromEntries(statuses),
    rps: Math.round((N / wallSec) * 100) / 100,
    p50: pct(sorted, 50), p90: pct(sorted, 90), p95: pct(sorted, 95), p99: pct(sorted, 99),
    max: Math.round(Math.max(...lat) * 100) / 100,
    mean: Math.round((lat.reduce((a, b) => a + b, 0) / lat.length) * 100) / 100,
    appRouteStats: after?.routes?.find((r: any) => labelFor(name).includes(r.label)) ?? null,
  };
}

function labelFor(name: string): string[] {
  const map: Record<string, string[]> = {
    "home-ssr": ["GET /"],
    "market-home": ["GET /api/market/home"],
    "market-products": ["GET /api/market/products"],
    pdp: ["GET /api/sf/[slug]/products/[pSlug]"],
    "cart-stock": ["GET /api/cart/stock"],
    "health-ready": ["GET /api/health/ready"],
    "health-live": ["GET /api/health/live"],
  };
  return map[name] ?? [];
}

async function main() {
  const results: unknown[] = [];
  const procBefore = await metricsSnapshot();
  for (const r of ROUTES) {
    results.push(await runRoute(r.name, r.path));
  }
  const procAfter = await metricsSnapshot();
  mkdirSync("performance/p1", { recursive: true });
  writeFileSync(OUT, JSON.stringify({
    capturedAt: new Date().toISOString(),
    base: BASE, n: N, concurrency: C,
    note: "small-scale baseline calibration; same-host generator; not a load test",
    process: procAfter ? {
      rssMb: procAfter.process?.rssMb, heapUsedMb: procAfter.process?.heapUsedMb,
      eventLoopLagP95Ms: procAfter.eventLoopLag?.p95Ms,
      pool: procAfter.prismaMetrics?.pool, waitP95Ms: procAfter.prismaMetrics?.waitP95Ms,
    } : "metrics-unavailable",
    routes: results,
  }, null, 2));
  for (const r of results as any[]) {
    console.log(`${r.name.padEnd(16)} p50=${String(r.p50).padStart(7)}ms p95=${String(r.p95).padStart(7)}ms p99=${String(r.p99).padStart(8)}ms max=${String(r.max).padStart(8)}ms rps=${r.rps} ${JSON.stringify(r.statuses)}`);
  }
}
main();
