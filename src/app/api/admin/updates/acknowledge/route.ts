import { NextRequest } from "next/server";
import { handle, ok, ApiError, logActivity } from "@/lib/api";
import { requireCap } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limit";
import { readBody, reqStr } from "@/app/api/admin/_helpers";
import { historyFromState, isTerminal, readDeploymentState, readHistory, writeDeploymentState, writeHistory } from "@/lib/update-center/state";
import type { UpdateAckBody, UpdateAckData } from "@/lib/types/api-contract";

export const dynamic = "force-dynamic";

// POST /api/admin/updates/acknowledge { jobId } — clear the active terminal
// notification WITHOUT deleting deployment history (task §2-F). Only
// system.update holders (an outcome acknowledgment is an operational act).
// Idempotent for an already-acknowledged job.
export const POST = handle(async (req: NextRequest) => {
  rateLimit(req, "uc-ack", 20);
  const admin = await requireCap("system.update");
  const body = (await readBody(req)) as UpdateAckBody & Record<string, unknown>;
  const jobId = reqStr(body, "jobId", "Job ID");

  const state = readDeploymentState();
  if (state && state.jobId === jobId) {
    if (!isTerminal(state.status)) {
      throw new ApiError(409, "NOT_TERMINAL", "The deployment is still running — acknowledge after it finishes");
    }
    if (!state.acknowledgedAt) {
      state.acknowledgedAt = new Date().toISOString();
      writeDeploymentState(state);
      // UPDATE the existing row in place — appending here DUPLICATED the
      // job's history entry (found while verifying the 2026-12-08 drill:
      // acknowledging the active-state job added a second row for the same
      // jobId instead of refreshing the first).
      const history = readHistory();
      const row = historyFromState(state);
      const idx = history.findIndex((h) => h.jobId === jobId);
      if (idx >= 0) history[idx] = row;
      else history.unshift(row);
      writeHistory(history);
    }
  } else {
    // Historical job (already rotated out of the active state file)?
    const history = readHistory();
    const entry = history.find((h) => h.jobId === jobId);
    if (!entry) throw new ApiError(404, "JOB_NOT_FOUND", "No deployment job with that id");
    if (!entry.acknowledgedAt) {
      entry.acknowledgedAt = new Date().toISOString();
      writeHistory(history);
    }
  }

  await logActivity({
    actorType: "admin",
    actorId: admin.id,
    actorLabel: admin.email,
    action: "admin.update.acknowledged",
    entityType: "deployment",
    entityId: jobId,
  }).catch(() => undefined);

  const data: UpdateAckData = { jobId, acknowledgedAt: new Date().toISOString() };
  return ok(data);
});
