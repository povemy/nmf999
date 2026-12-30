import { NextRequest } from "next/server";
import { handle, ok, ApiError, logActivity } from "@/lib/api";
import { requireCap } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limit";
import {
  DEPLOYMENT_STALLED_FLAG_MS,
  deploymentStalledFor,
  forceFailDeployment,
  historyFromState,
  readDeploymentState,
} from "@/lib/update-center/state";
import { persistDeploymentEntry } from "@/lib/update-center/durable-history";
import type { UpdateResetData } from "@/lib/types/api-contract";

export const dynamic = "force-dynamic";

// POST /api/admin/updates/reset — force-fail a STALLED deployment job.
// ----------------------------------------------------------------------------
// Companion to the automatic reaper (state.ts reapStalledDeployment, wired
// into the status poll + install route, 2026-12-30). This is the MANUAL
// escape hatch: an admin can clear a wedged job sooner than the auto-reap
// threshold, or in any state the poll cannot reach.
//
// Guards:
//   • session + system.update capability (same as install)
//   • terminal jobs are a no-op (the failure banner has its own acknowledge)
//   • a job that updated within DEPLOYMENT_STALLED_FLAG_MS is REFUSED — a
//     deployment that is actually progressing must never be reset from under
//     the runner (the runner keeps sole mutation rights while it is alive).
//
// Effect: state → failed (reason names the operator), history row appended,
// deployment lock released when it belongs to this job, durable DB row
// upserted. The UI's progress banner converts to the normal failure flow.
export const POST = handle(async (req: NextRequest) => {
  rateLimit(req, "uc-reset", 5);
  const admin = await requireCap("system.update");

  const state = readDeploymentState();
  if (!state) {
    return ok<UpdateResetData>({ reset: false, status: "none", jobId: null, reason: "No deployment state exists — nothing to reset." });
  }

  const quietFor = deploymentStalledFor(state);
  if (quietFor < DEPLOYMENT_STALLED_FLAG_MS) {
    throw new ApiError(
      409,
      "DEPLOYMENT_PROGRESSING",
      `Deployment ${state.jobId} updated ${Math.max(1, Math.round(quietFor / 1000))}s ago — it is still progressing. The reset only clears WEDGED jobs (no progress for at least ${Math.round(DEPLOYMENT_STALLED_FLAG_MS / 60_000)} minutes).`,
    );
  }

  const failed = forceFailDeployment(
    state,
    `manually reset by ${admin.email} — the job had shown no progress since ${state.updatedAt ?? state.startedAt ?? "unknown"}`,
  );

  await persistDeploymentEntry(historyFromState(failed), "reaper-manual").catch(() => undefined);

  await logActivity({
    actorType: "admin",
    actorId: admin.id,
    actorLabel: admin.email,
    action: "admin.update.deployment_reset",
    entityType: "deployment",
    entityId: failed.jobId,
    meta: { jobId: failed.jobId, previousStatus: state.status, failureStage: failed.failureStage ?? null },
  }).catch(() => undefined);

  return ok<UpdateResetData>({ reset: true, status: failed.status, jobId: failed.jobId, reason: failed.failureReason });
});
