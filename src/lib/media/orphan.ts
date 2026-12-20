// ============================================================================
// src/lib/media/orphan.ts — PHASE 2B orphan detection & garbage collection
// (spec §6).
// ----------------------------------------------------------------------------
// SERVER-ONLY. READ-ONLY detection with strictly SEPARATE classifications:
//   A. verified orphan   — scanned (fresh) + zero references + object EXISTS
//                          (verified right now, both directions proven).
//   B. potential orphan  — zero references but coverage incomplete/stale, or
//                          the object was not/could not be checked this run.
//   C. missing object   — registry row whose provider object does NOT exist.
//   D. unknown refs     — referenceScanStatus pending/partial (never scanned
//                          by a completed full pass — zero refs would prove
//                          nothing here).
//   E. pending reg       — status registration_pending (stored-but-unindexed
//                          upload gap class).
// Physical objects without registry rows are counted from the ACTIVE
// provider's bounded inventory (local walk / r2 ListObjectsV2 / bunny JSON
// listing — inventory for unconfigured providers is reported as unavailable,
// never guessed).
//
// GARBAGE COLLECTION: disabled by default (Setting media.gc.enabled, default
// false). Enqueueing is an explicit, cap-bounded, audited admin action that
// puts VERIFIED orphans (past the configured unreferenced-age threshold)
// through the SAME deletion pipeline as manual deletions — pending state,
// grace window, privileged confirmation. There is NO background deletion
// anywhere in this module: nothing here deletes a byte, ever.
//
// HONESTY RULE: the dry-run report is a snapshot with a truncated-flag on
// every bounded surface; totals are lower bounds where truncation occurred.
// ============================================================================

import { db } from "@/lib/db";
import { ApiError } from "@/lib/api";
import type { MediaAsset } from "@prisma/client";
import { statObject, listObjects, providerConfigured, type ObjectProvider } from "@/lib/storage/objects";
import { activeStorageDriver } from "./config";
import { deletionEligibility, requestDeletion, verifyAssetReferences } from "./lifecycle";

/* ------------------------------------------------------------- constants */

const SETTING_GC_ENABLED = "media.gc.enabled";
const SETTING_GC_MIN_AGE_HOURS = "media.gc.min_unreferenced_hours";
const DEFAULT_GC_MIN_AGE_HOURS = 168;
const DEFAULT_OBJECT_CHECK_LIMIT = 200;
const INVENTORY_CAP = { maxEntries: 2000, maxMs: 30_000 };

/* ----------------------------------------------------------------- report */

export type OrphanAssetRow = {
  assetId: string;
  provider: string;
  storageKey: string;
  byteSize: number | null;
  referenceScanStatus: string;
  referenceScannedAt: string | null;
  status: string;
  objectChecked: boolean;
  objectExists: boolean | null;
};

export type OrphanReport = {
  ranAt: string;
  durationMs: number;
  /** Physical objects inventoried on the active provider (bounded). */
  filesInspected: number | null;
  inventoryTruncated: boolean;
  /** Registry rows under managed providers. */
  registeredObjects: number;
  /** Physical objects with no registry row (active provider, bounded). */
  unregisteredObjects: number | null;
  unregisteredSample: { key: string; bytes: number }[];
  unregisteredBytes: number | null;
  /** Registry rows with ≥1 verified reference. */
  referencedObjects: number;
  /** A */ verifiedOrphans: number;
  /** B */ potentialOrphans: number;
  /** C */ missingObjects: number;
  /** D */ unknownReferenceStatus: number;
  /** E */ pendingRegistration: number;
  /** Bytes across A+B+C classes (registry-known bytes). */
  affectedBytes: number;
  verifiedOrphanList: OrphanAssetRow[];
  potentialOrphanList: OrphanAssetRow[];
  missingList: OrphanAssetRow[];
  objectChecks: { performed: number; errors: number; skipped: number };
  objectCheckLimit: number;
  scanAgeHours: number | null;
  notes: string[];
};

function managedProvider(provider: string): ObjectProvider | null {
  if (provider === "local" || provider === "r2" || provider === "bunny") return provider;
  return null;
}

/**
 * The orphan dry-run scan. READ-ONLY apart from nothing — it does not even
 * update registry statuses; it reports what IS. `verifyObjects` controls the
 * existence spot-checks (a bounded set of stat calls on the objects' real
 * providers).
 */
