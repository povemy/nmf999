import { NextRequest } from "next/server";
import { handle, ok, ApiError, logActivity } from "@/lib/api";
import { requireCap } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limit";
import { readBody, reqStr } from "@/app/api/admin/_helpers";
import { createDeploymentJob, DeployError } from "@/lib/update-center/deploy";
import { updateCenterConfig } from "@/lib/update-center/config";
import { reapStalledDeployment, historyFromState } from "@/lib/update-center/state";
import { persistDeploymentEntry } from "@/lib/update-center/durable-history";
import { syncActiveConnectionIntoConfig } from "@/lib/update-center/github-connection";
import type { UpdateInstallBody, UpdateInstallData } from "@/lib/types/api-contract";

export const dynamic = "force-dynamic";

// POST /api/admin/updates/install { targetSha } — approve + start the
// deployment of the EXACT reviewed commit (task §4-C):
//   1. session + system.update capability (superadmin/ops — moderator 403),
//   2. rate limited (5/min — duplicate-click guard #1),
//   3. SHA shape + repo + branch-history validation (git fetch on demand),
//   4. single-flight lock + active-state check (duplicate-click guard #2),
//   5. changelog snapshot FROZEN into the job state,
//   6. detached runner spawned (setsid — survives app restarts),
//   7. 202 Accepted { jobId } immediately.
// The branch moving AFTER review never silently substitutes a newer commit:
// the validated targetSha is pinned in the job and the runner installs it.
export const POST = handle(async (req: NextRequest) => {
  rateLimit(req, "uc-install", 5);
  const admin = await requireCap("system.update");
  // GITHUB CONNECTION MANAGER: resolve the DB-activated connection FIRST so
  // both the SHA validation below and the runner spawn env freeze see the
  // same repository/branch/credential (feature spec §3/§8.4).
  await syncActiveConnectionIntoConfig();
  const body = (await readBody(req)) as UpdateInstallBody & Record<string, unknown>;
  const targetSha = reqStr(body, "targetSha", "Target commit SHA");

  // STALLED-DEPLOYMENT REAPER (2026-12-30): clear a wedged non-terminal job
  // BEFORE the DEPLOYMENT_ACTIVE guard below — a runner that died before
  // starting (the old macOS setsid wrapper) must never block new installs.
  const reaped = reapStalledDeployment();
  if (reaped) {
    void persistDeploymentEntry(historyFromState(reaped), "reaper-auto").catch(() => undefined);
  }

  let job: { jobId: string; targetSha: string };
  try {
    job = createDeploymentJob(targetSha, admin.email);
  } catch (e) {
    if (e instanceof DeployError) {
      throw new ApiError(e.status, e.code, e.message);
    }
    throw e;
  }

  await logActivity({
    actorType: "admin",
    actorId: admin.id,
    actorLabel: admin.email,
    action: "admin.update.install_approved",
    entityType: "deployment",
    entityId: job.jobId,
    meta: { targetSha: job.targetSha, safeMode: updateCenterConfig().safeMode },
  }).catch(() => undefined);

  const payload: UpdateInstallData = { jobId: job.jobId, targetSha: job.targetSha, status: "started" };
  return ok(payload, { status: 202 });
});
