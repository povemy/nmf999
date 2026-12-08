import { NextRequest } from "next/server";
import { handle, ok, ApiError, logActivity } from "@/lib/api";
import { requireCap } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limit";
import { readBody, reqStr } from "@/app/api/admin/_helpers";
import { isPausableId, resumePausableServices, toApiServiceHolds, type PausableId } from "@/lib/update-center/service-holds";

export const dynamic = "force-dynamic";

// POST /api/admin/updates/services/resume { service } — release headroom
// holds and revive the services immediately (chat/scheduler via the
// idempotent ensure-mini-services healer, dev via its supervisor). Accepts
// "dev" | "chat" | "scheduler" | "all". Idempotent: resuming a service with
// no active hold still (re)starts it if it is down.
export const POST = handle(async (req: NextRequest) => {
  rateLimit(req, "uc-svc-resume", 6);
  const admin = await requireCap("system.update");
  const body = (await readBody(req)) as { service?: unknown };

  const service = reqStr(body, "service", "Service");
  const ids: PausableId[] | null =
    service === "all" ? ["chat", "scheduler", "dev"] : isPausableId(service) ? [service] : null;
  if (!ids) {
    throw new ApiError(400, "INVALID_SERVICE", "service must be one of: dev, chat, scheduler, all");
  }

  const resumed = await resumePausableServices(ids, admin.email);

  await logActivity({
    actorType: "admin",
    actorId: admin.id,
    actorLabel: admin.email,
    action: "admin.update.services_resumed",
    entityType: "service-holds",
    entityId: service,
    meta: { service, resumed },
  }).catch(() => undefined);

  return ok({
    resumed,
    holds: toApiServiceHolds(),
  });
});
