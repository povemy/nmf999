import { db } from "@/lib/db";
import { handle, ok, fail } from "@/lib/api";
import { toJson } from "@/lib/json";
import { assertCronAuth } from "@/lib/cron-auth";
import { recordEvent } from "@/lib/metrics";
import { checkLive, checkReady, type HealthCheck } from "@/lib/obs/health";
import { logStructured } from "@/lib/obs/log";
import type { HealthWatchData } from "@/lib/types/api-contract";

export const dynamic = "force-dynamic";

// ============================================================================
// GET/POST /api/cron/health-watch — health-watch cron tick (G4.6 observability).
// ----------------------------------------------------------------------------
// WHY: /api/health/live and /api/health/ready exist but nothing RECURRING
// observed them — a degraded process or a wedged DB was only visible if a
// human happened to curl the probes. This rail runs BOTH checks on the
// scheduler cadence (mini-services/expiry-scheduler, 30 s default — the
// "health" Kind), writes a durable Setting marker and records a business-event
// outcome, so /api/health/scheduler auto-lists it and /api/metrics counts it.
//
// The check logic lives ONCE in src/lib/obs/health.ts (checkLive/checkReady)
// and is shared with the two health routes — this file only orchestrates.
//
// AUTH: identical posture to every other cron rail (assertCronAuth —
// fail-closed 503 CRON_NOT_CONFIGURED in production without CRON_SECRET;
// timing-safe x-cron-secret header when configured; dev-open in plain dev).
//
// CONTRACT: HTTP 200 {data:{live,ready,checkedAt}} even when a check reports
// not-ok (failures ride INSIDE the payload, exactly like expiry-sweep returns
// 200 with failures>0) — the scheduler's TICK_FAILED machinery keys on HTTP
// status, while outcome-based alerting reads live/ready. Never throws: an
// unexpected failure (e.g. the durable marker write) is caught and returned
// as a sanitized 500 envelope.
// ============================================================================

const SETTING_KEY = "cron.health_watch.last";

function checkThrew(where: string, e: unknown): HealthCheck {
  return { ok: false, ms: 0, detail: `${where} check threw: ${e instanceof Error ? e.message : String(e)}`.slice(0, 200) };
}

async function runHealthWatch(req: Request) {
  const auth = assertCronAuth(req); // fail-closed identical to the other rails
  // Guard rails: the helpers never throw by contract — these .catch guards
  // turn an unexpected throw into a not-ok verdict with detail instead of a 500.
  const [live, ready] = await Promise.all([
    checkLive().catch((e) => checkThrew("live", e)),
    checkReady().catch((e) => checkThrew("ready", e)),
  ]);
  const allOk = live.ok && ready.ok;
  const checkedAt = new Date().toISOString();

  // Durable observability — survives restarts, auto-listed by
  // /api/health/scheduler (unlisted cron.* rails are always reported).
  // Mechanism mirrors cron.expiry_sweep.last exactly (upsert + toJson,
  // ISO timestamp inside the outcome, description on create).
  const outcome = { live, ready, checkedAt, auth: auth.mode };
  try {
    await db.setting.upsert({
      where: { key: SETTING_KEY },
      create: { key: SETTING_KEY, valueJson: toJson(outcome), description: "Last health-watch outcome (G4.6 observability)" },
      update: { valueJson: toJson(outcome) },
    });
  } catch (e) {
    logStructured("error", "cron_health_watch_failed", { step: "setting-marker", error: e });
    recordEvent("cron.health_watch", "ran-with-failures");
    return fail(500, "HEALTH_WATCH_FAILED", "health-watch tick failed before recording its marker", { live, ready });
  }

  // P2.3-7 convention (monitoring honesty): outcome counters on /api/metrics
  // — "ran|ran-with-failures" strings match the other cron events' vocabulary.
  recordEvent("cron.health_watch", allOk ? "ran" : "ran-with-failures");

  const payload: HealthWatchData = { live, ready, checkedAt };
  return ok(payload);
}

// The scheduler mini-service ticks with POST (its tick() machinery is
// POST-based for every rail); GET serves direct ops/curl invocation. Both
// run the identical orchestration above.
export const GET = handle(runHealthWatch);
export const POST = handle(runHealthWatch);
