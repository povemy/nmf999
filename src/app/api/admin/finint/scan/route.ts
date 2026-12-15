import { NextRequest } from "next/server";
import { handle, ok, ApiError } from "@/lib/api";
import { requireCap } from "@/lib/auth";
import { rateLimit } from "@/lib/ratelimit";
import { runWatchdogScan } from "@/lib/finint/watchdog";
import type { FinintScanData } from "@/lib/types/api-contract";

export const dynamic = "force-dynamic";

// ============================================================================
// POST /api/admin/finint/scan — manual full watchdog scan (spec §3.1
// "Manual — POST /api/admin/finint/scan, cap finance.integrity").
// ----------------------------------------------------------------------------
// Runs the SAME single-flight, DB-guarded scan the scheduled rail uses
// (trigger:"manual" — recorded in the scan's audit trail). A concurrent
// in-flight scan returns a skipped result (HTTP 200, never a failure).
// Rate-limited: a manual scan is a full pillar sweep — the UI offers it for
// investigation, not as a hammer (the scheduled rail owns the cadence).
// ============================================================================
export const POST = handle(async (req: NextRequest) => {
  const rl = rateLimit(req, { limit: 4, windowMs: 60000 });
  if (!rl.ok) throw new ApiError(429, "RATE_LIMITED", "Manual scan rate limit — the scheduled rail owns the cadence", { retryAfterSec: rl.retryAfterSec }, { "Retry-After": String(rl.retryAfterSec) });

  const admin = await requireCap("finance.integrity");

  const scan = await runWatchdogScan({ trigger: "manual" });

  const payload: FinintScanData = {
    scanId: scan.scanId,
    skipped: scan.skipped ?? null,
    findingsNew: scan.findingsNew,
    findingsOpen: scan.findingsOpen,
    containmentsCreated: scan.containmentsCreated,
    escalated: scan.escalated,
    durationMs: scan.durationMs,
    degraded: scan.degraded,
    checks: scan.outcomes.map((o) => ({
      check: o.check,
      pillar: o.pillar,
      findings: o.findings.length,
      examined: o.examined ?? null,
      errored: !!o.errored,
      durationMs: o.durationMs ?? null,
    })),
  };
  // admin ref captured for the audit trail parity check (requireCap above);
  // manual scans are recorded by the FinScan row itself (trigger:"manual" +
  // resultJson) — no separate AdminAuditLog row needed for a read-only sweep.
  void admin;
  return ok(payload);
});
