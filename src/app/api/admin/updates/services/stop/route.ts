import { NextRequest } from "next/server";
import { handle, ok, ApiError, logActivity } from "@/lib/api";
import { requireCap } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limit";
import { readBody, reqStr } from "@/app/api/admin/_helpers";
import {
  isPausableId,
  stopPausableServices,
  toApiServiceHolds,
  validHoldReason,
  type PausableId,
} from "@/lib/update-center/service-holds";

export const dynamic = "force-dynamic";

// POST /api/admin/updates/services/stop { service, reason } — pause pausable
// services for deployment-headroom memory (dev :3002 + chat :3003 +
// scheduler :3005; "all" pauses every one of them, scheduler first). Mirrors
// the dev-server stop contract: the REASON is recorded, holds are written
// BEFORE any kill, and the services resume automatically when a deployment
// outcome is noted (or on manual resume). system.update capability — the
// same gate as deploying.
export const POST = handle(async (req: NextRequest) => {
  rateLimit(req, "uc-svc-stop", 6);
  const admin = await requireCap("system.update");
  const body = (await readBody(req)) as { service?: unknown; reason?: unknown };

  const service = reqStr(body, "service", "Service");
  const ids: PausableId[] | null =
    service === "all" ? ["scheduler", "chat", "dev"] : isPausableId(service) ? [service] : null;
  if (!ids) {
    throw new ApiError(400, "INVALID_SERVICE", "service must be one of: dev, chat, scheduler, all");
  }

  const reason = reqStr(body, "reason", "Reason");
  const invalid = validHoldReason(reason);
  if (invalid) throw new ApiError(400, "INVALID_REASON", invalid);

  const results = await stopPausableServices(ids, admin.email, reason.trim());
  const freedEstimateMb = Math.round(results.reduce((a, r) => a + r.freedMb, 0));

  await logActivity({
    actorType: "admin",
    actorId: admin.id,
    actorLabel: admin.email,
    action: "admin.update.services_paused",
    entityType: "service-holds",
    entityId: service,
    meta: {
      service,
      paused: results.map((r) => r.id),
      wasRunning: results.filter((r) => r.wasRunning).map((r) => r.id),
      killedProcessCount: results.reduce((a, r) => a + r.killedPids.length, 0),
      freedEstimateMb,
      reason: reason.trim(),
    },
  }).catch(() => undefined);

  return ok({
    paused: results.map((r) => r.id),
    wasRunning: results.filter((r) => r.wasRunning).map((r) => r.id),
    killedProcessCount: results.reduce((a, r) => a + r.killedPids.length, 0),
    freedEstimateMb,
    holds: toApiServiceHolds(),
  });
});
