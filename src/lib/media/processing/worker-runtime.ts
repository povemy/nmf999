// ============================================================================
// src/lib/media/processing/worker-runtime.ts — PHASE 2C (2026-12-22).
// ----------------------------------------------------------------------------
// ONE job-execution step, shared by TWO processes:
//   • mini-services/image-worker (the dedicated process — spec §6) drives
//     this on a poll loop;
//   • the app's automated tests drive it directly to prove the pipeline
//     end-to-end without a second process.
//
// A single step = claim (FIFO, lease-based, duplicate-safe) → heartbeat
// cadence while processing → the shared Sharp pipeline (image-processor.ts)
// → job complete/fail with classification. NEVER runs on the Next.js request
// path; never runs inside the 30-second scheduler callback.
// ============================================================================

import { IMAGE_PROFILES } from "./image-profile";
import {
  claimNextJob,
  completeJob,
  failJob,
  heartbeatJob,
  loadProcessingConfig,
  type ClaimedJob,
} from "./image-jobs";
import { processImageAsset, type ProcessAssetOutcome } from "./image-processor";

export type JobTickOutcome =
  | { kind: "idle" }
  | { kind: "done"; jobId: string; readyVariants: number; failedVariants: number; durationMs: number }
  | { kind: "failed"; jobId: string; category: string; message: string }
  | { kind: "skipped"; jobId: string; reason: string }
  | { kind: "error"; message: string };

/** Execute at most ONE queued job. `heartbeatMs` bounds the interval between
 *  lease extensions while the pipeline runs. */
export async function runNextJob(workerId: string, heartbeatMs: number = 15_000): Promise<JobTickOutcome> {
  const cfg = await loadProcessingConfig();
  if (!cfg.enabled) return { kind: "idle" };

  const job: ClaimedJob | null = await claimNextJob(workerId);
  if (!job) return { kind: "idle" };

  const profile = IMAGE_PROFILES[job.profileKey as keyof typeof IMAGE_PROFILES];
  if (!profile) {
    await failJob(job.id, workerId, { category: "unknown", message: `unknown profile key "${job.profileKey}"` });
    return { kind: "skipped", jobId: job.id, reason: "unknown profile" };
  }

  const started = Date.now();
  // Heartbeat cadence: extend the lease while the pipeline runs so a live
  // worker's job is never stolen, while a crashed worker's lease expires and
  // the job becomes reclaimable (lease recovery — spec §6).
  const hb = setInterval(() => {
    void heartbeatJob(job.id, workerId).catch(() => undefined);
  }, heartbeatMs);

  let outcome: ProcessAssetOutcome;
  try {
    outcome = await processImageAsset(job.mediaAssetId, profile, cfg, job.processingVersion);
  } catch (e) {
    await failJob(job.id, workerId, {
      category: "processing",
      message: e instanceof Error ? e.message : "pipeline crashed",
    });
    return { kind: "failed", jobId: job.id, category: "processing", message: e instanceof Error ? e.message : "pipeline crashed" };
  } finally {
    clearInterval(hb);
  }

  const ready = outcome.variants.filter((v) => v.ok).length;
  const failedCount = outcome.variants.length - ready;

  if (outcome.jobOutcome === "failed") {
    // Validation/pipeline failure: the ORIGINAL stays fully intact and
    // serving (spec §7) — only the processing state is marked.
    await failJob(job.id, workerId, {
      category: outcome.validationCategory ?? "processing",
      message: outcome.validationReason ?? "processing failed",
    });
    return {
      kind: "failed",
      jobId: job.id,
      category: outcome.validationCategory ?? "processing",
      message: outcome.validationReason ?? "processing failed",
    };
  }

  await completeJob(job.id, workerId, {
    readyVariants: ready,
    failedVariants: failedCount,
    durationMs: Date.now() - started,
  });
  return { kind: "done", jobId: job.id, readyVariants: ready, failedVariants: failedCount, durationMs: Date.now() - started };
}
