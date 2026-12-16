// ============================================================================
// P3 RUN ORCHESTRATOR — wraps one k6 scenario with the full evidence chain:
//   preflight guard → fixtures → snapshot-before → k6 run (monitored) →
//   snapshot-after → integrity verification → alert evaluation → run-report.md
// ----------------------------------------------------------------------------
// Captured per run (tests/performance/reports/<RUN_ID>/):
//   config-used.json        exact scenario, env, durations, versions
//   app-metrics-before/after.json   /api/metrics JSON (full registry)
//   prometheus-before.txt   scrape-format render (format contract evidence)
//   metrics-trend.json     10s in-run /api/metrics poll (latency/lag/rss/fd)
//   generator-load.json     5s k6-process CPU/RAM + loadavg (rule 15: the
//                           generator must never be the hidden bottleneck)
//   pg-before/after.json   pg_stat_activity + pg_stat_statements snapshot
//   chat-before/after.json hub /metrics snapshots (socket.io)
//   scheduler.json         /api/health/scheduler verdicts during the run
//   k6-summary.json        k6 --summary-export (percentiles, counts)
//   k6-output.log          full k6 console output
//   integrity.json         DB-side invariants (oversell/idem/T1/ledger)
//   alerts.json            threshold policy evaluation (post-run)
//   run-report.md          human summary with before/after deltas
// FAULT INJECTION (recovery scenario): --fault-after <seconds> kills the
// preview next-server mid-run (the supervisor restarts it); the run measures
// the error window and recovery.
// Usage:
//   bun tests/performance/run.ts <scenario> [--rate 2] [--duration 3m]
//        [--fault-after 90] [--clients 25] [--flash-stock 3000]
// @ts-nocheck
import { spawn, execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync, appendFileSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { db } from "../../src/lib/db";

// ---------------------------------------------------------------- env loader
function loadDotEnv(path = "/home/z/my-project/.env") {
  const out = {};
  try {
    for (const line of readFileSync(path, "utf8").split("\n")) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (m && m[1] !== undefined) out[m[1]] = (m[2] ?? "").replace(/^["']|["']$/g, "");
    }
  } catch {}
  return out;
}
const ENV = loadDotEnv();

// ---------------------------------------------------------------- arg parsing
const rawArgs = process.argv.slice(2);
const scenario = rawArgs[0];
if (!scenario) {
  console.error("usage: bun tests/performance/run.ts <scenario> [knobs]");
  process.exit(2);
}
const knobs = {};
for (let i = 1; i < rawArgs.length; i++) {
  if (rawArgs[i].startsWith("--")) {
    const key = rawArgs[i].slice(2).replace(/-/g, "_").toUpperCase();
    const val = rawArgs[i + 1] && !rawArgs[i + 1].startsWith("--") ? rawArgs[i + 1] : "true";
    knobs[key] = val;
    if (val !== "true") i++;
  }
}

const RUN_ID = `${scenario}-${new Date().toISOString().replace(/[:.]/g, "").slice(5, 17)}`;
const DIR = join("tests/performance", "reports", RUN_ID);
mkdirSync(DIR, { recursive: true });
const BASE = process.env.BASE ?? "http://127.0.0.1:3000";
const METRICS_TOKEN = ENV.METRICS_TOKEN ?? process.env.METRICS_TOKEN;
const CRON_SECRET = ENV.CRON_SECRET ?? process.env.CRON_SECRET;
const PSP_WEBHOOK_SECRET = ENV.PSP_WEBHOOK_SECRET ?? process.env.PSP_WEBHOOK_SECRET;
const FLASH_STOCK = knobs.FLASH_STOCK ?? "3000";
const log = (msg) => console.log(`[run:${RUN_ID}] ${msg}`);

// ---------------------------------------------------------------- snapshots
async function fetchJson(url, headers) {
  const r = await fetch(url, { headers, signal: AbortSignal.timeout(8000) });
  const body = await r.json().catch(() => ({}));
  return { status: r.status, body };
}

async function appMetrics() {
  return fetchJson(`${BASE}/api/metrics`, { "X-Metrics-Token": METRICS_TOKEN });
}
async function prometheusRender() {
  const r = await fetch(`${BASE}/api/metrics?format=prometheus`, { headers: { "X-Metrics-Token": METRICS_TOKEN }, signal: AbortSignal.timeout(8000) });
  return { status: r.status, text: await r.text().catch(() => "") };
}
async function chatMetrics() {
  return fetchJson("http://127.0.0.1:3103/metrics", { "X-Metrics-Token": METRICS_TOKEN });
}
async function schedulerHealth() {
  const r = await fetch(`${BASE}/api/health/scheduler`, { headers: { "x-cron-secret": CRON_SECRET }, signal: AbortSignal.timeout(8000) });
  return { status: r.status };
}

async function pgSnapshot() {
  const activity = await db.$queryRaw`
    SELECT state, count(*)::int AS n FROM pg_stat_activity GROUP BY state`;
  const waiting = await db.$queryRaw`
    SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock'`;
  const statements = await db.$queryRaw`
    SELECT queryid::text AS queryid, calls::float8 AS calls, total_exec_time::float8 AS total_exec_time, mean_exec_time::float8 AS mean_exec_time
    FROM pg_stat_statements ORDER BY mean_exec_time DESC LIMIT 15`;
  const totals = await db.$queryRaw`
    SELECT sum(calls)::float8 AS calls, sum(total_exec_time)::float8 AS total_ms FROM pg_stat_statements`;
  const cache = await db.$queryRaw`
    SELECT blks_hit::float8 AS hit, blks_read::float8 AS read FROM pg_stat_database WHERE datname = current_database()`;
  return {
    ts: new Date().toISOString(),
    activity,
    lockWaits: waiting?.[0]?.n ?? 0,
    topStatements: statements,
    statementsTotals: totals?.[0] ?? null,
    cache: cache?.[0] ?? null,
  };
}

// ---------------------------------------------------------------- preflight
log(`preflight against ${BASE}`);
const health = await fetchJson(`${BASE}/api/health`);
const fingerprint = health.body?.data?.deployment?.dbFingerprint;
if (health.status !== 200 || !fingerprint) {
  console.error("PREFLIGHT FAILED — /api/health not answering with a deployment block");
  process.exit(1);
}
if (!METRICS_TOKEN) {
  console.error("PREFLIGHT FAILED — METRICS_TOKEN missing from .env (bun scripts/ensure-preview-secrets.ts, then restart preview)");
  process.exit(1);
}
const probe = await appMetrics();
if (probe.status !== 200) {
  console.error(`PREFLIGHT FAILED — /api/metrics answered ${probe.status} (telemetry must be armed before any load run)`);
  process.exit(1);
}
log(`health OK (dbFingerprint=${fingerprint}, nodeEnv=${health.body?.data?.deployment?.nodeEnv})`);

// ---------------------------------------------------------------- fixtures
log(`creating [LT] fixtures (FLASH_STOCK=${FLASH_STOCK}${knobs.POOL ? `, POOL=${knobs.POOL}` : ""})`);
const fxEnv = { ...process.env, RUN_ID, FLASH_STOCK };
if (knobs.POOL) fxEnv.POOL = knobs.POOL;
execFileSync("bun", ["tests/performance/fixtures/setup.ts"], { env: fxEnv, stdio: "inherit" });

// ---------------------------------------------------------------- before
log("snapshot: before");
const before = {
  app: (await appMetrics()).body,
  chat: (await chatMetrics()).body,
  pg: await pgSnapshot(),
  scheduler: await schedulerHealth(),
};
writeFileSync(join(DIR, "app-metrics-before.json"), JSON.stringify(before.app, null, 2));
writeFileSync(join(DIR, "chat-before.json"), JSON.stringify(before.chat, null, 2));
writeFileSync(join(DIR, "pg-before.json"), JSON.stringify(before.pg, null, 2));
const promBefore = await prometheusRender();
writeFileSync(join(DIR, "prometheus-before.txt"), promBefore.text);

// ---------------------------------------------------------------- k6 run
const k6Env = {
  ...process.env,
  BASE,
  TARGET_CONFIRM: "sandbox-preview",
  DB_FINGERPRINT: fingerprint,
  METRICS_TOKEN,
  RUN_ID,
  FIXTURES: "/home/z/my-project/tests/performance/fixtures/fixtures.json",
  ...knobs,
};
if (PSP_WEBHOOK_SECRET && !k6Env.WEBHOOK_SECRET) k6Env.WEBHOOK_SECRET = PSP_WEBHOOK_SECRET;
const scenarioFile = join("tests/performance", "scenarios", `${scenario}.js`);
if (!existsSync(scenarioFile)) {
  console.error(`scenario file not found: ${scenarioFile}`);
  process.exit(1);
}
writeFileSync(join(DIR, "config-used.json"), JSON.stringify({ scenario, runId: RUN_ID, base: BASE, dbFingerprint: fingerprint, knobs, k6EnvKeys: Object.keys(k6Env).sort(), startedAt: new Date().toISOString(), flashStock: FLASH_STOCK }, null, 2));

log(`launching k6: ${scenarioFile} knobs=${JSON.stringify(knobs)}`);
const k6 = spawn("k6", ["run", scenarioFile, "--summary-export", join(DIR, "k6-summary.json")], {
  env: k6Env,
  stdio: ["ignore", "pipe", "pipe"],
});
const k6Log = [];
k6.stdout.on("data", (d) => {
  const s = String(d);
  k6Log.push(s);
  process.stdout.write(`[k6] ${s}`);
});
k6.stderr.on("data", (d) => {
  const s = String(d);
  k6Log.push(s);
  process.stderr.write(`[k6!] ${s}`);
});
appendFileSync(join(DIR, "k6-output.log"), k6Log.join(""));

// in-run monitor: metrics trend (10s), generator self-load (5s), scheduler (15s)
const trend = [];
const genLoad = [];
const schedulerTrend = [];
let monitoring = true;
const monitor = (async () => {
  while (monitoring) {
    try {
      const m = await appMetrics();
      const d = m.body?.data ?? m.body ?? {};
      trend.push({
        ts: new Date().toISOString(),
        requests: d.totals?.requests,
        errors: d.totals?.errors,
        errorRate: d.totals?.errorRate,
        lagP95: d.eventLoopLag?.p95Ms,
        rssMb: d.process?.rssMb,
        fd: d.process?.fdCount,
        inflightNow: d.inFlight?.now,
      });
    } catch {}
    try {
      const loadavg = readFileSync("/proc/loadavg", "utf8").trim();
      let k6cpu = null;
      try {
        const ps = execFileSync("ps", ["-p", String(k6.pid), "-o", "%cpu,rss,etime", "--no-headers"], { stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
        k6cpu = ps;
      } catch {}
      genLoad.push({ ts: new Date().toISOString(), loadavg, k6: k6cpu });
    } catch {}
    await new Promise((r) => setTimeout(r, 5000));
  }
})();
const schedMonitor = (async () => {
  while (monitoring) {
    try {
      schedulerTrend.push({ ts: new Date().toISOString(), ...(await schedulerHealth()) });
    } catch {}
    await new Promise((r) => setTimeout(r, 15000));
  }
})();

// fault injection (recovery scenario): kill the preview next-server mid-run
let fault = null;
if (knobs.FAULT_AFTER) {
  const afterMs = Number(knobs.FAULT_AFTER) * 1000;
  log(`fault injection armed: killing preview process in ${knobs.FAULT_AFTER}s`);
  setTimeout(() => {
    try {
      const pid = execFileSync("bash", ["-c", "ss -tlnp 2>/dev/null | grep ':3000' | grep -oE 'pid=[0-9]+' | head -1 | cut -d= -f2"]).toString().trim();
      if (pid) {
        process.kill(Number(pid), "SIGKILL");
        fault = { killedAt: new Date().toISOString(), pid };
        log(`FAULT INJECTED — killed preview pid ${pid} (supervisor should restart it within ~10-15s)`);
      } else {
        fault = { error: "preview pid not found" };
        log("FAULT INJECTION FAILED — pid not found");
      }
    } catch (e) {
      fault = { error: String(e) };
    }
  }, afterMs);
}

const k6Exit = await new Promise((resolve) => k6.on("exit", (code, signal) => resolve({ code, signal })));
monitoring = false;
await Promise.race([monitor, new Promise((r) => setTimeout(r, 8000))]);
await Promise.race([schedMonitor, new Promise((r) => setTimeout(r, 2000))]);
log(`k6 exited: code=${k6Exit.code} signal=${k6Exit.signal}`);
appendFileSync(join(DIR, "k6-output.log"), k6Log.join(""));

// recovery timing (fault case): when did /api/health answer 200 again?
let recovery = null;
if (fault && fault.killedAt) {
  const t0 = Date.now();
  for (let i = 0; i < 60; i++) {
    const h = await fetchJson(`${BASE}/api/health/live`).catch(() => ({ status: 0 }));
    if (h.status === 200) {
      recovery = { detectedAfterMs: Date.now() - t0, at: new Date().toISOString() };
      break;
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
}

// ---------------------------------------------------------------- after
log("snapshot: after");
const after = {
  app: (await appMetrics()).body,
  chat: (await chatMetrics()).body,
  pg: await pgSnapshot(),
  scheduler: await schedulerHealth(),
};
writeFileSync(join(DIR, "app-metrics-after.json"), JSON.stringify(after.app, null, 2));
writeFileSync(join(DIR, "chat-after.json"), JSON.stringify(after.chat, null, 2));
writeFileSync(join(DIR, "pg-after.json"), JSON.stringify(after.pg, null, 2));
writeFileSync(join(DIR, "metrics-trend.json"), JSON.stringify(trend, null, 2));
writeFileSync(join(DIR, "generator-load.json"), JSON.stringify(genLoad, null, 2));
writeFileSync(join(DIR, "scheduler.json"), JSON.stringify({ trend: schedulerTrend, fault, recovery }, null, 2));

// ---------------------------------------------------------------- integrity
log("integrity verification (DB-side)");
let integrityExit = 0;
try {
  const intEnv = { ...process.env, RUN_ID, FLASH_STOCK, OUT: join(DIR, "integrity.json") };
  execFileSync("bun", ["tests/performance/fixtures/verify.ts"], { env: intEnv, stdio: ["ignore", "pipe", "pipe"] });
} catch (e) {
  integrityExit = 1;
  writeFileSync(join(DIR, "integrity-failure.log"), String(e.stdout ?? e));
}

// ---------------------------------------------------------------- alerts
log("alert evaluation");
try {
  const alertEnv = { ...process.env, SNAP: join(DIR, "app-metrics-after.json"), CHAT: join(DIR, "chat-after.json"), OUT: join(DIR, "alerts.json") };
  execFileSync("bun", ["tests/performance/alerts/eval-alerts.ts"], { env: alertEnv, stdio: ["ignore", "pipe", "pipe"] });
} catch (e) {
  writeFileSync(join(DIR, "alerts-failure.log"), String(e.stdout ?? e));
}

// ---------------------------------------------------------------- report
function k6Summary() {
  try {
    return JSON.parse(readFileSync(join(DIR, "k6-summary.json"), "utf8"));
  } catch {
    return null;
  }
}
const ks = k6Summary();
const m = ks?.metrics ?? {};
const val = (name, field) => m?.[name]?.values?.[field] ?? m?.[name]?.[field];
const reqTotals = (a, b) => (b?.totals?.requests ?? 0) - (a?.totals?.requests ?? 0);
const errTotals = (a, b) => (b?.totals?.errors ?? 0) - (a?.totals?.errors ?? 0);

const config = { startedAt: new Date().toISOString() };
const report = `# Run Report — ${scenario} (${RUN_ID})

- Target: ${BASE} (sandbox-preview, dbFingerprint ${fingerprint})
- Started: ${config.startedAt} · Ended: ${new Date().toISOString()}
- Knobs: ${JSON.stringify(knobs)}
- k6 exit: code=${k6Exit.code} signal=${k6Exit.signal}

## Traffic (k6 summary)
- iterations: ${val("iterations", "count") ?? "-"}
- http_reqs: ${val("http_reqs", "count") ?? "-"}
- http_req_duration p50/p95/p99: ${val("http_req_duration", "p(50)") ?? "-"} / ${val("http_req_duration", "p(95)") ?? "-"} / ${val("http_req_duration", "p(99)") ?? "-"} ms
- http_req_failed rate: ${val("http_req_failed", "rate") ?? "-"}
- checkout p95/p99: ${val("funnel_checkout_ms", "p(95)") ?? "-"} / ${val("funnel_checkout_ms", "p(99)") ?? "-"} ms
- paid_orders: ${val("paid_orders_total", "count") ?? "-"} · checkouts: ${val("checkout_create_total", "count") ?? "-"}
- journeys completed: ${val("journey_total{outcome:completed}", "count") ?? "-"}

## App metrics delta (before → after)
- requests: ${before.app?.data?.totals?.requests ?? 0} → ${after.app?.data?.totals?.requests ?? 0} (+${reqTotals(before.app?.data, after.app?.data)})
- errors: ${before.app?.data?.totals?.errors ?? 0} → ${after.app?.data?.totals?.errors ?? 0} (+${errTotals(before.app?.data, after.app?.data)})
- event-loop lag p95: ${before.app?.data?.eventLoopLag?.p95Ms ?? "-"} → ${after.app?.data?.eventLoopLag?.p95Ms ?? "-"} ms
- rss: ${before.app?.data?.process?.rssMb ?? "-"} → ${after.app?.data?.process?.rssMb ?? "-"} MB (trend 60s: ${after.app?.data?.memoryTrend?.rssDeltaMb60s ?? "-"} MB)
- fd: ${before.app?.data?.process?.fdCount ?? "-"} → ${after.app?.data?.process?.fdCount ?? "-"}

## Database (pg before → after)
- statements calls: ${before.pg.statementsTotals?.calls ?? 0} → ${after.pg.statementsTotals?.calls ?? 0}
- lock waits: ${before.pg.lockWaits} → ${after.pg.lockWaits}
- activity states after: ${JSON.stringify(after.pg.activity)}

## Generator self-load (rule 15 evidence)
- samples: ${genLoad.length}; last k6 cpu/rss: ${(genLoad[genLoad.length - 1] ?? {}).k6 ?? "-"}; loadavg last: ${(genLoad[genLoad.length - 1] ?? {}).loadavg ?? "-"}

## Scheduler / chat hub
- scheduler verdicts during run: ${schedulerTrend.filter((s) => s.status === 200).length}/${schedulerTrend.length} healthy
- chat hub broadcasts: ${before.chat?.data?.relay?.broadcasts ?? 0} → ${after.chat?.data?.relay?.broadcasts ?? 0}; connected now: ${after.chat?.data?.sockets?.connectedNow ?? 0}
- fault: ${fault ? JSON.stringify(fault) : "none"} · recovery: ${recovery ? JSON.stringify(recovery) : "n/a"}

## Integrity & alerts
- integrity: ${integrityExit === 0 ? "PASS (see integrity.json)" : "FAIL (see integrity.json / integrity-failure.log)"}
- alerts: see alerts.json
`;
writeFileSync(join(DIR, "run-report.md"), report);

log(`DONE — evidence in ${DIR}`);
await db.$disconnect();
process.exit(k6Exit.code === 0 && integrityExit === 0 ? 0 : 1);
