// ============================================================================
// P3 ALERT EVALUATOR — §3.7 alerting, operationalised for THIS environment.
// ----------------------------------------------------------------------------
// There is no Prometheus/Alertmanager server in the sandbox (verified — the
// programme rule against duplicate monitoring platforms applies). The SAME
// alert policy that a scraper would evaluate is defined HERE, derived from
// MEASURED data (Part 1 baselines + this Part 3's ladder), and evaluated
// against a live /api/metrics snapshot + chat-hub /metrics + scheduler
// health. A real deployment wires the identical thresholds into its own
// alerting stack; the policy file is the single source of truth.
//
// Usage (usually invoked by run.ts after each run):
//   SNAP=<app-metrics-after.json> CHAT=<chat-after.json> OUT=<alerts.json> \
//   bun tests/performance/alerts/eval-alerts.ts
// Exit code: 0 = no CRITICAL, 1 = CRITICAL present.
// @ts-nocheck
import { readFileSync, writeFileSync } from "node:fs";

const SNAP = process.env.SNAP ?? "tests/performance/reports/last/app-metrics-after.json";
const CHAT = process.env.CHAT ?? null;
const OUT = process.env.OUT ?? "tests/performance/reports/last/alerts.json";
const BASE = process.env.BASE ?? "http://127.0.0.1:3000";

// ---------------------------------------------------------------------------
// ALERT POLICY — every threshold names its derivation. CRITICAL = page now;
// WARN = investigate; OK thresholds kept for baseline calibration.
// ---------------------------------------------------------------------------
const POLICY = [
  {
    id: "http_5xx_rate",
    severity: "CRITICAL",
    summary: "Elevated HTTP 5xx rate",
    derivation: "Measured error rate at rest and during Part 1 baselines = 0.00%; 1% sustained on a gated app means real failures (semantic 409/503 are NOT 5xx errors in this registry).",
    check: (d) => ({ value: d.totals?.errorRate ?? 0, threshold: 1.0, breached: (d.totals?.errorRate ?? 0) > 1.0 }),
  },
  {
    id: "eventloop_lag_p95",
    severity: "CRITICAL",
    summary: "Event-loop lag p95 saturation",
    derivation: "Measured idle p95 ≈ 1–3 ms; Part 1 interference spikes hit ~10s of ms. > 250 ms p95 means the loop is saturated and every request inherits it.",
    check: (d) => ({ value: d.eventLoopLag?.p95Ms ?? 0, threshold: 250, breached: (d.eventLoopLag?.p95Ms ?? 0) > 250 }),
  },
  {
    id: "memory_growth_60s",
    severity: "WARN",
    summary: "Sustained RSS growth (leak suspicion)",
    derivation: "memoryTrend.rssDeltaMb60s on healthy runs is ±single-digit MB; > 64 MB/min sustained implies leak or unbounded buffering.",
    check: (d) => ({ value: d.memoryTrend?.rssDeltaMb60s ?? 0, threshold: 64, breached: (d.memoryTrend?.rssDeltaMb60s ?? 0) > 64 }),
  },
  {
    id: "fd_usage",
    severity: "WARN",
    summary: "File-descriptor pressure",
    derivation: "At-rest fdCount ≈ 40 of the preview's limit; > 80% of fdLimit leaves no headroom for sockets.",
    check: (d) => {
      const used = d.process?.fdCount ?? 0;
      const limit = d.process?.fdLimit ?? 1048576;
      const pctUsed = Math.round((used / Math.max(1, limit)) * 1000) / 10;
      return { value: pctUsed, threshold: 80, breached: pctUsed > 80 };
    },
  },
  {
    id: "db_pool_saturation",
    severity: "CRITICAL",
    summary: "Prisma pool exhausted (queries waiting)",
    derivation: "Pool = 6 connections (Part 1 §A.3). prismaMetrics exposes pool wait; sustained wait p95 > 500 ms means request work is queuing on pool acquisition.",
    check: (d) => {
      const pm = d.prismaMetrics;
      if (!pm || pm.available !== true) return { value: null, threshold: 500, breached: false, note: "prisma metrics unavailable on this client build" };
      const wait = pm.waitP95Ms ?? 0;
      return { value: wait, threshold: 500, breached: wait > 500 };
    },
  },
  {
    id: "slow_db_ops",
    severity: "WARN",
    summary: "Prisma-observed slow operation families",
    derivation: "Part 1 §C.2: hot families averaged < 100 ms (lock-queue drills excepted). Any family averaging > 500 ms in steady state is a lock/plan regression.",
    check: (d) => {
      const aggs = (d.db?.aggregates ?? []).filter((a) => a.count >= 20 && a.avgMs > 500).map((a) => `${a.key}@${a.avgMs}ms×${a.count}`);
      return { value: aggs.join(","), threshold: 500, breached: aggs.length > 0 };
    },
  },
  {
    id: "route_p95_checkout",
    severity: "WARN",
    summary: "Checkout create p95 above 3.2 s",
    derivation: "Part 2 measured gated C=8/16 completing ≤5.5 s worst-case; TEST-1 baseline route p95 3.2 s (upper-bucket 3200 — registry histogram buckets are 1600/3200; bucket-aligned threshold).",
    check: (d) => {
      const r = (d.routes ?? []).find((x) => x.label === "POST /api/checkout/create");
      return { value: r?.p95 ?? 0, threshold: 3200, breached: (r?.p95 ?? 0) > 3200 };
    },
  },
  {
    id: "route_p95_public",
    severity: "WARN",
    summary: "Public cached route p95 above 800 ms",
    derivation: "TEST-1 baseline: med 4 ms, p95 520–563 ms under sustained traffic (45 s TTL refill stalls included — thresholds v2). Bucket-aligned: registry reports upper bound 800 for values 401–800.",
    check: (d) => {
      const bad = (d.routes ?? [])
        .filter((x) => ["GET /api/market/home", "GET /api/market/products"].includes(x.label))
        .filter((x) => (x.p95 ?? 0) > 800)
        .map((x) => `${x.label}@${x.p95}`);
      return { value: bad.join(","), threshold: 800, breached: bad.length > 0 };
    },
  },
];

