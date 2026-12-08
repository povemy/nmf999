import { NextRequest } from "next/server";
import { handle, ok, ApiError, logActivity } from "@/lib/api";
import { requireCap } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limit";
import { readBody, reqStr } from "@/app/api/admin/_helpers";
import { stopDevServer, toApiHold, validHoldReason } from "@/lib/update-center/dev-server";

export const dynamic = "force-dynamic";

// POST /api/admin/updates/dev-server/stop { reason } — record WHY the dev
// server (:3002) is being stopped, then forcibly stop it. The supervisor
// will NOT restart it until a deployment job's terminal outcome is noted
// (or an admin resumes manually). Purpose: free ~1 GB of memory headroom
// for the release build (exit-137 OOM kills observed on the 4 GB sandbox).
// system.update capability (superadmin/ops) — the same gate as deploying.
export const POST = handle(async (req: NextRequest) => {
  rateLimit(req, "uc-dev-stop", 6);
  const admin = await requireCap("system.update");
  const body = (await readBody(req)) as { reason?: unknown };
  const reason = reqStr(body, "reason", "Reason");
  const invalid = validHoldReason(reason);
  if (invalid) throw new ApiError(400, "INVALID_REASON", invalid);

  const result = await stopDevServer(admin.email, reason.trim());

  await logActivity({
    actorType: "admin",
    actorId: admin.id,
    actorLabel: admin.email,
    action: "admin.update.dev_server_stopped",
    entityType: "dev-server",
    entityId: result.hold.jobId ?? "dev",
    meta: {
      reason: reason.trim(),
      wasRunning: result.wasRunning,
      killedPids: result.killedPids.length,
      jobId: result.hold.jobId,
    },
  }).catch(() => undefined);

  return ok({
    stopped: true,
    wasRunning: result.wasRunning,
    killedProcessCount: result.killedPids.length,
    hold: toApiHold(result.hold),
  });
});
