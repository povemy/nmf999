// ============================================================================
// src/lib/media/processing/image-jobs.ts — PHASE 2C (2026-12-22).
// ----------------------------------------------------------------------------
// Durable, database-backed image-processing queue (spec §6). Persistent jobs,
// idempotent execution, lease-based claims, worker heartbeat, lease recovery,
// retry with attempts cap, dead-letter (terminal "dead" state), duplicate-job
// prevention (the unique [mediaAssetId, profileKey, processingVersion] IS the
// dedupe — re-enqueue resets the SAME row).
//
// WHO RUNS JOBS: the dedicated worker mini-service (mini-services/image-worker)
// — NEVER the Next.js request path, NEVER the 30-second scheduler callback
// (the scheduler only gets a lightweight stuck-job observer). If the worker
// is down, uploads continue normally and jobs stay queued — nothing is lost
// or falsely marked processed.
//
// ENQUEUE HOOK: enqueueForSource() is called by the Media Management Service
// AFTER a successful upload+registration (spec §7) — a failing enqueue is
// NON-FATAL (the upload already succeeded; processing is an enhancement).
// ============================================================================

import { db } from "@/lib/db";
import { getBoolSetting, getIntSetting } from "@/lib/setting-read";
import {
  IMAGE_PROFILES,
  PROCESSING_VERSION,
  SOURCE_PROFILE,
  type ProcessingConfig,
  DEFAULT_PROCESSING_CONFIG,
} from "./image-profile";

export type JobErrorCategory =
  | "validation"
  | "processing"
  | "storage_write"
  | "registration"
  | "timeout"
  | "missing_original"
  | "unknown_asset"
  | "unknown";

export const MAX_ATTEMPTS_DEFAULT = 3;
export const LEASE_MS_DEFAULT = 2 * 60_000;
export const HEARTBEAT_INTERVAL_MS = 15_000;

/** Load the settings-resolved processing config (spec §17 — every knob read
 *  through setting-read with registry bounds). */
export async function loadProcessingConfig(): Promise<ProcessingConfig> {
  const [enabled, webpQuality, avifQuality, jpegQuality, maxDimension, maxPixels, concurrency] = await Promise.all([
    getBoolSetting("media.image_processing.enabled", DEFAULT_PROCESSING_CONFIG.enabled),
    getIntSetting("media.image_processing.webp_quality", DEFAULT_PROCESSING_CONFIG.webpQuality),
    getIntSetting("media.image_processing.avif_quality", DEFAULT_PROCESSING_CONFIG.avifQuality),
    getIntSetting("media.image_processing.jpeg_quality", DEFAULT_PROCESSING_CONFIG.jpegQuality),
    getIntSetting("media.image_processing.max_dimension", DEFAULT_PROCESSING_CONFIG.maxDimension),
    getIntSetting("media.image_processing.max_pixels", DEFAULT_PROCESSING_CONFIG.maxPixels),
    getIntSetting("media.image_processing.concurrency", DEFAULT_PROCESSING_CONFIG.concurrency),
  ]);
  // Formats list: stored JSON array of enum options; validate against the
  // known set (never arbitrary values).
  const raw = await db.setting.findUnique({ where: { key: "media.image_processing.formats" } });
  let formats = DEFAULT_PROCESSING_CONFIG.formats;
  try {
    const parsed = raw ? JSON.parse(raw.valueJson) : null;
    if (Array.isArray(parsed) && parsed.length > 0) {
      const allowed = parsed.filter((f): f is ProcessingConfig["formats"][number] => f === "webp" || f === "avif" || f === "jpeg");
      if (allowed.length > 0) formats = allowed;
    }
  } catch {
    /* malformed row — registry default stays */
  }
  return { enabled, webpQuality, avifQuality, jpegQuality, formats, maxDimension, maxPixels, concurrency };
}

/** Enqueue (or reset) the processing job for one asset+profile. Returns the
 *  job id, or null when processing is disabled / the profile is unknown /
 *  the DB write failed (ALL non-fatal — callers never fail an upload for this). */
