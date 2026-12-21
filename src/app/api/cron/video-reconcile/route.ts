import { NextRequest } from "next/server";
import { handle, ok } from "@/lib/api";
import { assertCronAuth } from "@/lib/cron-auth";
import { reconcileStuckVideos } from "@/lib/media/video/video-service";
import type { VideoReconcileData } from "@/lib/types/api-contract";

// ============================================================================
// POST /api/cron/video-reconcile — the LIGHTWEIGHT periodic video
// reconciliation rail (Phase 2C spec §13: webhooks are primary, but delayed or
// missed events must not strand a video in "processing" forever). Bounded to
// at most 25 provider re-fetches per tick, only for videos whose last sync is
// > 10 minutes old — never a full-library scan, never a per-page-request
// fetch. Wired into the expiry-scheduler's cron rail (the 30 s scheduler
// callback does ONLY this thin HTTP tick, never provider I/O itself).
// ============================================================================

export const POST = handle(async (req: NextRequest) => {
  await assertCronAuth(req);
  const result = await reconcileStuckVideos(10, 25);
  const data: VideoReconcileData = {
    checked: result.checked,
    updated: result.updated,
    errors: result.errors,
    ranAt: new Date().toISOString(),
  };
  return ok(data);
});
