// ============================================================================
// src/lib/media/migration.ts — PHASE 2B storage migration engine (spec §7).
// ----------------------------------------------------------------------------
// SERVER-ONLY. Controlled provider-to-provider migration over the Central
// Media Registry + the provider-parametric object ops:
//
//   planMigration()      — read-only dry-run inventory (eligible/skipped +
//                         counts + bytes + URL-impact warnings).
//   createMigrationJob() — snapshot the eligible set into StorageMigrationJob
//                         + items, then hand the job to the bounded worker
//                         (migration-runner.ts — never the request path).
//
// PER-OBJECT SEQUENCE (spec §7 — enforced in the runner, in this order):
//   read source bytes → source checksum → put to destination → GET back →
//   compare checksums → rewrite business URLs to the destination canonical →
//   verify buyer-facing delivery → re-point the registry row → completed.
//
// SAFETY INVARIANTS:
//   • The SOURCE object is NEVER deleted — before, during or after the copy
//     (explicit spec rule; the rollback window keeps the source intact).
//   • Idempotent uploads: uuid/hash-addressed keys, byte-identical re-puts.
//   • Every business-row URL rewrite runs in its own Prisma transaction and
//     is journaled in MediaUrlRewrite (old→new mapping history).
//   • URL COMPATIBILITY: /uploads/** site-relative rows keep working through
//     the permanent 308 redirect layer (all providers share the key
//     convention), but rows are STILL rewritten to the destination-canonical
//     URL so the destination owns the delivery truth going forward; old
//     ABSOLUTE provider-origin URLs are the critical case — they cannot be
//     served by the redirect and are always rewritten (or the item fails,
//     loudly).
//   • Only registry assets of status "active" migrate: pending_deletion,
//     quarantined, missing, deleted and orphaned rows are never moved.
// ============================================================================

import { db } from "@/lib/db";
import { ApiError } from "@/lib/api";
import type { MediaAsset } from "@prisma/client";
import {
  providerConfigured,
  assertSafeObjectKey,
  publicUrlFor,
  deleteObject,
  type ObjectProvider,
} from "@/lib/storage/objects";
import { activeStorageDriver } from "./config";
import { SCANNED_FIELDS } from "./reconciliation";
import { canonicalKeysForUrl } from "./references";

export type MigrationProvider = "local" | "r2" | "bunny";

const MAX_MIGRATION_OBJECT_BYTES = 16 * 1024 * 1024;
const MAX_MIGRATION_ITEMS = 5000;

export function isMigrationProvider(v: string): v is MigrationProvider {
  return v === "local" || v === "r2" || v === "bunny";
}

/** Key conversion between provider conventions (the identity the registry
 *  stores). Returns null when the source key cannot be represented on the
 *  destination (a local key without an "uploads/" prefix mapping, etc.). */
export function destinationKeyFor(sourceProvider: MigrationProvider, sourceKey: string, destProvider: MigrationProvider): string | null {
  if (sourceProvider === destProvider) return sourceKey;
  if (sourceProvider === "local") {
    // local "sub/name" → object-store "uploads/sub/name"
    return `uploads/${sourceKey}`;
  }
  if (destProvider === "local") {
    // object-store "uploads/sub/name" → local "sub/name"
    return sourceKey.startsWith("uploads/") ? sourceKey.slice("uploads/".length) : null;
  }
  // r2 ↔ bunny share the "uploads/" convention — same key.
  return sourceKey;
}

/** The canonical public URL an asset should carry on a destination provider
 *  (site-relative for local, absolute https otherwise). */
export function canonicalUrlFor(destProvider: MigrationProvider, destKey: string): string | null {
  try {
    if (destProvider === "local") return `/uploads/${destKey}`;
    if (!providerConfigured(destProvider)) return null;
    return publicUrlFor(destProvider, destKey);
  } catch {
    return null;
  }
}

/* -------------------------------------------------------------- eligibility */

export type PlanItem = {
  assetId: string;
  storageKey: string;
  byteSize: number | null;
  destinationKey: string;
};

export type SkippedItem = { assetId: string; storageKey: string; reason: string };

export type MigrationPlan = {
  source: MigrationProvider;
  destination: MigrationProvider;
  activeProvider: "local" | "r2" | "bunny";
  sourceConfigured: boolean;
  destinationConfigured: boolean;
  sameProvider: boolean;
  /** Scope filter applied (subdirectory prefix) — null when unscoped. */
  keyPrefix: string | null;
  eligible: PlanItem[];
  skipped: SkippedItem[];
  totalObjects: number;
  totalBytes: number;
  unknownSizeObjects: number;
  warnings: string[];
  notes: string[];
};

