import { db } from "@/lib/db";
import { handle, ok, fail } from "@/lib/api";
import { toJson } from "@/lib/json";
import { assertCronAuth } from "@/lib/cron-auth";
import { recordEvent } from "@/lib/metrics";
import { logStructured } from "@/lib/obs/log";
import { runWatchdogScan, watchdogConfig, type ScanResult } from "@/lib/finint/watchdog";

export const dynamic = "force-dynamic";

// ============================================================================
// GET/POST /api/cron/finint-watch — FINANCIAL INTEGRITY WATCHDOG scheduled rail
// (finint spec §6 "scheduled checks" + §11 "no full-DB sweeps every few
// seconds").
// ----------------------------------------------------------------------------
// The scheduler (mini-services/expiry-scheduler) ticks every ~30 s; THIS route
// self-throttles to the configured watchdog interval (finint.scan_interval_ms,
// default 5 min) keyed on the last COMPLETED SCHEDULED scan:
//
//   • disabled (finint.enabled=false) → durable marker, HTTP 200 {skipped}.
//   • a scheduled scan completed < intervalMs ago → skip (marker records why).
//   • a scan of ANY trigger is genuinely running → runWatchdogScan returns a
//     skipped result (process single-flight + DB-level guard) — surfaced, not
//     treated as a failure.
//   • otherwise → runWatchdogScan({trigger:"scheduled"}) — full pillar sweep,
//     findings dedup, auto-containment policy, escalation sweep.
//
// CONTRACT (mirrors health-watch): HTTP 200 with the verdict INSIDE the
// payload even when the scan reports open findings (the scheduler's
// TICK_FAILED machinery keys on HTTP status; the FININT_CRITICAL alert reads
// openCritical from the outcome body). Only a genuine orchestration failure
// before the marker write is a sanitized 500.
//
// AUTH: identical posture to every other rail (assertCronAuth — fail-closed
// 503 CRON_NOT_CONFIGURED in production without CRON_SECRET; timing-safe
// x-cron-secret when configured; dev-open in plain dev).
// ============================================================================

const SETTING_KEY = "cron.finint_watch.last";

/** The payload shape the scheduler + /api/health/scheduler consume. */
export interface FinintWatchData {
  skipped?: "disabled" | "interval" | string | null;
  scanId?: string;
  findingsNew?: number;
  findingsOpen?: number;
  openCritical?: number;
  errored?: boolean;
  degraded?: boolean;
  containmentsCreated?: number;
  escalated?: number;
  durationMs?: number;
  intervalMs: number;
  checkedAt: string;
}

async function runFinintWatch(req: Request) {
  const auth = assertCronAuth(req); // fail-closed identical to the other rails
  const checkedAt = new Date().toISOString();

  const cfg = await watchdogConfig();

  // ---- Disabled: record + exit (never silently green — the marker carries
  // skipped:"disabled" and the health model reports NOT_CONFIGURED).
  if (!cfg.enabled) {
    const outcome: FinintWatchData = { skipped: "disabled", intervalMs: cfg.intervalMs, checkedAt };
    try {
      await db.setting.upsert({
        where: { key: SETTING_KEY },
        create: { key: SETTING_KEY, valueJson: toJson(outcome), description: "Last financial-integrity watchdog tick" },
        update: { valueJson: toJson(outcome) },
      });
    } catch {
      /* marker is best-effort — the disable state itself is the answer */
    }
    recordEvent("cron.finint_watch", "ran-disabled");
    return ok(outcome);
  }

  // ---- Self-throttle on the last completed SCHEDULED scan (§11: the 30 s
  // scheduler cadence must not become a 30 s scan cadence). Keyed on the
  // SCHEDULED trigger specifically — event/manual scans prove the engine but
  // never satisfy the scheduled-rail liveness the health model demands.
  const lastScheduled = await db.finScan.findFirst({
    where: { status: "completed", trigger: "scheduled" },
    orderBy: { startedAt: "desc" },
  });
  if (lastScheduled && Date.now() - lastScheduled.startedAt.getTime() < cfg.intervalMs) {
    const outcome: FinintWatchData = {
      skipped: "interval",
      scanId: lastScheduled.id,
      intervalMs: cfg.intervalMs,
      checkedAt,
    };
    try {
      await db.setting.upsert({
        where: { key: SETTING_KEY },
        create: { key: SETTING_KEY, valueJson: toJson(outcome), description: "Last financial-integrity watchdog tick" },
        update: { valueJson: toJson(outcome) },
      });
    } catch {
      /* best-effort marker */
    }
    recordEvent("cron.finint_watch", "ran-skipped");
    return ok(outcome);
  }

  // ---- Run the scan (single-flight process-wide AND DB-level).
  let scan: ScanResult;
  try {
    scan = await runWatchdogScan({ trigger: "scheduled" });
  } catch (e) {
    // A crashed scan is marked failed by runWatchdogScanInner / the next run's
    // stale sweep — record + sanitized 500 (never a fake pass).
    logStructured("error", "cron_finint_watch_failed", { step: "scan", error: e instanceof Error ? e.message : String(e) });
    recordEvent("cron.finint_watch", "ran-with-failures");
    return fail(500, "FININT_WATCH_FAILED", "financial-integrity watchdog scan failed — see finint scan errors", {
      checkedAt,
      intervalMs: cfg.intervalMs,
    });
  }

  // ---- Open critical count for the scheduler's FININT_CRITICAL alert.
  let openCritical = 0;
  try {
    openCritical = await db.finFinding.count({
      where: { status: { in: ["open", "escalated"] }, severity: "critical" },
    });
  } catch {
    /* counted next tick — never fail the tick for it */
  }

  const errored = scan.outcomes.some((o) => o.errored);
  const outcome: FinintWatchData = {
    skipped: scan.skipped ?? null,
    scanId: scan.scanId,
    findingsNew: scan.findingsNew,
    findingsOpen: scan.findingsOpen,
    openCritical,
    errored,
    degraded: scan.degraded,
    containmentsCreated: scan.containmentsCreated,
    escalated: scan.escalated,
    durationMs: scan.durationMs,
    intervalMs: cfg.intervalMs,
    checkedAt,
  };

  try {
    await db.setting.upsert({
      where: { key: SETTING_KEY },
      create: { key: SETTING_KEY, valueJson: toJson(outcome), description: "Last financial-integrity watchdog tick" },
      update: { valueJson: toJson(outcome) },
    });
  } catch (e) {
    logStructured("error", "cron_finint_watch_failed", { step: "setting-marker", error: e });
    recordEvent("cron.finint_watch", "ran-with-failures");
    return fail(500, "FININT_WATCH_FAILED", "watchdog tick failed before recording its marker", {
      scanId: scan.scanId,
      findingsOpen: scan.findingsOpen,
      openCritical,
    });
  }

  recordEvent("cron.finint_watch", errored ? "ran-with-failures" : "ran");
  return ok(outcome);
}

// POST is what the scheduler ticks; GET serves direct ops invocation. Both
// run the identical orchestration above.
export const GET = handle(runFinintWatch);
export const POST = handle(runFinintWatch);