export async function runOrphanScan(opts: { verifyObjects?: boolean } = {}): Promise<OrphanReport> {
  const t0 = Date.now();
  const verifyObjects = opts.verifyObjects !== false;
  const active = activeStorageDriver();
  const notes: string[] = [];
  const objectCheckLimit = DEFAULT_OBJECT_CHECK_LIMIT;

  // ---- registry-side classes (single grouped queries; no N+1) -------------
  const [totalManaged, referencedCount, pendingScanCount, partialScanCount, pendingRegCount, statusGroup, unreferencedRows] =
    await Promise.all([
      db.mediaAsset.count({ where: { storageProvider: { in: ["local", "r2", "bunny"] } } }),
      db.mediaAsset.count({ where: { references: { some: { referenceStatus: "verified" } } } }),
      db.mediaAsset.count({ where: { referenceScanStatus: "pending" } }),
      db.mediaAsset.count({ where: { referenceScanStatus: "partial" } }),
      db.mediaAsset.count({ where: { status: "registration_pending" } }),
      db.mediaAsset.groupBy({ by: ["status"], _count: { _all: true } }),
      db.mediaAsset.findMany({
        where: {
          storageProvider: { in: ["local", "r2", "bunny"] },
          status: { in: ["active", "orphaned"] },
          referenceScanStatus: "scanned",
          references: { none: { referenceStatus: "verified" } },
        },
        orderBy: { byteSize: "desc" },
        take: 2000,
      }),
    ]);

  const missingStatusCount = Number(statusGroup.find((g) => g.status === "missing")?._count._all ?? 0);

  // Scan-age evidence: newest completed full scan (the freshest coverage
  // proof the unreferenced verdicts can rely on).
  let scanAgeHours: number | null = null;
  const latestScanned = await db.mediaAsset.aggregate({
    _max: { referenceScannedAt: true },
    where: { referenceScanStatus: "scanned" },
  });
  if (latestScanned._max.referenceScannedAt) {
    scanAgeHours = (Date.now() - latestScanned._max.referenceScannedAt.getTime()) / 3_600_000;
  }

  // ---- object existence spot-checks over the unreferenced candidates -----
  const verifiedOrphanList: OrphanAssetRow[] = [];
  const potentialOrphanList: OrphanAssetRow[] = [];
  const missingList: OrphanAssetRow[] = [];
  let performed = 0;
  let errors = 0;

  const scannedFresh = scanAgeHours != null && scanAgeHours <= 24;

  for (const asset of unreferencedRows) {
    if (!verifyObjects || performed >= objectCheckLimit) {
      potentialOrphanList.push(rowOf(asset, false, null));
      continue;
    }
    const provider = managedProvider(asset.storageProvider);
    if (!provider) {
      potentialOrphanList.push(rowOf(asset, false, null));
      continue;
    }
    performed += 1;
    try {
      const stat = await statObject(provider, asset.storageKey);
      if (stat !== null) {
        const freshEnough = asset.referenceScannedAt
          ? (Date.now() - asset.referenceScannedAt.getTime()) / 3_600_000 <= 24
          : false;
        if (freshEnough && scannedFresh) verifiedOrphanList.push(rowOf(asset, true, true));
        else potentialOrphanList.push(rowOf(asset, true, true));
      } else {
        missingList.push(rowOf(asset, true, false));
      }
    } catch {
      errors += 1;
      potentialOrphanList.push(rowOf(asset, true, null));
    }
  }

  // Registered rows ALREADY carrying status "missing" (found by an earlier
  // backfill verify pass) count as class C too — they're registry rows whose
  // object is absent. Sample them into the list without re-checking.
  const alreadyMissing = await db.mediaAsset.findMany({
    where: { status: "missing", storageProvider: { in: ["local", "r2", "bunny"] } },
    take: 50,
  });
  for (const m of alreadyMissing) missingList.push(rowOf(m, false, false));

  // ---- physical inventory of the ACTIVE provider (unregistered objects) --
  let filesInspected: number | null = null;
  let inventoryTruncated = false;
  let unregisteredObjects: number | null = null;
  let unregisteredBytes: number | null = null;
  const unregisteredSample: { key: string; bytes: number }[] = [];

  if (providerConfigured(active)) {
    try {
      const inventory = await listObjects(active, INVENTORY_CAP);
      filesInspected = inventory.entries.length;
      inventoryTruncated = inventory.truncated;
      const registeredKeys = new Set(
        (await db.mediaAsset.findMany({ where: { storageProvider: active }, select: { storageKey: true } })).map((a) => a.storageKey)
      );
      const unregistered = inventory.entries.filter((e) => !registeredKeys.has(e.key));
      unregisteredObjects = unregistered.length;
      unregisteredBytes = unregistered.reduce((acc, e) => acc + e.bytes, 0);
      for (const e of unregistered.slice(0, 50)) unregisteredSample.push({ key: e.key, bytes: e.bytes });
      if (inventory.truncated) {
        notes.push(`Physical inventory truncated at the safety cap (${INVENTORY_CAP.maxEntries} entries / ${INVENTORY_CAP.maxMs / 1000}s) — unregistered counts are lower bounds.`);
      }
    } catch (e) {
      notes.push(`Physical inventory of the active provider (${active}) failed (${e instanceof Error ? e.name : "inventory error"}) — unregistered-object counts are unavailable for this run.`);
      unregisteredObjects = null;
      unregisteredBytes = null;
    }
  } else {
    notes.push(`Active provider "${active}" is not configured for object inventory — unregistered-object detection is unavailable (run inventory after configuring the provider).`);
  }

  const bytesOf = (rows: OrphanAssetRow[]): number =>
    rows.reduce((acc, r) => acc + (r.byteSize ?? 0), 0);

  if (!verifyObjects) {
    notes.push("Object existence spot-checks were disabled for this run — verified-orphan classification is unavailable (all unreferenced candidates remain potential orphans).");
  }
  if (performed >= objectCheckLimit && unreferencedRows.length > objectCheckLimit) {
    notes.push(`Object spot-checks capped at ${objectCheckLimit} of ${unreferencedRows.length} unreferenced candidates — the remainder is classified as potential orphans (never verified).`);
  }
  notes.push("Read-only report: no statuses were changed and nothing was deleted. Zero references is NOT proof of deletability by itself — verified orphans are deletion CANDIDATES only.");

  return {
    ranAt: new Date().toISOString(),
    durationMs: Date.now() - t0,
    filesInspected,
    inventoryTruncated,
    registeredObjects: totalManaged,
    unregisteredObjects,
    unregisteredSample,
    unregisteredBytes,
    referencedObjects: referencedCount,
    verifiedOrphans: verifiedOrphanList.length,
    potentialOrphans: potentialOrphanList.length,
    missingObjects: missingList.length + missingStatusCount,
    unknownReferenceStatus: pendingScanCount + partialScanCount,
    pendingRegistration: pendingRegCount,
    affectedBytes: bytesOf(verifiedOrphanList) + bytesOf(potentialOrphanList) + bytesOf(missingList),
    verifiedOrphanList: verifiedOrphanList.slice(0, 100),
    potentialOrphanList: potentialOrphanList.slice(0, 100),
    missingList: missingList.slice(0, 100),
    objectChecks: { performed, errors, skipped: Math.max(0, unreferencedRows.length - performed) },
    objectCheckLimit,
    scanAgeHours: scanAgeHours != null ? Math.round(scanAgeHours) : null,
    notes,
  };
}