/** Validate an optional migration scope prefix (a subdirectory prefix like
 *  "campaigns/" — the same strict segment charset as storage keys). */
export function migrationKeyPrefix(raw: string | null | undefined): string | null {
  const value = (raw ?? "").trim().replace(/\/+$/, "");
  if (value === "") return null;
  const segments = value.split("/");
  for (const s of segments) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(s)) {
      throw new ApiError(400, "VALIDATION", `Invalid keyPrefix segment "${s}"`);
    }
  }
  return value;
}

/** Dry-run inventory — READ-ONLY, zero writes, zero network calls. */
export async function planMigration(
  source: MigrationProvider,
  destination: MigrationProvider,
  opts: { keyPrefix?: string | null } = {}
): Promise<MigrationPlan> {
  const keyPrefix = migrationKeyPrefix(opts.keyPrefix ?? null);
  const plan: MigrationPlan = {
    source,
    destination,
    activeProvider: activeStorageDriver(),
    sourceConfigured: providerConfigured(source),
    destinationConfigured: providerConfigured(destination),
    sameProvider: source === destination,
    keyPrefix,
    eligible: [],
    skipped: [],
    totalObjects: 0,
    totalBytes: 0,
    unknownSizeObjects: 0,
    warnings: [],
    notes: [],
  };

  if (plan.sameProvider) {
    plan.warnings.push("Source and destination are the same provider — migration is a no-op (refuse to run it).");
    return plan;
  }
  if (!plan.sourceConfigured) plan.warnings.push(`The SOURCE provider (${source}) is not configured — source objects cannot be read. Fix its env vars before migrating.`);
  if (!plan.destinationConfigured) plan.warnings.push(`The DESTINATION provider (${destination}) is not configured — objects cannot be written/verified. Fix its env vars before migrating.`);
  if (destination === "local" && plan.destinationConfigured) {
    plan.warnings.push("Migrating INTO the local filesystem moves media back onto the webhost disk — confirm persistent-disk + backup coverage for the uploads root before running.");
  }
  if (source === "local" && plan.activeProvider !== "local") {
    plan.warnings.push(`The ACTIVE storage mode is "${plan.activeProvider}" while the local directory is the migration SOURCE — new uploads continue landing on the active provider.`);
  }

  const assets = await db.mediaAsset.findMany({
    where: {
      storageProvider: source,
      status: "active",
      ...(keyPrefix ? { storageKey: { startsWith: keyPrefix } } : {}),
    },
    orderBy: { createdAt: "asc" },
    take: MAX_MIGRATION_ITEMS + 1,
  });

  if (assets.length > MAX_MIGRATION_ITEMS) {
    plan.warnings.push(`Eligible assets exceed the per-job cap (${MAX_MIGRATION_ITEMS}) — the inventory below is truncated; migrate in batches by date range after splitting.`);
  }

  for (const asset of assets.slice(0, MAX_MIGRATION_ITEMS)) {
    const destKey = destinationKeyFor(source, asset.storageKey, destination);
    if (!destKey) {
      plan.skipped.push({ assetId: asset.id, storageKey: asset.storageKey, reason: "Source key cannot be represented on the destination key convention" });
      continue;
    }
    try {
      assertSafeObjectKey(destKey);
    } catch (e) {
      plan.skipped.push({ assetId: asset.id, storageKey: asset.storageKey, reason: e instanceof Error ? e.message : "Destination key rejected by safety guards" });
      continue;
    }
    if (asset.byteSize != null && asset.byteSize > MAX_MIGRATION_OBJECT_BYTES) {
      plan.skipped.push({ assetId: asset.id, storageKey: asset.storageKey, reason: `Object exceeds the migration per-object cap (${asset.byteSize} > ${MAX_MIGRATION_OBJECT_BYTES} bytes)` });
      continue;
    }
    // Destination-key collision: an existing registry row already owns the
    // destination identity (e.g. a previous partial migration) — skip loudly.
    const collision = await db.mediaAsset.findUnique({
      where: { storageProvider_storageKey: { storageProvider: destination, storageKey: destKey } },
      select: { id: true },
    });
    if (collision) {
      plan.skipped.push({ assetId: asset.id, storageKey: asset.storageKey, reason: `Destination identity (${destination}:"${destKey}") is already registered to another asset row` });
      continue;
    }
    const byteSize = asset.byteSize != null ? Number(asset.byteSize) : null;
    plan.eligible.push({ assetId: asset.id, storageKey: asset.storageKey, byteSize, destinationKey: destKey });
    if (byteSize != null) plan.totalBytes += byteSize;
    else plan.unknownSizeObjects += 1;
  }

  plan.totalObjects = plan.eligible.length;
  if (keyPrefix) {
    plan.notes.push(`Scope: only keys under "${keyPrefix}/" are included in this migration.`);
  }
  plan.notes.push(
    "Dry run — zero writes, zero network calls. Source objects are never deleted by a migration; they stay intact through the migration AND the rollback window."
  );
  plan.notes.push(
    "Business-row URLs referencing migrated assets are rewritten to the destination-canonical URL (journaled old→new in MediaUrlRewrite); site-relative /uploads URLs additionally keep working through the permanent 308 redirect layer because every provider shares the uploads/ key convention."
  );
  return plan;
}

