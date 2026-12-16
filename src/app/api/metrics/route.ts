// GET /api/metrics — LT load-test telemetry (token-gated, fail-closed).
// User rule #4: bounded, no secrets/PII/SQL params; /api/metrics traffic is
// EXCLUDED from the counters themselves (EXCLUDED_LABELS in lib/metrics).
// Requires header: X-Metrics-Token: <METRICS_TOKEN from .env>. 503 if unset,
// 401 on mismatch — never open by default.
// Phase 2.4 (P2.4 cleanup §5.3): the token check is now CONSTANT-TIME
// (digest + timingSafeEqual, same posture as cron-auth) — it was a plain
// `!==` on the raw secret, a textbook timing oracle.
//
// PART 3 (2026-12-16): format negotiation —
//   GET /api/metrics                      → JSON  (default, unchanged contract)
//   GET /api/metrics?format=prometheus    → Prometheus text exposition v0.0.4
//   (or Accept: text/plain with any "version=" parameter)
// The Prometheus render is a PURE function of the SAME snapshot (see
// lib/metrics-prometheus.ts) — no second registry, no new sampling, no new
// cardinality. This makes the existing first-party telemetry scrape-ready for
// a future Prometheus/ Grafana WITHOUT introducing one into the sandbox now
// (the programme rule: no duplicate monitoring platforms without measurable
// reason — none exists here; see the Part 3 report's observability section).
import { snapshot } from "@/lib/metrics";
import { renderPrometheus } from "@/lib/metrics-prometheus";
import { db } from "@/lib/db";
import { safeEqual } from "@/lib/secretbox";
import type { MetricsData } from "@/lib/types/api-contract";

export const dynamic = "force-dynamic";

const PROMETHEUS_CT = "text/plain; version=0.0.4; charset=utf-8";

function wantsPrometheus(req: Request): boolean {
  const url = new URL(req.url);
  if (url.searchParams.get("format") === "prometheus") return true;
  const accept = req.headers.get("accept") ?? "";
  return accept.startsWith("text/plain") && accept.includes("version=");
}

export async function GET(req: Request) {
  const expected = process.env.METRICS_TOKEN;
  if (!expected) {
    return Response.json({ error: { code: "METRICS_UNCONFIGURED", message: "METRICS_TOKEN is not set; metrics are disabled (fail-closed)" } }, { status: 503 });
  }
  const got = req.headers.get("x-metrics-token");
  if (!got || !safeEqual(got, expected)) {
    return Response.json({ error: { code: "UNAUTHORIZED", message: "Invalid or missing X-Metrics-Token" } }, { status: 401 });
  }
  // $metrics is a runtime-only Prisma extension on this generated client —
  // typed access via the structural cast; if unavailable, fail CLOSED (503)
  // rather than 500-ing the telemetry endpoint.
  const metricsClient = db as unknown as { $metrics?: { json(): Promise<unknown> } };
  if (typeof metricsClient.$metrics?.json !== "function") {
    return Response.json({ error: { code: "METRICS_UNAVAILABLE", message: "Prisma runtime metrics are not available on this client build (fail-closed)" } }, { status: 503 });
  }
  const snap = await snapshot(async () => metricsClient.$metrics!.json());

  if (wantsPrometheus(req)) {
    return new Response(renderPrometheus(snap), {
      headers: { "Content-Type": PROMETHEUS_CT, "Cache-Control": "no-store" },
    });
  }

  // snapshot() is statically typed as a loose Record<string, unknown>; its runtime registry shape matches MetricsData.
  const data = snap as unknown as MetricsData;
  return Response.json(
    { data },
    { headers: { "Cache-Control": "no-store" } },
  );
}
