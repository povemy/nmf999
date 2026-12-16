/**
 * metrics-prometheus.ts — Prometheus text-exposition renderer for the
 * first-party LT metrics snapshot (Part 3 observability, 2026-12-16).
 *
 * WHY: the sandbox has NO Prometheus/Grafana server (verified — introducing
 * one would violate the programme's own "no duplicate monitoring platforms
 * without a measurable reason" rule). But the existing token-gated /api/metrics
 * JSON is the real telemetry source; rendering the SAME snapshot in the
 * Prometheus exposition format makes the system scrape-ready for the day a
 * scraper exists, with zero new services and zero duplicated state.
 *
 * DESIGN RULES (inherited from lib/metrics.ts):
 *   - The renderer is a PURE function of the snapshot — no extra sampling,
 *     no side effects, no new cardinality beyond what the bounded registry
 *     already holds (≤200 route patterns, top-30 dbAgg, ≤100 events).
 *   - Label values are escaped per the Prometheus data model (backslash,
 *     quote, newline). No PII, no SQL text, no query params exist in the
 *     snapshot by construction, so none can leak through.
 *   - Counters are process-lifetime values (the registry resets on process
 *     restart — a scraper must handle counter resets, standard behaviour).
 *   - Never throws: any rendering failure returns a single up=0 line so a
 *     scrape can never 500 the endpoint.
 */

const HELP_PREFIX = "nomofee";

/** Escape a label value per the Prometheus text data model. */
function esc(v: string): string {
  return v.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}

function line(name: string, value: number, labels?: Record<string, string>): string {
  if (labels && Object.keys(labels).length > 0) {
    const inner = Object.entries(labels).map(([k, v]) => `${k}="${esc(v)}"`).join(",");
    return `${name}{${inner}} ${Number.isFinite(value) ? value : 0}`;
  }
  return `${name} ${Number.isFinite(value) ? value : 0}`;
}

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function obj(v: unknown): Record<string, any> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, any>) : null;
}

function arr(v: unknown): any[] {
  return Array.isArray(v) ? v : [];
}

/** Render the /api/metrics JSON snapshot as Prometheus exposition text. */
export function renderPrometheus(snap: Record<string, unknown>): string {
  try {
    return renderInner(snap);
  } catch {
    // A telemetry renderer must never break the telemetry endpoint.
    return `${HELP_PREFIX}_metrics_up 0\n`;
  }
}

function renderInner(snap: Record<string, unknown>): string {
  const out: string[] = [];
  const g = (n: string, v: number, labels?: Record<string, string>) => out.push(line(`${HELP_PREFIX}_${n}`, v, labels));

  const process = obj(snap.process);
  const lag = obj(snap.eventLoopLag);
  const totals = obj(snap.totals);
  const inFlight = obj(snap.inFlight);
  const prisma = obj(snap.prismaMetrics);
  const memTrend = obj(snap.memoryTrend);

  g("up", 1);
  g("uptime_seconds", num(process?.uptimeSec ?? snap.uptimeSec));
  if (process) {
    g("process_rss_mb", num(process.rssMb));
    g("process_heap_used_mb", num(process.heapUsedMb));
    g("process_heap_total_mb", num(process.heapTotalMb));
    g("process_fd_count", num(process.fdCount));
    g("process_fd_limit", num(process.fdLimit));
  }
  if (lag) {
    g("eventloop_lag_ms", num(lag.lastMs), { stat: "last" });
    g("eventloop_lag_ms", num(lag.p95Ms), { stat: "p95" });
    g("eventloop_lag_ms", num(lag.maxMs), { stat: "max" });
  }
  if (memTrend) {
    g("memory_rss_delta_60s_mb", num(memTrend.rssDeltaMb60s));
  }
  if (totals) {
    out.push(`# TYPE ${HELP_PREFIX}_http_requests_total counter`);
    g("http_requests_total", num(totals.requests));
    out.push(`# TYPE ${HELP_PREFIX}_http_errors_total counter`);
    g("http_errors_total", num(totals.errors));
    g("http_error_rate_pct", num(totals.errorRate));
  }
  if (inFlight) {
    g("inflight", num(inFlight.now), { stat: "now" });
    g("inflight", num(inFlight.max), { stat: "max" });
  }

  // ---- per-route series (bounded by the registry's 200-pattern cap) --------
  const routes = arr(snap.routes);
  if (routes.length > 0) {
    out.push(`# TYPE ${HELP_PREFIX}_route_requests_total counter`);
    for (const r of routes) {
      const route = str(r.label);
      if (!route) continue;
      const byStatus = obj(r.byStatus);
      if (byStatus) {
        for (const [status, count] of Object.entries(byStatus)) {
          g("route_requests_total", num(count), { route, status });
        }
      }
    }
    for (const r of routes) {
      const route = str(r.label);
      if (!route) continue;
      for (const stat of ["avgMs", "minMs", "maxMs", "p50", "p90", "p95", "p99"] as const) {
        g("route_latency_ms", num(r[stat]), { route, stat: stat.replace(/Ms$/, "").toLowerCase() });
      }
      g("route_errors_total", num(r.errors), { route });
      g("route_inflight", num(r.inFlight), { route, stat: "now" });
      g("route_inflight", num(r.maxInFlight), { route, stat: "max" });
      g("route_db_count_total", num(r.dbCountTotal), { route });
      g("route_db_ms_total", num(r.dbMsTotal), { route });
    }
  }

  // ---- business event counters --------------------------------------------
  const events = arr(snap.events);
  if (events.length > 0) {
    out.push(`# TYPE ${HELP_PREFIX}_event_total counter`);
    for (const e of events) {
      const key = str(e.key);
      if (!key) continue;
      g("event_total", num(e.count), { event: key });
    }
  }

  // ---- prisma-observed db aggregates (top-30, pre-bounded) ------------------
  const db = obj(snap.db);
  const aggs = arr(db?.aggregates);
  if (aggs.length > 0) {
    out.push(`# TYPE ${HELP_PREFIX}_db_query_total counter`);
    for (const a of aggs) {
      const op = str(a.key);
      if (!op) continue;
      g("db_query_total", num(a.count), { op });
      g("db_query_duration_ms", num(a.avgMs), { op, stat: "avg" });
      g("db_query_duration_ms", num(a.maxMs), { op, stat: "max" });
    }
  }

  // ---- prisma pool gauges --------------------------------------------------
  if (prisma && prisma.available === true) {
    const pool = obj(prisma.pool);
    if (pool) {
      for (const [kind, v] of Object.entries(pool)) {
        g("prisma_pool", num(v), { kind });
      }
    }
    g("prisma_query_wait_ms", num(prisma.waitP95Ms), { stat: "p95" });
    g("prisma_query_wait_ms", num(prisma.waitMaxMs), { stat: "max" });
  }

  return out.join("\n") + "\n";
}