/* ------------------------------------------------------ URL rewrite engine */

export type RewriteHit = {
  model: string;
  entityType: string;
  entityId: string;
  fieldName: string;
  oldUrl: string;
  newUrl: string;
};

/** All business rows whose URL resolves to the given asset (same candidate
 *  key logic as the lifecycle's reference verification — the full scanned
 *  field set, any managed provider pattern). */
export async function findRowsReferencingAsset(asset: {
  storageProvider: string;
  storageKey: string;
}): Promise<{ model: string; entityType: string; entityId: string; fieldName: string; url: string }[]> {
  const localKey = asset.storageProvider === "local" ? asset.storageKey : null;
  const segment = asset.storageProvider === "local" ? asset.storageKey : asset.storageKey.replace(/^uploads\//, "");
  const objectKey = asset.storageProvider === "local" ? `uploads/${asset.storageKey}` : asset.storageKey;
  const candidates = new Set<string>();
  if (localKey) candidates.add(localKey);
  if (objectKey) candidates.add(objectKey);
  if (segment) {
    candidates.add(segment);
    candidates.add(`uploads/${segment}`);
  }

  const hits: { model: string; entityType: string; entityId: string; fieldName: string; url: string }[] = [];
  for (const spec of SCANNED_FIELDS) {
    const select: Record<string, boolean> = { id: true };
    for (const f of spec.fields) select[f] = true;
    const rows = await (db as any)[spec.model].findMany({ select });
    for (const row of rows as Record<string, unknown>[]) {
      for (const field of spec.fields) {
        const raw = row[field];
        if (typeof raw !== "string" || raw === "") continue;
        const keys = canonicalKeysForUrl(raw);
        if (!keys) continue;
        const matched =
          (keys.localKey && candidates.has(keys.localKey)) ||
          (keys.r2Key && candidates.has(keys.r2Key)) ||
          (keys.bunnyKey && candidates.has(keys.bunnyKey));
        if (matched) {
          hits.push({ model: spec.model, entityType: spec.entityType, entityId: String(row.id), fieldName: field, url: raw });
        }
      }
    }
  }
  return hits;
}

/** Apply ONE business-row URL rewrite transactionally (row update + journal
 *  row in the same Prisma transaction). Returns false when the row's value
 *  changed concurrently (its current value no longer matches the expected
 *  old URL — the rewrite is skipped, never stomped). */
export async function rewriteOne(
  jobId: string,
  mediaAssetId: string,
  model: string,
  entityId: string,
  fieldName: string,
  fromUrl: string,
  toUrl: string,
  direction: "forward" | "rollback"
): Promise<boolean> {
  return db.$transaction(async (tx) => {
    const row = await (tx as any)[model].findUnique({ where: { id: entityId }, select: { id: true, [fieldName]: true } });
    const current = row ? (row[fieldName] as string | null) : null;
    if (current !== fromUrl) {
      return false;
    }
    await (tx as any)[model].update({ where: { id: entityId }, data: { [fieldName]: toUrl } });
    await tx.mediaUrlRewrite.create({
      data: {
        jobId,
        mediaAssetId,
        entityType: modelToEntityType(model),
        entityId,
        fieldName,
        oldUrl: fromUrl,
        newUrl: toUrl,
        direction,
      },
    });
    return true;
  });
}

function modelToEntityType(model: string): string {
  const spec = SCANNED_FIELDS.find((s) => s.model === model);
  return spec?.entityType ?? model;
}

/* ------------------------------------------------------------ job creation */

export type CreateJobResult = {
  jobId: string;
  source: MigrationProvider;
  destination: MigrationProvider;
  totalObjects: number;
  totalBytes: number;
  skipped: number;
  status: string;
};

/** Create a migration job from the CURRENT eligible snapshot (optionally
 *  scoped to a key prefix). The caller is responsible for kicking the worker
 *  (ensureMigrationWorker) — creating the job performs ZERO object operations. */
export async function createMigrationJob(input: {
  source: MigrationProvider;
  destination: MigrationProvider;
  adminId: string;
  rollbackWindowHours?: number;
  keyPrefix?: string | null;
}): Promise<CreateJobResult> {
  const plan = await planMigration(input.source, input.destination, { keyPrefix: input.keyPrefix });
  if (plan.sameProvider) throw new ApiError(400, "SAME_PROVIDER", "Source and destination must differ.");
  if (!plan.sourceConfigured) throw new ApiError(409, "SOURCE_NOT_CONFIGURED", `The source provider (${input.source}) is not configured — its objects cannot be read.`);
  if (!plan.destinationConfigured) throw new ApiError(409, "DESTINATION_NOT_CONFIGURED", `The destination provider (${input.destination}) is not configured — objects cannot be written or verified.`);
  if (plan.eligible.length === 0) {
    throw new ApiError(409, "NOTHING_ELIGIBLE", "No eligible assets to migrate (see the dry-run report for skip reasons).");
  }

  const job = await db.storageMigrationJob.create({
    data: {
      sourceProvider: input.source,
      destinationProvider: input.destination,
      startedByAdminId: input.adminId,
      status: "queued",
      totalObjects: plan.eligible.length,
      totalBytes: BigInt(plan.totalBytes),
      rollbackWindowHours: input.rollbackWindowHours ?? 168,
    },
  });

  // Batched item creation (Prisma createMany — one round trip per chunk).
  const chunkSize = 500;
  for (let i = 0; i < plan.eligible.length; i += chunkSize) {
    const chunk = plan.eligible.slice(i, i + chunkSize).map((e) => ({
      jobId: job.id,
      mediaAssetId: e.assetId,
      sourceProvider: input.source,
      sourceKey: e.storageKey,
      destinationProvider: input.destination,
      destinationKey: e.destinationKey,
      byteSize: e.byteSize ?? 0,
      status: "pending" as const,
    }));
    await db.storageMigrationItem.createMany({ data: chunk });
  }

  return {
    jobId: job.id,
    source: input.source,
    destination: input.destination,
    totalObjects: plan.eligible.length,
    totalBytes: plan.totalBytes,
    skipped: plan.skipped.length,
    status: "queued",
  };
}

/* ------------------------------------------------------------ job queries */

export type JobRow = {
  id: string;
  sourceProvider: string;
  destinationProvider: string;
  status: string;
  rollbackStatus: string;
  rollbackWindowHours: number;
  rollbackDeadline: string | null;
  startedByAdminId: string;
  startedAt: string;
  completedAt: string | null;
  totalObjects: number;
  successfulObjects: number;
  failedObjects: number;
  skippedObjects: number;
  totalBytes: number;
  verifiedBytes: number;
  progressPercent: number;
  lastActivityAt: string;
};

export async function listMigrationJobs(take = 50): Promise<JobRow[]> {
  const jobs = await db.storageMigrationJob.findMany({ orderBy: { startedAt: "desc" }, take });
  return jobs.map(toJobRow);
}

export function toJobRow(job: {
  id: string;
  sourceProvider: string;
  destinationProvider: string;
  status: string;
  rollbackStatus: string;
  rollbackWindowHours: number;
  startedByAdminId: string;
  startedAt: Date;
  completedAt: Date | null;
  totalObjects: number;
  successfulObjects: number;
  failedObjects: number;
  skippedObjects: number;
  totalBytes: bigint;
  verifiedBytes: bigint;
  progressPercent: number;
  lastActivityAt: Date;
}): JobRow {
  return {
    id: job.id,
    sourceProvider: job.sourceProvider,
    destinationProvider: job.destinationProvider,
    status: job.status,
    rollbackStatus: job.rollbackStatus,
    rollbackWindowHours: job.rollbackWindowHours,
    rollbackDeadline: job.completedAt
      ? new Date(job.completedAt.getTime() + job.rollbackWindowHours * 3_600_000).toISOString()
      : null,
    startedByAdminId: job.startedByAdminId,
    startedAt: job.startedAt.toISOString(),
    completedAt: job.completedAt?.toISOString() ?? null,
    totalObjects: job.totalObjects,
    successfulObjects: job.successfulObjects,
    failedObjects: job.failedObjects,
    skippedObjects: job.skippedObjects,
    totalBytes: Number(job.totalBytes),
    verifiedBytes: Number(job.verifiedBytes),
    progressPercent: job.progressPercent,
    lastActivityAt: job.lastActivityAt.toISOString(),
  };
}

export type JobItemRow = {
  id: string;
  mediaAssetId: string;
  sourceKey: string;
  destinationKey: string;
  byteSize: number;
  status: string;
  attempts: number;
  error: string | null;
  checksumSource: string | null;
  checksumDestination: string | null;
  checksumMatch: boolean | null;
  rewrittenUrls: number;
  startedAt: string | null;
  completedAt: string | null;
};

export async function jobItems(jobId: string, page: { skip: number; take: number }, statusFilter?: string): Promise<{ items: JobItemRow[]; total: number }> {
  const where: { jobId: string; status?: string } = { jobId };
  if (statusFilter && statusFilter !== "all") where.status = statusFilter;
  const [items, total] = await Promise.all([
    db.storageMigrationItem.findMany({ where, orderBy: { createdAt: "asc" }, skip: page.skip, take: page.take }),
    db.storageMigrationItem.count({ where }),
  ]);
  return {
    items: items.map((i) => ({
      id: i.id,
      mediaAssetId: i.mediaAssetId,
      sourceKey: i.sourceKey,
      destinationKey: i.destinationKey,
      byteSize: i.byteSize,
      status: i.status,
      attempts: i.attempts,
      error: i.error,
      checksumSource: i.checksumSource,
      checksumDestination: i.checksumDestination,
      checksumMatch:
        i.checksumSource && i.checksumDestination ? i.checksumSource === i.checksumDestination : null,
      rewrittenUrls: i.rewrittenUrls,
      startedAt: i.startedAt?.toISOString() ?? null,
      completedAt: i.completedAt?.toISOString() ?? null,
    })),
    total,
  };
}

/* --------------------------------------------------------------- rollback */

export type RollbackOutcome = {
  jobId: string;
  rolledBackItems: number;
  skippedItems: number;
  destinationCleanup: { deleted: number; kept: number; errors: number };
  errors: string[];
};

/**
 * Rollback a completed/failed migration WITHIN its rollback window. For every
 * migrated item: reverse the URL rewrites (row updates journaled direction=
 * rollback — only when the row still carries the migrated URL), restore the
 * registry identity (provider/key/publicUrl), and best-effort delete OUR
 * destination copy (the source object was never touched). Returns per-item
 * detail; failures are recorded, never swallowed.
 */
export async function rollbackMigrationJob(input: { jobId: string; adminId: string }): Promise<RollbackOutcome> {
  const job = await db.storageMigrationJob.findUnique({ where: { id: input.jobId } });
  if (!job) throw new ApiError(404, "NOT_FOUND", "Migration job not found");
  if (!["completed", "failed"].includes(job.status)) {
    throw new ApiError(409, "NOT_ROLLBACKABLE", `Job status is "${job.status}" — rollback requires a completed or failed job`);
  }
  if (job.rollbackStatus === "completed") throw new ApiError(409, "ALREADY_ROLLED_BACK", "This job was already rolled back");
  if (job.rollbackStatus === "in_progress") throw new ApiError(409, "ROLLBACK_RUNNING", "A rollback is already in progress for this job");
  if (job.completedAt && Date.now() > job.completedAt.getTime() + job.rollbackWindowHours * 3_600_000) {
    throw new ApiError(409, "WINDOW_EXPIRED", `The rollback window (${job.rollbackWindowHours}h) has expired for this job`);
  }

  await db.storageMigrationJob.update({ where: { id: job.id }, data: { status: "rolling_back", rollbackStatus: "in_progress", rollbackAt: new Date() } });

  const items = await db.storageMigrationItem.findMany({ where: { jobId: job.id, status: "completed" } });
  const outcome: RollbackOutcome = { jobId: job.id, rolledBackItems: 0, skippedItems: 0, destinationCleanup: { deleted: 0, kept: 0, errors: 0 }, errors: [] };

  for (const item of items) {
    const asset = await db.mediaAsset.findUnique({ where: { id: item.mediaAssetId } });
    if (!asset) {
      outcome.skippedItems += 1;
      outcome.errors.push(`Item ${item.id}: asset row ${item.mediaAssetId} no longer exists — cannot restore`);
      continue;
    }

    // 1. Reverse URL rewrites (only rows still carrying the migrated URL).
    //    The Prisma model name is the journal's entityType with a lowercase
    //    first letter ("ProductImage" ↔ "productImage" — the SCANNED_FIELDS
    //    pairing, which is how the rewrite was written).
    const rewrites = await db.mediaUrlRewrite.findMany({ where: { jobId: job.id, mediaAssetId: item.mediaAssetId, direction: "forward" } });
    for (const rw of rewrites) {
      const model = rw.entityType.charAt(0).toLowerCase() + rw.entityType.slice(1);
      const restored = await rewriteOne(job.id, item.mediaAssetId, model, rw.entityId, rw.fieldName, rw.newUrl, rw.oldUrl, "rollback");
      if (!restored) outcome.errors.push(`Item ${item.id}: row ${rw.entityType}:${rw.entityId}.${rw.fieldName} no longer carries the migrated URL — left untouched`);
    }

    // 2. Restore the registry identity — refuse if the source identity was
    //    re-occupied meanwhile (a re-registration of the same key).
    const conflict = await db.mediaAsset.findFirst({
      where: { storageProvider: item.sourceProvider, storageKey: item.sourceKey, id: { not: asset.id } },
      select: { id: true },
    });
    if (conflict) {
      outcome.skippedItems += 1;
      outcome.errors.push(`Item ${item.id}: source identity (${item.sourceProvider}:"${item.sourceKey}") is now registered to a different asset — identity restore refused`);
      continue;
    }
    const restoredUrl = canonicalUrlFor(item.sourceProvider as MigrationProvider, item.sourceKey);
    await db.mediaAsset.update({
      where: { id: asset.id },
      data: { storageProvider: item.sourceProvider, storageKey: item.sourceKey, publicUrl: restoredUrl, fileCheckedAt: new Date() },
    });

    // 3. Best-effort delete OUR destination copy (the source was never
    //    touched — this only removes the duplicate we created).
    try {
      await deleteObject(item.destinationProvider as ObjectProvider, item.destinationKey);
      outcome.destinationCleanup.deleted += 1;
    } catch {
      // 404 (already gone) or provider failure — the copy is harmless
      // (immutable key) and now an unregistered object the orphan scan will
      // report; record honestly.
      outcome.destinationCleanup.errors += 1;
    }

    await db.storageMigrationItem.update({ where: { id: item.id }, data: { status: "rolled_back", completedAt: new Date(), error: null } });
    outcome.rolledBackItems += 1;
  }

  await db.storageMigrationJob.update({
    where: { id: job.id },
    data: {
      status: "rolled_back",
      rollbackStatus: "completed",
      rollbackAt: new Date(),
      lastActivityAt: new Date(),
    },
  });

  return outcome;
}

/** Recompute + persist job aggregates from its items (called by the runner
 *  after every item transition). */
export async function refreshJobAggregates(jobId: string): Promise<void> {
  const [statusGroup, verifiedAgg] = await Promise.all([
    db.storageMigrationItem.groupBy({ by: ["status"], where: { jobId }, _count: { _all: true } }),
    db.storageMigrationItem.aggregate({ where: { jobId, status: "completed" }, _sum: { byteSize: true } }),
  ]);
  const countOf = (s: string) => Number(statusGroup.find((g) => g.status === s)?._count._all ?? 0);
  const completed = countOf("completed");
  const failed = countOf("failed");
  const skipped = countOf("skipped");
  const inFlight = countOf("pending") + countOf("in_progress") + countOf("copied") + countOf("verified") + countOf("delivered");

  const job = await db.storageMigrationJob.findUnique({ where: { id: jobId } });
  if (!job) return;
  const progress = job.totalObjects > 0 ? Math.min(100, Math.round(((completed + skipped) / job.totalObjects) * 100)) : 0;
  const finished = inFlight === 0;
  const nextStatus = finished ? (failed > 0 ? "failed" : "completed") : job.status === "paused" ? "paused" : "running";
  await db.storageMigrationJob.update({
    where: { id: jobId },
    data: {
      successfulObjects: completed,
      failedObjects: failed,
      skippedObjects: skipped,
      verifiedBytes: verifiedAgg._sum.byteSize ?? BigInt(0),
      progressPercent: progress,
      status: nextStatus,
      completedAt: finished ? new Date() : job.completedAt,
      lastActivityAt: new Date(),
    },
  });
}