async function schedulerVerdict() {
  try {
    const r = await fetch(`${BASE}/api/health/scheduler`, { headers: { "x-cron-secret": process.env.CRON_SECRET ?? "" }, signal: AbortSignal.timeout(8000) });
    return { status: r.status, breached: r.status !== 200, detail: r.status !== 200 ? "SCHEDULER_STALE — expiry sweep heartbeat missing/late (page per /api/health/scheduler contract)" : "" };
  } catch (e) {
    return { status: 0, breached: true, detail: `scheduler health unreachable: ${String(e).slice(0, 80)}` };
  }
}

async function main() {
  let snap;
  try {
    snap = JSON.parse(readFileSync(SNAP, "utf8"));
  } catch {
    snap = { data: {} };
  }
  const d = snap.data ?? snap;
  const results = [];
  for (const rule of POLICY) {
    try {
      const r = rule.check(d);
      results.push({ id: rule.id, severity: rule.severity, summary: rule.summary, derivation: rule.derivation, ...r, verdict: r.breached ? (rule.severity === "CRITICAL" ? "BREACH-CRITICAL" : "BREACH-WARN") : "OK" });
    } catch (e) {
      results.push({ id: rule.id, severity: rule.severity, verdict: "EVAL-ERROR", error: String(e).slice(0, 120) });
    }
  }

  // scheduler (live probe — the money rail)
  const sched = await schedulerVerdict();
  results.push({
    id: "scheduler_heartbeat",
    severity: "CRITICAL",
    summary: "Scheduler expiry-sweep heartbeat",
    derivation: "/api/health/scheduler 503s when cron.expiry_sweep.last is missing or older than 90 s (the P2.3-7 rule — the F3 money rail).",
    value: sched.status,
    threshold: 200,
    breached: sched.breached,
    detail: sched.detail,
    verdict: sched.breached ? "BREACH-CRITICAL" : "OK",
  });

  // chat hub (if snapshot provided)
  if (CHAT) {
    try {
      const chat = JSON.parse(readFileSync(CHAT, "utf8")).data;
      const rejects = (chat?.sockets?.handshakeRejects ?? 0) + (chat?.relay?.rejects ?? 0);
      results.push({
        id: "chat_hub_rejections",
        severity: "WARN",
        summary: "Chat hub auth rejections (sockets+relay)",
        derivation: "Baseline rejects = 0. Growth > 20 in a window implies token-spray or relay misconfiguration.",
        value: rejects,
        threshold: 20,
        breached: rejects > 20,
        verdict: rejects > 20 ? "BREACH-WARN" : "OK",
      });
      const lag = chat?.eventLoopLag?.p95Ms ?? 0;
      results.push({
        id: "chat_hub_eventloop",
        severity: "CRITICAL",
        summary: "Chat hub event-loop lag p95",
        derivation: "Hub idle lag ≈ 1–2 ms (measured after Part 3 metrics add). > 250 ms = broadcast saturation.",
        value: lag,
        threshold: 250,
        breached: lag > 250,
        verdict: lag > 250 ? "BREACH-CRITICAL" : "OK",
      });
    } catch {}
  }

  const critical = results.filter((r) => r.verdict === "BREACH-CRITICAL");
  const warn = results.filter((r) => r.verdict === "BREACH-WARN");
  const verdict = { at: new Date().toISOString(), snapshot: SNAP, criticalCount: critical.length, warnCount: warn.length, results };
  writeFileSync(OUT, JSON.stringify(verdict, null, 2));
  for (const r of results) {
    console.log(`${r.verdict.padEnd(16)} ${r.id}${r.value != null ? ` (${r.value}${r.note ?? ""})` : ""}`);
  }
  console.log(`\n${critical.length} CRITICAL / ${warn.length} WARN — ${OUT}`);
  process.exit(critical.length > 0 ? 1 : 0);
}

main();
