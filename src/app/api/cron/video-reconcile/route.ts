import { NextRequest } from "next/server";
import { handle, ok } from "@/lib/api";
import { assertCronAuth } from "@/lib/cron-auth";
import { db } from "@/lib/db";
import { toJson } from "@/lib/json";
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
//
// 2026-12-21 fix: this route previously wrote NO durable cron marker, so
// /api/health/scheduler could never see the rail, and it had no process-level
// throttle despite the scheduler comment claiming one ("the route
// self-throttles further" — it did not). Both are added now, mirroring the
// settlement-maturity rail: one real reconcile per minute + a
// cron.video_reconcile.last Setting write every accepted run.
// ============================================================================

const SETTING_KEY = "cron.video_reconcile.last";
/** Process-level self-throttle: at most one real reconcile per minute; the
 *  30 s scheduler cadence just keeps the rail durable between runs. */
const THROTTLE_MS = 60_000;

const g = globalThis as typeof globalThis & { __videoReconcileAt?: number };

export const POST = handle(async (req: NextRequest) => {
  await assertCronAuth(req);
  const now = Date.now();
  if (g.__videoReconcileAt != null && now - g.__videoReconcileAt < THROTTLE_MS) {
    const throttled: VideoReconcileData & { throttled: true } = {
      checked: 0, updated: 0, errors: 0, ranAt: new Date().toISOString(), throttled: true,
    };
    return ok(throttled);
  }
  g.__videoReconcileAt = now;

  const result = await reconcileStuckVideos(10, 25);
  const data: VideoReconcileData = {
    checked: result.checked,
    updated: result.updated,
    errors: result.errors,
    ranAt: new Date().toISOString(),
  };
  await db.setting.upsert({
    where: { key: SETTING_KEY },
    create: { key: SETTING_KEY, valueJson: toJson({ at: data.ranAt, ...data }) },
    update: { valueJson: toJson({ at: data.ranAt, ...data }) },
  });
  return ok(data);
});
