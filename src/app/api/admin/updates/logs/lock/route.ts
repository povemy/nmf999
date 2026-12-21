import { NextRequest } from "next/server";
import { handle, ok, logActivity } from "@/lib/api";
import { requireCap } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limit";
import { revokeLogUnlock } from "@/lib/update-center/log-gate";

export const dynamic = "force-dynamic";

// POST /api/admin/updates/logs/lock — drop the calling admin's deployment-log
// unlock grant immediately (the "Lock" action). Idempotent: locking while
// already locked succeeds silently.
export const POST = handle(async (req: NextRequest) => {
  rateLimit(req, "uc-log-unlock", 20);
  const admin = await requireCap("system.update");
  revokeLogUnlock(admin.id);
  await logActivity({
    actorType: "admin",
    actorId: admin.id,
    actorLabel: admin.email,
    action: "update-center.log.locked",
    entityType: "deployment_log",
    entityId: admin.id,
  });
  return ok({ locked: true as const });
});
