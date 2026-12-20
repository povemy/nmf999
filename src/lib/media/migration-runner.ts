// ============================================================================
// src/lib/media/migration-runner.ts — PHASE 2B bounded migration worker
// (spec §8).
// ----------------------------------------------------------------------------
// SERVER-ONLY. An IN-PROCESS bounded job runner — migration work NEVER runs
// inside an API request (the routes only create jobs, control them, and read
// progress; the spec forbids large file transfers in ordinary marketplace
// requests and the 30-second scheduler is NOT assumed suitable).
//
// Bounded execution:
//   • MAX_CONCURRENT_ITEMS (2) items in flight, one loop per server process.
//   • Per-object timeouts live in the object drivers (15–60 s per op).
//   • Per-item attempts cap (3); retry-failed resets the counter for a fresh
//     cycle (explicit admin action).
//   • The loop idles (1.5 s) when no pending work exists and stops entirely
//     when no active jobs remain — no busy-polling, no background deletion,
//     no scheduler dependency.
//
// Crash-safety: item state lives in Postgres; a server restart resumes
// pending items (claimed "in_progress" items are re-queued at loop start —
// puts are idempotent over uuid/hash-addressed keys, so a half-done item just
// re-copies byte-identically and re-verifies).
//
// Documented limitation (honest): single-instance execution — this deployment
// runs one web-server process; a multi-instance deployment would need queue
// leasing (out of scope). The runner never deletes source objects (spec §7).
// ============================================================================

import { db } from "@/lib/db";
import { createHash } from "node:crypto";
import { getObject, putObject, statObject } from "@/lib/storage/objects";
import {
  canonicalUrlFor,
  findRowsReferencingAsset,
  refreshJobAggregates,
  rewriteOne,
  type MigrationProvider,
} from "./migration";

const MAX_CONCURRENT_ITEMS = 2;
const MAX_ITEM_ATTEMPTS = 3;
const IDLE_MS = 1500;
const DELIVERY_TIMEOUT_MS = 15_000;
const ERROR_SUMMARY_CAP = 50;

const g = globalThis as unknown as { __mediaMigrationWorker?: { active: boolean; timer?: NodeJS.Timeout } };
if (!g.__mediaMigrationWorker) g.__mediaMigrationWorker = { active: false };

function workerState(): { active: boolean; timer?: NodeJS.Timeout } {
  return g.__mediaMigrationWorker as { active: boolean; timer?: NodeJS.Timeout };
}

/** Start the worker loop if it is not already running (idempotent — routes
 *  and job creation call this after any state change). */
export function ensureMigrationWorker(): void {
  const st = workerState();
  if (st.active) return;
  st.active = true;
  void loop().catch((e) => {
    console.error("[media-migration] worker loop crashed:", e instanceof Error ? e.name : e);
    workerState().active = false;
  });
}