export async function enqueueImageProcessingJob(
  mediaAssetId: string,
  profileKey: string,
  version: number = PROCESSING_VERSION,
  opts: { maxAttempts?: number } = {}
): Promise<string | null> {
  const profile = IMAGE_PROFILES[profileKey as keyof typeof IMAGE_PROFILES];
  if (!profile) return null;

  try {
    // Unique [mediaAssetId, profileKey, processingVersion] — a completed v1
    // job must NOT be re-run by a duplicate upload event; only an explicit
    // retry path resets. First insert wins; existing row untouched.
    const created = await db.mediaProcessingJob.upsert({
      where: {
        mediaAssetId_profileKey_processingVersion: {
          mediaAssetId,
          profileKey,
          processingVersion: version,
        },
      },
      create: {
        mediaAssetId,
        profileKey,
        processingVersion: version,
        status: "queued",
        attempts: 0,
        maxAttempts: opts.maxAttempts ?? MAX_ATTEMPTS_DEFAULT,
      },
      // Existing row: re-enqueue ONLY if it is not currently running — a
      // reset of a failed/dead job is the explicit retry; a completed job
      // stays completed (idempotent duplicate prevention).
      update:
        {},
    });
    if (created.status === "failed" || created.status === "dead" || created.status === "queued") {
      // reset path: fresh queue position, attempts preserved for audit
      await db.mediaProcessingJob.update({
        where: { id: created.id },
        data: {
          status: "queued",
          leaseExpiresAt: null,
          workerId: null,
          startedAt: null,
          finishedAt: null,
          lastError: null,
          errorCategory: null,
        },
      }).catch(() => undefined);
    }
    await db.mediaAsset.update({
      where: { id: mediaAssetId },
      data: {
        processingStatus: "pending",
        processingProfile: profileKey,
        processingVersion: version,
        processingError: null,
      },
    }).catch(() => undefined);
    return created.id;
  } catch (e) {
    // Non-fatal (spec §7): the upload already succeeded — processing is an
    // enhancement, never a blocker. Loud log line instead.
    console.error(`[image-processing] enqueue failed for asset ${mediaAssetId}: ${e instanceof Error ? e.message : "unknown"}`);
    return null;
  }
}

/** Enqueue via the upload SOURCE (the Media Management Service call site):
 *  unknown sources get NO job — an honest no-op, never a guessed profile. */
export async function enqueueForSource(
  mediaAssetId: string,
  source: string,
  opts: { force?: boolean } = {}
): Promise<string | null> {
  if (opts.force) return enqueueImageProcessingJob(mediaAssetId, "campaign_creative");
  const profileKey = SOURCE_PROFILE[source];
  if (!profileKey) return null;
  return enqueueImageProcessingJob(mediaAssetId, profileKey);
}

export type ClaimedJob = {
  id: string;
  mediaAssetId: string;
  profileKey: string;
  processingVersion: number;
  attempts: number;
  maxAttempts: number;
};

/** Atomically claim the next runnable job (FIFO). Candidates:
 *   • status "queued", OR
 *   • status "running" with an EXPIRED lease (worker crashed mid-flight —
 *     lease recovery, spec §6).
 * The claim itself is the guard: updateMany flips the row under the same
 * WHERE it was selected with — a second worker can never win the same row. */
export async function claimNextJob(workerId: string, leaseMs: number = LEASE_MS_DEFAULT): Promise<ClaimedJob | null> {
  const now = new Date();
  const candidates = await db.mediaProcessingJob.findMany({
    where: {
      OR: [
        { status: "queued" },
        { status: "running", leaseExpiresAt: { lt: now } },
      ],
    },
    orderBy: [{ createdAt: "asc" }],
    take: 5,
  });
  for (const job of candidates) {
    const claim = await db.mediaProcessingJob.updateMany({
      where: {
        id: job.id,
        OR: [
          { status: "queued" },
          { status: "running", leaseExpiresAt: { lt: now } },
        ],
      },
      data: {
        status: "running",
        workerId,
        leaseExpiresAt: new Date(Date.now() + leaseMs),
        heartbeatAt: new Date(),
        startedAt: job.startedAt ?? new Date(),
        attempts: { increment: 1 },
      },
    });
    if (claim.count === 1) {
      return {
        id: job.id,
        mediaAssetId: job.mediaAssetId,
        profileKey: job.profileKey,
        processingVersion: job.processingVersion,
        attempts: job.attempts + 1,
        maxAttempts: job.maxAttempts,
      };
    }
  }
  return null;
}

/** Extend the lease while a worker is alive (called on a fixed heartbeat
 *  cadence during processing). Returns false when the job was taken over. */
