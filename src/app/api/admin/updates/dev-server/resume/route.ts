import { NextRequest } from "next/server";
import { handle, ok, ApiError, logActivity } from "@/lib/api";
import { requireCap } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limit";
import { readBody } from "@/app/api/admin/_helpers";
import { readDevServerHold, resumeDevServer, toApiHold } from "@/lib/update-center/dev-server";

export const dynamic = "force-dynamic";

// POST /api/admin/updates/dev-server/resume { reason? } — release an active
// dev-server hold. The supervisor notices the release on its next cycle
// (≤ ~10 s + warmup) and brings :3002 back. 409 when no hold is active.
export const POST = handle(async (req: NextRequest) => {
  rateLimit(req, "uc-dev-resume", 6);
  const admin = await requireCap("system.update");

  const current = readDevServerHold();
  if (!current || !current.active) {
    throw new ApiError(409, "NO_ACTIVE_HOLD", "The dev server is not being held — nothing to resume");
  }

  let reason: string | null = null;
  try {
    const body = (await readBody(req)) as { reason?: unknown };
    reason = typeof body.reason === "string" && body.reason.trim() !== "" ? body.reason.trim().slice(0, 500) : null;
  } catch {
    /* empty body is fine */
  }

  const hold = resumeDevServer(admin.email, reason);

  await logActivity({
    actorType: "admin",
    actorId: admin.id,
    actorLabel: admin.email,
    action: "admin.update.dev_server_resumed",
    entityType: "dev-server",
    entityId: current.jobId ?? "dev",
    meta: { holdSince: current.requestedAt, reason },
  }).catch(() => undefined);

  return ok({
    resumed: true,
    hold: toApiHold(hold),
    note: "The supervisor will restart the dev server within ~10–30 s (including warmup).",
  });
});
