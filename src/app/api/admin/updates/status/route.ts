import { NextRequest } from "next/server";
import { handle, ok } from "@/lib/api";
import { requireAdmin } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limit";
import { reapStalledDeployment, readDeploymentState, toApiJobState, historyFromState } from "@/lib/update-center/state";
import { persistDeploymentEntry } from "@/lib/update-center/durable-history";
import { readJobLog } from "@/lib/update-center/deploy";
import type { UpdateJobState } from "@/lib/types/api-contract";

export const dynamic = "force-dynamic";

// GET /api/admin/updates/status — live deployment job (null when idle).
// Reads the deployment-root state file (written by the detached runner,
// survives app restarts and browser refreshes). Every admin role may watch
// progress (task §7). Includes a short sanitized log tail for the compact
// terminal panel; the full log is at /api/admin/updates/logs.
//
// STALLED-DEPLOYMENT REAPER (2026-12-30): a job whose runner died before
// starting (e.g. the old setsid-only wrapper on macOS) left a non-terminal
// state that wedged this endpoint's consumer (the "Deployment in progress"
// banner) and refused every new install with 409 DEPLOYMENT_ACTIVE. The
// poll itself now reaps such jobs (no progress for DEPLOYMENT_STALE_MS →
// force-failed + lock released), so any open Update Center self-heals
// within one poll cycle — no manual state-file surgery.
export const GET = handle(async (req: NextRequest) => {
  rateLimit(req, "uc-status", 240);
  await requireAdmin();
  const reaped = reapStalledDeployment();
  if (reaped) {
    // Fire-and-forget durable row (same contract as the runner's own
    // terminal write; a DB hiccup must not undo the state flip).
    void persistDeploymentEntry(historyFromState(reaped), "reaper-auto").catch(() => undefined);
  }
  const state = readDeploymentState();
  if (!state) return ok<UpdateJobState | null>(null);
  const log = readJobLog(state.jobId, 80);
  return ok(toApiJobState(state, log?.lines ?? []));
});