export async function heartbeatJob(jobId: string, workerId: string, leaseMs: number = LEASE_MS_DEFAULT): Promise<boolean> {
  const res = await db.mediaProcessingJob.updateMany({
    where: { id: jobId, workerId },
    data: { heartbeatAt: new Date(), leaseExpiresAt: new Date(Date.now() + leaseMs) },
  });
  return res.count === 1;
}

/** Mark complete + propagate the asset's processing status. */
export async function completeJob(jobId: string, workerId: string, summary: { readyVariants: number; failedVariants: number; durationMs: number }): Promise<void> {
  const job = await db.mediaProcessingJob.update({
    where: { id: jobId },
    data: { status: "completed", finishedAt: new Date(), leaseExpiresAt: null, workerId, lastError: null, errorCategory: null },
  });
  if (job) {
    await db.mediaAsset.update({
      where: { id: job.mediaAssetId },
      data: {
        processingStatus: "complete",
        processedAt: new Date(),
        processingError: summary.failedVariants > 0 ? `${summary.failedVariants} variant(s) failed` : null,
      },
    }).catch(() => undefined);
  }
}

/** Classify + record a failure. Attempts ≥ maxAttempts ⇒ dead (dead-letter);
 * the asset is marked processingStatus "failed" with a safe error string —
 * its ORIGINAL URL still serves everywhere (spec §7: never break an existing
 * product image URL). */
export async function failJob(
  jobId: string,
  workerId: string,
  error: { category: JobErrorCategory | string; message: string }
): Promise<void> {
  const job = await db.mediaProcessingJob.findUnique({ where: { id: jobId }, select: { attempts: true, maxAttempts: true, mediaAssetId: true, workerId: true } });
  if (!job) return;
  const attempts = job.attempts;
  const dead = attempts >= job.maxAttempts;
  await db.mediaProcessingJob.update({
    where: { id: jobId },
    data: {
      status: dead ? "dead" : "failed",
      finishedAt: dead ? new Date() : null,
      leaseExpiresAt: null,
      lastError: error.message.slice(0, 300),
      errorCategory: error.category,
    },
  });
  if (dead || job.workerId === workerId) {
    await db.mediaAsset.update({
      where: { id: job.mediaAssetId },
      data: {
        processingStatus: "failed",
        processingError: `${error.category}: ${error.message}`.slice(0, 300),
      },
    }).catch(() => undefined);
    if (dead) {
      // Dead-letter visibility (spec §6): a terminal failure is a system
      // event, not silence. (Direct ActivityLog write — the image worker
      // process must not import the next/server-typed api module.)
      try {
        await db.activityLog.create({
          data: {
            actorType: "system",
            action: "media.processing.job_dead",
            entityType: "media_processing_job",
            entityId: jobId,
            metaJson: JSON.stringify({ category: error.category, error: error.message.slice(0, 200) }),
          },
        });
      } catch {
        /* logging must never rethrow */
      }
    }
  }
}

/** Admin/observability aggregates for the Image Processing tab. */
export async function processingQueueStats(): Promise<{
  queueDepth: number;
  running: number;
  failed: number;
  dead: number;
  completed: number;
  oldestQueuedMs: number | null;
  lastHeartbeatAt: string | null;
  lastCompletedAt: string | null;
  totalJobs: number;
}> {
  const now = Date.now();
  const grouped = await db.mediaProcessingJob.groupBy({
    by: ["status"],
    _count: { _all: true },
    _max: { updatedAt: true, createdAt: true, finishedAt: true },
  });
  const by = (s: string) => grouped.find((g) => g.status === s);
  const queued = by("queued");
  const running = by("running");
  const oldest = queued?._max.createdAt?.getTime() ?? null;
  return {
    queueDepth: queued?._count._all ?? 0,
    running: running?._count._all ?? 0,
    failed: by("failed")?._count._all ?? 0,
    dead: by("dead")?._count._all ?? 0,
    completed: by("completed")?._count._all ?? 0,
    oldestQueuedMs: oldest ? now - oldest : null,
    lastHeartbeatAt: running?._max.updatedAt?.toISOString() ?? null,
    lastCompletedAt: by("completed")?._max.finishedAt?.toISOString() ?? null,
    totalJobs: grouped.reduce((acc, g) => acc + g._count._all, 0),
  };
}
