import { NextRequest } from "next/server";
import { handle, ok, logActivity } from "@/lib/api";
import { requireCap } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limit";
import { readBody } from "@/app/api/admin/_helpers";
import { readDevServerHold, resumeDevServer, toApiHold } from "@/lib/update-center/dev-server";

export const dynamic = "force-dynamic";

// POST /api/admin/updates/dev-server/resume { reason? } — release a
// dev-server hold and ensure the dev supervisor exists so :3002 is revived.
// IDEMPOTENT (audit fix 2026-12-09): a dark dev server with NO active hold
// can still be STARTED from here — the old 409 ("nothing to resume") made
// the UI's Start control a dead end whenever the hold had already been
// released (e.g. by an earlier resume-all), and the revival silently
// depended on an out-of-band supervisor being alive.
export const POST = handle(async (req: NextRequest) => {
  rateLimit(req, "uc-dev-resume", 6);
  const admin = await requireCap("system.update");

  const current = readDevServerHold();
  const wasHeld = !!current?.active;

  let reason: string | null = null;
  try {
    const body = (await readBody(req)) as { reason?: unknown };
    reason = typeof body.reason === "string" && body.reason.trim() !== "" ? body.reason.trim().slice(0, 500) : null;
  } catch {
    /* empty body is fine */
  }

  // Releases the hold when one is active; ALWAYS spawns the dev supervisor
  // when missing (single-flight, hold-aware) — a dark :3002 returns in
  // ~20–30 s + warmup.
  const hold = resumeDevServer(admin.email, reason);

  await logActivity({
    actorType: "admin",
    actorId: admin.id,
    actorLabel: admin.email,
    action: "admin.update.dev_server_resumed",
    entityType: "dev-server",
    entityId: current?.jobId ?? "dev",
    meta: { holdSince: current?.requestedAt ?? null, reason, wasHeld },
  }).catch(() => undefined);

  return ok({
    resumed: true,
    wasHeld,
    hold: toApiHold(hold),
    note: "The supervisor will restart the dev server within ~10–30 s (including warmup).",
  });
});