async function loop(): Promise<void> {
  const st = workerState();

  // Crash recovery: items claimed (in_progress) by a previous process are
  // re-queued once — puts are idempotent, so re-copying is byte-safe.
  await db.storageMigrationItem.updateMany({ where: { status: "in_progress" }, data: { status: "pending" } });

  while (st.active) {
    const activeJobs = await db.storageMigrationJob.findMany({
      where: { status: { in: ["queued", "running"] } },
      select: { id: true },
    });

    if (activeJobs.length === 0) {
      st.active = false;
      return;
    }

    const items = await db.storageMigrationItem.findMany({
      where: { jobId: { in: activeJobs.map((j) => j.id) }, status: "pending" },
      orderBy: { createdAt: "asc" },
      take: MAX_CONCURRENT_ITEMS,
    });

    if (items.length === 0) {
      // No pending items in active jobs — either items are mid-flight in
      // THIS loop (impossible — we await them) or the jobs just finished:
      // finalize their aggregates, then re-check.
      for (const job of activeJobs) await refreshJobAggregates(job.id);
      await sleep(IDLE_MS);
      continue;
    }

    // Claim + process the batch with bounded concurrency.
    await Promise.all(
      items.map(async (item) => {
        const claimed = await db.storageMigrationItem.updateMany({
          where: { id: item.id, status: "pending" },
          data: { status: "in_progress", attempts: { increment: 1 }, startedAt: item.startedAt ?? new Date() },
        });
        if (claimed.count !== 1) return; // raced (or already claimed) — skip
        await processItem(item.id);
      })
    );
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function appendErrorSummary(jobId: string, sourceKey: string, error: string): Promise<void> {
  const job = await db.storageMigrationJob.findUnique({ where: { id: jobId }, select: { errorSummariesJson: true } });
  if (!job) return;
  let list: string[] = [];
  try {
    const parsed = JSON.parse(job.errorSummariesJson ?? "[]");
    if (Array.isArray(parsed)) list = parsed.filter((x) => typeof x === "string");
  } catch {
    list = [];
  }
  list.push(`${sourceKey}: ${error}`.slice(0, 300));
  await db.storageMigrationJob.update({
    where: { id: jobId },
    data: { errorSummariesJson: JSON.stringify(list.slice(-ERROR_SUMMARY_CAP)) },
  });
}

async function failItem(itemId: string, jobId: string, sourceKey: string, error: string): Promise<void> {
  const item = await db.storageMigrationItem.findUnique({ where: { id: itemId } });
  const terminal = (item?.attempts ?? MAX_ITEM_ATTEMPTS) >= MAX_ITEM_ATTEMPTS;
  await db.storageMigrationItem.update({
    where: { id: itemId },
    data: { status: terminal ? "failed" : "pending", error: error.slice(0, 400) },
  });
  if (terminal) await appendErrorSummary(jobId, sourceKey, error.slice(0, 200));
  await refreshJobAggregates(jobId);
}

/** The per-object migration sequence (spec §7 order, exactly):
 *  read source bytes → source checksum → put destination → read back →
 *  compare checksums → verify buyer-facing delivery → rewrite business
 *  URLs → re-point the registry → completed. The SOURCE object is never
 *  deleted at any step. */
async function processItem(itemId: string): Promise<void> {
  const item = await db.storageMigrationItem.findUnique({ where: { id: itemId } });
  if (!item) return;
  const jobId = item.jobId;
  const sourceProvider = item.sourceProvider as MigrationProvider;
  const destProvider = item.destinationProvider as MigrationProvider;

  try {
    const asset = await db.mediaAsset.findUnique({ where: { id: item.mediaAssetId } });
    if (!asset) return await failItem(itemId, jobId, item.sourceKey, "asset row no longer exists");
    if (asset.status !== "active") {
      await db.storageMigrationItem.update({ where: { id: itemId }, data: { status: "skipped", error: `asset left the eligible state (now "${asset.status}")`, completedAt: new Date() } });
      await refreshJobAggregates(jobId);
      return;
    }

    // 1. Read source bytes + checksum.
    const src = await getObject(sourceProvider, item.sourceKey);
    if (src === null) return await failItem(itemId, jobId, item.sourceKey, "source object not found (missing at the provider)");
    const checksumSource = createHash("sha256").update(src.bytes).digest("hex");

    // 2. Upload to destination (idempotent put over the immutable key).
    await putObject(destProvider, item.destinationKey, src.bytes, asset.mimeType ?? src.contentType ?? undefined);

    // 3. Read back + compare checksums.
    const back = await getObject(destProvider, item.destinationKey);
    if (back === null) return await failItem(itemId, jobId, item.sourceKey, "destination object unreadable after upload");
    const checksumDestination = createHash("sha256").update(back.bytes).digest("hex");
    if (checksumSource !== checksumDestination) {
      return await failItem(itemId, jobId, item.sourceKey, "destination checksum mismatch — the copy does not match the source (destination copy left for investigation)");
    }
    await db.storageMigrationItem.update({ where: { id: itemId }, data: { checksumSource, checksumDestination, status: "verified", error: null } });

    // 4. Verify buyer-facing delivery on the destination's canonical URL
    //    BEFORE any URL/registry mutation — a failing destination must not
    //    end up owning business URLs.
    const canonical = canonicalUrlFor(destProvider, item.destinationKey);
    if (!canonical) return await failItem(itemId, jobId, item.sourceKey, "destination canonical URL could not be derived (destination misconfigured?)");
    if (destProvider === "local") {
      const st = await statObject("local", item.destinationKey);
      if (st === null) return await failItem(itemId, jobId, item.sourceKey, "local destination object missing after write");
    } else {
      const res = await fetch(canonical, { signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS), headers: { Accept: "*/*" } });
      if (!res.ok) {
        return await failItem(itemId, jobId, item.sourceKey, `destination delivery verification failed (HTTP ${res.status} on the public URL) — URLs and registry left untouched`);
      }
      // Drain the body (bounded: verified bytes already read in step 3).
      await res.arrayBuffer().catch(() => null);
    }

    // 5. Rewrite business URLs (source-identity rows → destination canonical;
    //    journaled old→new, transactional per row).
    const hits = await findRowsReferencingAsset({ storageProvider: item.sourceProvider, storageKey: item.sourceKey });
    let rewritten = 0;
    for (const hit of hits) {
      const ok = await rewriteOne(jobId, item.mediaAssetId, hit.model, hit.entityId, hit.fieldName, hit.url, canonical, "forward");
      if (ok) rewritten += 1;
    }

    // 6. Re-point the registry row to the destination identity.
    await db.mediaAsset.update({
      where: { id: asset.id },
      data: { storageProvider: destProvider, storageKey: item.destinationKey, publicUrl: canonical, fileCheckedAt: new Date() },
    });

    await db.storageMigrationItem.update({
      where: { id: itemId },
      data: { status: "completed", rewrittenUrls: rewritten, completedAt: new Date(), error: null },
    });
    await refreshJobAggregates(jobId);
  } catch (e) {
    const detail = e instanceof Error ? `${e.name}: ${e.message}`.slice(0, 300) : "unknown processing error";
    await failItem(itemId, jobId, item.sourceKey, detail);
  }
}

/* ------------------------------------------------------------ job control */

export type JobControlAction = "pause" | "resume" | "cancel" | "retry-failed";

export async function controlMigrationJob(input: { jobId: string; action: JobControlAction }): Promise<{ jobId: string; status: string; note: string }> {
  const job = await db.storageMigrationJob.findUnique({ where: { id: input.jobId } });
  if (!job) throw new Error("Migration job not found");

  switch (input.action) {
    case "pause": {
      if (!["queued", "running"].includes(job.status)) throw new Error(`Cannot pause a job in status "${job.status}"`);
      await db.storageMigrationJob.update({ where: { id: job.id }, data: { status: "paused", lastActivityAt: new Date() } });
      return { jobId: job.id, status: "paused", note: "Paused — in-flight items finish; pending items wait until resume." };
    }
    case "resume": {
      if (job.status !== "paused") throw new Error(`Cannot resume a job in status "${job.status}"`);
      await db.storageMigrationJob.update({ where: { id: job.id }, data: { status: "running", lastActivityAt: new Date() } });
      ensureMigrationWorker();
      return { jobId: job.id, status: "running", note: "Resumed — the bounded worker picks up pending items." };
    }
    case "cancel": {
      if (!["queued", "running", "paused"].includes(job.status)) throw new Error(`Cannot cancel a job in status "${job.status}"`);
      await db.storageMigrationJob.update({ where: { id: job.id }, data: { status: "cancelled", lastActivityAt: new Date() } });
      return { jobId: job.id, status: "cancelled", note: "Cancelled — no further items will be processed. Completed items remain migrated (rollback available inside the window)." };
    }
    case "retry-failed": {
      if (!["failed", "completed"].includes(job.status)) throw new Error(`Cannot retry failures of a job in status "${job.status}"`);
      const reset = await db.storageMigrationItem.updateMany({ where: { jobId: job.id, status: "failed" }, data: { status: "pending", attempts: 0, error: null } });
      await db.storageMigrationJob.update({ where: { id: job.id }, data: { status: "running", completedAt: null, lastActivityAt: new Date() } });
      ensureMigrationWorker();
      return { jobId: job.id, status: "running", note: `${reset.count} failed item(s) re-queued with a fresh attempt cycle.` };
    }
  }
}

/** Worker liveness for status boards (honest — in-process single-instance). */
export function workerRunning(): boolean {
  return workerState().active;
}
