// ============================================================================
// HEALTH CHECK HELPERS (G4.6 observability) — the ONE place where the
// liveness sample and the readiness probe live.
// ----------------------------------------------------------------------------
// /api/health/live, /api/health/ready and /api/cron/health-watch all call
// these helpers so the probe logic exists exactly once (the routes keep
// their own response envelopes / status codes byte-compatible).
// Import-safe: app-side only (imports @/lib/db + @/lib/metrics) — the
// mini-services never import this module.
// ============================================================================

import fs from "fs";
import { db } from "@/lib/db";
import { lagP95 } from "@/lib/metrics";

export type HealthCheck = { ok: boolean; ms: number; detail?: string };

/** Process-only liveness sample (NO database access by design — mirrors the
 *  numbers /api/health/live reports). fdCount is -1 when unreadable. */
export type LiveSample = {
  uptimeSec: number;
  eventLoopLagP95Ms: number;
  rssMb: number;
  heapUsedMb: number;
  fdCount: number;
};

export function sampleLive(): LiveSample {
  const mem = process.memoryUsage();
  let fd = 0;
  try {
    fd = fs.readdirSync("/proc/self/fd").length;
  } catch {
    fd = -1;
  }
  return {
    uptimeSec: Math.round(process.uptime()),
    eventLoopLagP95Ms: lagP95(),
    rssMb: Math.round((mem.rss / 1048576) * 10) / 10,
    heapUsedMb: Math.round((mem.heapUsed / 1048576) * 10) / 10,
    fdCount: fd,
  };
}

// Liveness guardrails (deliberately generous — this is a watchdog against a
// catastrophically degraded process, not a tuned performance alarm):
const LIVE_LAG_P95_MS = 1_000; // ≥1s p95 event-loop lag = degraded
const LIVE_RSS_MB = 4_096; // ≥4 GB RSS = runaway memory
const LIVE_FD_FRACTION = 0.8; // ≥80% of the process fd limit = fd leak
const LIVE_FD_ABS = 4_096; // fallback ceiling when the limit is unreadable

function readFdLimit(): number {
  try {
    const lim = fs.readFileSync("/proc/self/limits", "utf8");
    const m = lim.match(/Max open files\s+(\d+)/);
    return m ? parseInt(m[1], 10) : 0;
  } catch {
    return 0;
  }
}

/** Liveness verdict for the health-watch cron rail: process-only checks
 *  (lagP95 + rss + fd count). Never throws — an unexpected throw is a
 *  not-ok result with a sanitized detail string. */
export async function checkLive(): Promise<HealthCheck> {
  const t0 = performance.now();
  try {
    const s = sampleLive();
    const problems: string[] = [];
    if (s.eventLoopLagP95Ms > LIVE_LAG_P95_MS) {
      problems.push(`eventLoopLagP95Ms=${s.eventLoopLagP95Ms} > ${LIVE_LAG_P95_MS}`);
    }
    if (s.rssMb > LIVE_RSS_MB) problems.push(`rssMb=${s.rssMb} > ${LIVE_RSS_MB}`);
    if (s.fdCount >= 0) {
      const limit = readFdLimit();
      const ceiling = limit > 0 ? Math.floor(limit * LIVE_FD_FRACTION) : LIVE_FD_ABS;
      if (s.fdCount > ceiling) problems.push(`fdCount=${s.fdCount} > ${ceiling}`);
    }
    return {
      ok: problems.length === 0,
      ms: Math.round((performance.now() - t0) * 10) / 10,
      ...(problems.length ? { detail: problems.join("; ").slice(0, 200) } : {}),
    };
  } catch (e) {
    return {
      ok: false,
      ms: Math.round((performance.now() - t0) * 10) / 10,
      detail: `live check failed: ${e instanceof Error ? e.message : "unknown error"}`.slice(0, 200),
    };
  }
}

const READY_TIMEOUT_MS = 1_200; // same bound as /api/health/ready

/** Readiness verdict for the health-watch cron rail: ONE lightweight query
 *  (SELECT 1) raced against a 1.2s timeout — identical to /api/health/ready.
 *  Never throws; failures land in `detail` (sanitized to 200 chars). */
export async function checkReady(): Promise<HealthCheck> {
  const t0 = performance.now();
  try {
    await Promise.race([
      db.$queryRaw`SELECT 1`,
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error("READY_TIMEOUT")), READY_TIMEOUT_MS)),
    ]);
    return { ok: true, ms: Math.round((performance.now() - t0) * 10) / 10 };
  } catch (e) {
    return {
      ok: false,
      ms: Math.round((performance.now() - t0) * 10) / 10,
      detail: (e instanceof Error ? e.message : String(e)).slice(0, 200),
    };
  }
}