function rowOf(asset: MediaAsset, objectChecked: boolean, objectExists: boolean | null): OrphanAssetRow {
  return {
    assetId: asset.id,
    provider: asset.storageProvider,
    storageKey: asset.storageKey,
    byteSize: asset.byteSize != null ? Number(asset.byteSize) : null,
    referenceScanStatus: asset.referenceScanStatus,
    referenceScannedAt: asset.referenceScannedAt?.toISOString() ?? null,
    status: asset.status,
    objectChecked,
    objectExists,
  };
}

/* --------------------------------------------------- garbage collection */

export type GcSettings = { enabled: boolean; minUnreferencedHours: number };

async function gcSettings(): Promise<GcSettings> {
  const [enabledRow, minAgeRow] = await Promise.all([
    db.setting.findUnique({ where: { key: SETTING_GC_ENABLED }, select: { valueJson: true } }),
    db.setting.findUnique({ where: { key: SETTING_GC_MIN_AGE_HOURS }, select: { valueJson: true } }),
  ]);
  let enabled = false;
  try {
    enabled = enabledRow ? JSON.parse(enabledRow.valueJson) === true : false;
  } catch {
    enabled = false;
  }
  let minUnreferencedHours = DEFAULT_GC_MIN_AGE_HOURS;
  try {
    const v = minAgeRow ? JSON.parse(minAgeRow.valueJson) : null;
    if (typeof v === "number" && Number.isFinite(v) && v >= 1 && v <= 24 * 90) minUnreferencedHours = v;
  } catch {
    /* default */
  }
  return { enabled, minUnreferencedHours };
}

export type GcEnqueueResult = {
  gcEnabled: boolean;
  minUnreferencedHours: number;
  enqueued: { assetId: string; storageKey: string }[];
  skipped: { assetId: string; storageKey: string; reason: string }[];
  cap: number;
  notes: string[];
};

/**
 * GC ENQUEUE (explicit admin action — spec §6: "automatic garbage collection
 * must remain disabled by default" + "no silent background deletion"). Puts
 * VERIFIED orphans through the SAME deletion pipeline (request → grace →
 * privileged confirmation): it only creates pending_deletion requests with
 * channel "gc". Nothing is deleted here.
 *
 * Qualification mirrors the manual gate PLUS the GC-specific age threshold:
 * the unreferenced state itself must be at least minUnreferencedHours old
 * (evidenced by referenceScannedAt) AND re-verified fresh right now, and the
 * object must exist.
 */
export async function enqueueVerifiedOrphansForDeletion(input: {
  adminId: string;
  reason: string;
  cap?: number;
}): Promise<GcEnqueueResult> {
  const settings = await gcSettings();
  if (!settings.enabled) {
    throw new ApiError(
      409,
      "GC_DISABLED",
      "Garbage collection is disabled (Setting media.gc.enabled=false). It must be deliberately enabled by an operator before any GC enqueue — there is no automatic deletion."
    );
  }

  const reason = input.reason.trim();
  if (reason.length < 10 || reason.length > 500) {
    throw new ApiError(400, "VALIDATION", "A GC reason of 10-500 characters is required (recorded permanently in the ledger)");
  }

  const cap = Math.min(Math.max(input.cap ?? 50, 1), 100);
  const candidates = await db.mediaAsset.findMany({
    where: {
      storageProvider: { in: ["local", "r2", "bunny"] },
      status: { in: ["active", "orphaned"] },
      referenceScanStatus: "scanned",
      references: { none: { referenceStatus: "verified" } },
      referenceScannedAt: { lte: new Date(Date.now() - settings.minUnreferencedHours * 3_600_000) },
    },
    orderBy: { byteSize: "desc" },
    take: cap * 3, // room for skips; the cap bounds actual enqueues
  });

  const enqueued: { assetId: string; storageKey: string }[] = [];
  const skipped: { assetId: string; storageKey: string; reason: string }[] = [];

  for (const asset of candidates) {
    if (enqueued.length >= cap) break;
    const provider = managedProvider(asset.storageProvider);
    if (!provider) {
      skipped.push({ assetId: asset.id, storageKey: asset.storageKey, reason: `provider "${asset.storageProvider}" is not managed` });
      continue;
    }
    // Fresh re-verification — zero references RIGHT NOW (the age threshold
    // proves the state is old, this proves it is still true).
    const verdict = await verifyAssetReferences(asset);
    if (verdict.verifiedCount > 0) {
      skipped.push({ assetId: asset.id, storageKey: asset.storageKey, reason: `${verdict.verifiedCount} live reference(s) found on fresh verification` });
      continue;
    }
    try {
      const stat = await statObject(provider, asset.storageKey);
      if (stat === null) {
        skipped.push({ assetId: asset.id, storageKey: asset.storageKey, reason: "object does not exist (missing — not GC-eligible)" });
        continue;
      }
    } catch (e) {
      skipped.push({ assetId: asset.id, storageKey: asset.storageKey, reason: `object check failed (${e instanceof Error ? e.name : "error"})` });
      continue;
    }
    try {
      await requestDeletion({ assetId: asset.id, reason, adminId: input.adminId, channel: "gc" });
      enqueued.push({ assetId: asset.id, storageKey: asset.storageKey });
    } catch (e) {
      const detail = e instanceof ApiError ? e.message : e instanceof Error ? e.name : "request failed";
      skipped.push({ assetId: asset.id, storageKey: asset.storageKey, reason: detail });
    }
  }

  const notes = [
    "Enqueue only: every item entered pending_deletion with the standard grace window and REQUIRES the same privileged confirmation (password + MFA + typed confirmation) as manual deletions.",
    "Nothing has been deleted. Source of candidates: verified orphans past the unreferenced-age threshold, re-verified fresh at enqueue time.",
  ];

  return { gcEnabled: true, minUnreferencedHours: settings.minUnreferencedHours, enqueued, skipped, cap, notes };
}

export { gcSettings as readGcSettings };
