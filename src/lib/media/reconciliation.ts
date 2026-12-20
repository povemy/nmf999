// ============================================================================
// src/lib/media/reconciliation.ts — Phase 1 backfill + reference reconciliation.
// ----------------------------------------------------------------------------
// SERVER-ONLY. Two explicitly NON-DESTRUCTIVE operations:
//
//  runBackfill({ dryRun })   — discovers files in the MANAGED uploads root
//    (public/uploads — never repo asset dirs), validates each (magic bytes,
//    size, extension whitelist), and registers them with source
//    "legacy_backfill" using the file's mtime as the preserved historical
//    timestamp. Dry-run inventories everything with ZERO database writes.
//    Apply also verifies presence: registered local assets whose key is no
//    longer on disk flip to status "missing" (and back to "active" when a
//    file reappears). Idempotent — reruns never duplicate rows.
//
//  runReconciliation()      — scans every SUPPORTED media-bearing business
//    field (ProductImage.url, ProductVariant.imageUrl, Store.logoUrl /
//    bannerUrl, ShopperUser.avatarUrl, Campaign.banner*Url / thumbnailUrl,
//    MarketplaceBanner.imageUrl, Category.imageUrl, SeoMeta.ogImage,
//    AffiliateProfile.avatarUrl — PHASE 2B adds Shipment.labelUrl and
//    ShipmentEvent.proofImageUrl after the spec §4 coverage audit: both are
//    plain URL columns that can hold managed /uploads objects and were the
//    only uncovered media-bearing fields in the schema. Base64 evidence
//    (ReturnRequest.evidenceJson et al.) stays OUT — data URIs are not
//    managed-storage objects and their migration is a later phase), matches
//    values against the registry via canonical storage keys
//    (lib/media/references.ts — trusted DB values and known provider URL
//    patterns only; nothing is ever fetched), records / refreshes verified
//    references against ANY managed provider (local / r2 / bunny — PHASE 2B:
//    migrated assets live under the destination provider's key convention),
//    flips vanished URLs' rows to "stale" (append-only history), and marks
//    every covered asset's scan status.
//
// Bounded: hard caps on walk file count + wall-clock; no repo static assets;
// no external fetches; no business-row writes; no deletions anywhere.
// ============================================================================

import { promises as fs, constants as fsConstants } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { db } from "@/lib/db";
import { activeStorageDriver, mediaUploadsRoot } from "./config";
import { registerAsset, markRegistryRun } from "./registry";
import { imageDimensions, sniffImageMime } from "./image-meta";
import { canonicalKeysForUrl, classifyUnmatchedUrl, recordReference } from "./references";

/* ------------------------------------------------------------- constants */

/** Managed-media extensions the seam's two write sites can ever produce. */
const BACKFILL_EXT_WHITELIST = new Set(["png", "jpg", "jpeg", "webp", "gif"]);
/** A single backfill-eligible file must be hashable in one read — anything
 *  larger is inventoried as skipped, never blindly registered. */
const MAX_VALIDATABLE_BYTES = 16 * 1024 * 1024;
const MAX_FILES = 100_000;
const MAX_WALK_MS = 20_000;

/* ---------------------------------------------------------------- backfill */

export type BackfillFileOutcome = {
  storageKey: string;
  bytes: number;
  mime: string | null;
  outcome: "would_register" | "registered" | "duplicate" | "skipped_unsupported" | "skipped_oversize" | "skipped_unknown_signature" | "error";
  error?: string;
};

export type BackfillResult = {
  dryRun: boolean;
  /** The ACTIVE driver the run executed under ("bunny" notes a local-
   *  directory backfill does not apply — the note says so). */
  provider: "local" | "r2" | "bunny";
  root: string;
  accessible: boolean;
  accessError: string | null;
  scannedFiles: number;
  eligible: number;
  registered: number;
  duplicates: number;
  wouldRegister: number;
  skipped: { unsupported: number; oversize: number; unknownSignature: number; errors: number };
  missingMarked: number;
  missingRestored: number;
  truncated: boolean;
  walkError: string | null;
  files: BackfillFileOutcome[];
  startedAt: string;
  durationMs: number;
  notes: string[];
};

type WalkedFile = { abs: string; rel: string; size: number; mtime: Date };

/** Symlink-free, .gitkeep-free recursive walk of the managed uploads root. */
async function walkManagedRoot(root: string): Promise<{ files: WalkedFile[]; truncated: boolean; walkError: string | null }> {
  const files: WalkedFile[] = [];
  let truncated = false;
  let walkError: string | null = null;
  const started = Date.now();
  const stack: string[] = [root];
  try {
    while (stack.length > 0) {
      if (files.length >= MAX_FILES || Date.now() - started > MAX_WALK_MS) {
        truncated = true;
        break;
      }
      const dir = stack.pop() as string;
      const entries = await fs.readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue; // never follow links out of the managed tree
        if (entry.isDirectory()) {
          stack.push(path.join(dir, entry.name));
          continue;
        }
        if (!entry.isFile()) continue;
        const name = entry.name.toLowerCase();
        if (name === ".gitkeep" || name.startsWith(".ds_store")) continue;
        const abs = path.join(dir, entry.name);
        try {
          const st = await fs.stat(abs);
          files.push({ abs, rel: path.relative(root, abs).split(path.sep).join("/"), size: Number(st.size) || 0, mtime: st.mtime });
        } catch {
          /* stat failure — skip the file (counted as nothing) */
        }
      }
    }
  } catch (e) {
    walkError = e instanceof Error ? `Walk stopped: ${e.name} — ${e.message}` : "Walk stopped for an unknown reason";
  }
  return { files, truncated, walkError };
}

function extOf(rel: string): string {
  return rel.split("/").pop()?.split(".").pop()?.toLowerCase() ?? "";
}

/**
 * Backfill the managed uploads directory into the registry. dryRun=true
 * inventories + validates + duplicate-detects with ZERO writes; dryRun=false
 * registers idempotently and verifies presence of already-registered keys.
 */
export async function runBackfill(opts: { dryRun: boolean }): Promise<BackfillResult> {
  const startedAt = new Date();
  const t0 = Date.now();
  const root = mediaUploadsRoot();
  const provider = activeStorageDriver();
  const result: BackfillResult = {
    dryRun: opts.dryRun,
    provider,
    root,
    accessible: false,
    accessError: null,
    scannedFiles: 0,
    eligible: 0,
    registered: 0,
    duplicates: 0,
    wouldRegister: 0,
    skipped: { unsupported: 0, oversize: 0, unknownSignature: 0, errors: 0 },
    missingMarked: 0,
    missingRestored: 0,
    truncated: false,
    walkError: null,
    files: [],
    startedAt: startedAt.toISOString(),
    durationMs: 0,
    notes: [],
  };

  try {
    await fs.access(root, fsConstants.R_OK);
    result.accessible = true;
  } catch (e) {
    result.accessible = false;
    result.accessError =
      e && typeof e === "object" && "code" in e && (e as { code?: string }).code === "ENOENT"
        ? "Managed uploads directory does not exist (nothing to backfill)"
        : `Uploads directory not readable (${e instanceof Error ? e.name : "access error"})`;
    result.durationMs = Date.now() - t0;
    result.notes.push("No files could be inventoried — nothing was registered or modified.");
    return result;
  }

  if (provider !== "local") {
    // The r2/bunny drivers keep bytes in object storage; the local directory
    // is NOT their source of truth. Phase 1 backfill covers the local driver
    // only (honest, not half-invented).
    result.notes.push(`Active provider is "${provider}" — local-directory backfill does not apply; object-store inventory needs a future authorized phase.`);
    result.durationMs = Date.now() - t0;
    return result;
  }

  const { files, truncated, walkError } = await walkManagedRoot(root);
  result.truncated = truncated;
  result.walkError = walkError;
  result.scannedFiles = files.length;

  const existingKeys = new Set(
    (await db.mediaAsset.findMany({ where: { storageProvider: "local" }, select: { storageKey: true, status: true } })).map((a) => a.storageKey)
  );
  const onDiskKeys = new Set<string>();

  for (const file of files) {
    const ext = extOf(file.rel);
    if (!BACKFILL_EXT_WHITELIST.has(ext)) {
      result.skipped.unsupported += 1;
      result.files.push({ storageKey: file.rel, bytes: file.size, mime: null, outcome: "skipped_unsupported" });
      continue;
    }
    if (file.size > MAX_VALIDATABLE_BYTES) {
      result.skipped.oversize += 1;
      result.files.push({ storageKey: file.rel, bytes: file.size, mime: null, outcome: "skipped_oversize" });
      continue;
    }
    let bytes: Uint8Array;
    try {
      const buf = await fs.readFile(file.abs);
      bytes = new Uint8Array(buf);
    } catch (e) {
      result.skipped.errors += 1;
      result.files.push({ storageKey: file.rel, bytes: file.size, mime: null, outcome: "error", error: e instanceof Error ? e.name : "read error" });
      continue;
    }
    const mime = sniffImageMime(bytes);
    if (!mime) {
      result.skipped.unknownSignature += 1;
      result.files.push({ storageKey: file.rel, bytes: file.size, mime: null, outcome: "skipped_unknown_signature" });
      continue;
    }

    onDiskKeys.add(file.rel);
    result.eligible += 1;
    const duplicate = existingKeys.has(file.rel);
    const dims = imageDimensions(bytes, mime);

    if (opts.dryRun) {
      if (duplicate) result.duplicates += 1;
      else result.wouldRegister += 1;
      result.files.push({
        storageKey: file.rel,
        bytes: file.size,
        mime,
        outcome: duplicate ? "duplicate" : "would_register",
      });
      continue;
    }

    try {
      await registerAsset({
        storageProvider: "local",
        storageKey: file.rel,
        publicUrl: `/uploads/${file.rel}`,
        originalFilename: file.rel.split("/").pop() ?? null,
        mimeType: mime,
        byteSize: file.size,
        checksumSha256: createHash("sha256").update(bytes).digest("hex"),
        width: dims?.width ?? null,
        height: dims?.height ?? null,
        durationMs: null,
        ownerType: null,
        ownerId: null,
        source: "legacy_backfill",
        // Preserve the historical timestamp where it exists (file mtime).
        createdAt: file.mtime,
      });
      result.files.push({
        storageKey: file.rel,
        bytes: file.size,
        mime,
        outcome: duplicate ? "duplicate" : "registered",
      });
      if (duplicate) result.duplicates += 1;
      else result.registered += 1;
    } catch (e) {
      result.skipped.errors += 1;
      result.files.push({
        storageKey: file.rel,
        bytes: file.size,
        mime,
        outcome: "error",
        error: e instanceof Error ? `${e.name}: ${e.message}`.slice(0, 200) : "registration error",
      });
    }
  }

  if (!opts.dryRun) {
    // Presence verification for ALL local assets (also those registered in a
    // previous era): keys not on disk flip to "missing", "missing" keys that
    // reappeared flip back to "active". Non-destructive — status only.
    const localAssets = await db.mediaAsset.findMany({ where: { storageProvider: "local" }, select: { id: true, storageKey: true, status: true } });
    const toMissing = localAssets.filter((a) => !onDiskKeys.has(a.storageKey) && a.status !== "missing");
    const toActive = localAssets.filter((a) => onDiskKeys.has(a.storageKey) && a.status === "missing");
    if (toMissing.length > 0) {
      await db.mediaAsset.updateMany({ where: { id: { in: toMissing.map((a) => a.id) } }, data: { status: "missing", fileCheckedAt: startedAt } });
      result.missingMarked = toMissing.length;
    }
    if (toActive.length > 0) {
      await db.mediaAsset.updateMany({ where: { id: { in: toActive.map((a) => a.id) } }, data: { status: "active", fileCheckedAt: startedAt } });
      result.missingRestored = toActive.length;
    }
    await markRegistryRun("backfill");
  }

  if (result.dryRun) {
    result.notes.push("Dry run — no registry rows were created or modified.");
  } else {
    result.notes.push("Apply — registration is idempotent; re-running never duplicates assets.");
  }
  if (truncated) result.notes.push("Walk truncated at the safety cap — inventory is a lower bound; rerun after investigating the directory.");
  result.durationMs = Date.now() - t0;
  return result;
}

/* -------------------------------------------------------- reconciliation */

export type ReconcileResult = {
  assetsInRegistry: number;
  assetsScanned: number;
  scannedValues: number;
  matchedValues: number;
  newReferences: number;
  refreshedReferences: number;
  restoredReferences: number;
  staleMarked: number;
  unmatched: { external: number; repoStatic: number; dataUri: number; empty: number; relativeOther: number };
  referencedAssets: number;
  unreferencedScanned: number;
  unknownScanStatus: number;
  startedAt: string;
  durationMs: number;
  notes: string[];
};

/** A media-bearing business field the reconciliation service scans. Exported
 *  for the PHASE 2B lifecycle module's per-asset targeted verification (the
 *  deletion pipeline re-scans EXACTLY this field set before confirming). */
export const SCANNED_FIELDS = [
  { model: "productImage" as const, entityType: "ProductImage", fields: ["url"] as const },
  { model: "productVariant" as const, entityType: "ProductVariant", fields: ["imageUrl"] as const },
  { model: "store" as const, entityType: "Store", fields: ["logoUrl", "bannerUrl"] as const },
  { model: "shopperUser" as const, entityType: "ShopperUser", fields: ["avatarUrl"] as const },
  { model: "campaign" as const, entityType: "Campaign", fields: ["bannerDesktopUrl", "bannerMobileUrl", "thumbnailUrl"] as const },
  { model: "marketplaceBanner" as const, entityType: "MarketplaceBanner", fields: ["imageUrl"] as const },
  { model: "category" as const, entityType: "Category", fields: ["imageUrl"] as const },
  { model: "seoMeta" as const, entityType: "SeoMeta", fields: ["ogImage"] as const },
  { model: "affiliateProfile" as const, entityType: "AffiliateProfile", fields: ["avatarUrl"] as const },
  // PHASE 2B coverage expansion (spec §4): the two plain-URL media fields the
  // Phase 1 audit left outside coverage — shipment labels and courier
  // proof-of-delivery photos can carry managed /uploads objects, and a zero-
  // reference verdict is only trustworthy after they are scanned too.
  { model: "shipment" as const, entityType: "Shipment", fields: ["labelUrl"] as const },
  { model: "shipmentEvent" as const, entityType: "ShipmentEvent", fields: ["proofImageUrl"] as const },
] as const;

type ScanRow = { id: string; values: Record<string, string | null> };

async function scanModel(model: (typeof SCANNED_FIELDS)[number]["model"], fields: readonly string[]): Promise<ScanRow[]> {
  // Select only id + the media fields — bounded reads, no N+1 (full-table
  // single queries; every field is small).
  const select: Record<string, boolean> = { id: true };
  for (const f of fields) select[f] = true;
  // Prisma typing for this dynamic select is intentionally loose on purpose
  // (the field list is compile-time constant per model).
  const rows = await (db as any)[model].findMany({ select });
  return (rows as Record<string, unknown>[]).map((r) => ({
    id: String(r.id),
    values: Object.fromEntries(fields.map((f) => [f, r[f] == null ? null : String(r[f])])),
  }));
}

/**
 * Reconcile business references against the registry. Reads trusted DB rows
 * only (never fetches URLs, never writes business rows), records/refreshes
 * verified references, flips vanished URLs' reference rows to "stale"
 * (append-only history), and marks every covered asset's scan status.
 */
export async function runReconciliation(): Promise<ReconcileResult> {
  const t0 = Date.now();
  const startedAt = new Date();

  const assets = await db.mediaAsset.findMany({ select: { id: true, storageProvider: true, storageKey: true } });
  const byLocalKey = new Map<string, string>(); // local storageKey -> assetId
  const byR2Key = new Map<string, string>(); // r2 storageKey -> assetId
  const byBunnyKey = new Map<string, string>(); // bunny storageKey -> assetId (PHASE 2B)
  for (const a of assets) {
    if (a.storageProvider === "local") byLocalKey.set(a.storageKey, a.id);
    else if (a.storageProvider === "r2") byR2Key.set(a.storageKey, a.id);
    else if (a.storageProvider === "bunny") byBunnyKey.set(a.storageKey, a.id);
  }

  const result: ReconcileResult = {
    assetsInRegistry: assets.length,
    assetsScanned: 0,
    scannedValues: 0,
    matchedValues: 0,
    newReferences: 0,
    refreshedReferences: 0,
    restoredReferences: 0,
    staleMarked: 0,
    unmatched: { external: 0, repoStatic: 0, dataUri: 0, empty: 0, relativeOther: 0 },
    referencedAssets: 0,
    unreferencedScanned: 0,
    unknownScanStatus: 0,
    startedAt: startedAt.toISOString(),
    durationMs: 0,
    notes: [],
  };

  const observedRefKeys = new Set<string>();
  const observedAssetIds = new Set<string>();

  for (const spec of SCANNED_FIELDS) {
    const rows = await scanModel(spec.model, spec.fields);
    for (const row of rows) {
      for (const [fieldName, raw] of Object.entries(row.values)) {
        if (raw == null) continue;
        result.scannedValues += 1;
        const candidates = canonicalKeysForUrl(raw);
        if (!candidates) {
          const kind = classifyUnmatchedUrl(raw);
          switch (kind) {
            case "external":
              result.unmatched.external += 1;
              break;
            case "repo-static":
              result.unmatched.repoStatic += 1;
              break;
            case "data-uri":
              result.unmatched.dataUri += 1;
              break;
            case "empty":
              result.unmatched.empty += 1;
              break;
            default:
              result.unmatched.relativeOther += 1;
          }
          continue;
        }
        const assetId =
          (candidates.localKey && byLocalKey.get(candidates.localKey)) ??
          (candidates.r2Key && byR2Key.get(candidates.r2Key)) ??
          (candidates.bunnyKey && byBunnyKey.get(candidates.bunnyKey)) ??
          null;
        if (!assetId) {
          // A /uploads/ or R2-origin URL that matches no registered asset —
          // a registry gap (file lost/unregistered), NOT an external URL.
          result.unmatched.relativeOther += 1;
          continue;
        }
        result.matchedValues += 1;
        observedAssetIds.add(assetId);
        observedRefKeys.add(`${assetId}:${spec.entityType}:${row.id}:${fieldName}`);
        const outcome = await recordReference(assetId, {
          entityType: spec.entityType,
          entityId: row.id,
          fieldName,
          referencedUrl: raw,
        });
        if (outcome === "created") result.newReferences += 1;
        else if (outcome === "restored") result.restoredReferences += 1;
        else result.refreshedReferences += 1;
      }
    }
  }

  // Every asset in the registry is covered by a completed full scan now.
  const scanTime = new Date();
  await db.mediaAsset.updateMany({
    where: { referenceScanStatus: { not: "scanned" } },
    data: { referenceScanStatus: "scanned", referenceScannedAt: scanTime },
  });
  // Re-observed assets get their scannedAt refreshed too (cheap single write).
  if (observedAssetIds.size > 0) {
    await db.mediaAsset.updateMany({
      where: { id: { in: [...observedAssetIds] } },
      data: { referenceScannedAt: scanTime },
    });
  }

  // Full-scan stale flip: verified refs NOT observed now → "stale" (kept).
  result.staleMarked = await markStaleUnobservedAll(observedRefKeys, scanTime);

  // Final coverage snapshot for the report.
  const [referenced, unreferenced, pending] = await Promise.all([
    db.mediaAsset.count({ where: { references: { some: { referenceStatus: "verified" } } } }),
    db.mediaAsset.count({ where: { referenceScanStatus: "scanned", references: { none: { referenceStatus: "verified" } } } }),
    db.mediaAsset.count({ where: { referenceScanStatus: "pending" } }),
  ]);
  result.assetsScanned = assets.length;
  result.referencedAssets = referenced;
  result.unreferencedScanned = unreferenced;
  result.unknownScanStatus = pending;

  await markRegistryRun("reconcile");
  result.notes.push("Non-destructive: business rows were read but never modified; reference rows are append-only (vanished URLs are marked stale, not deleted).");
  result.notes.push("Zero reference count is NOT proof of safe deletion — scan coverage is honest, deletability needs future authorized analysis.");
  result.durationMs = Date.now() - t0;
  return result;
}

async function markStaleUnobservedAll(observedRefKeys: Set<string>, scanTime: Date): Promise<number> {
  const rows = await db.mediaAssetReference.findMany({
    where: { referenceStatus: "verified" },
    select: { id: true, mediaAssetId: true, entityType: true, entityId: true, fieldName: true },
  });
  const toStale = rows.filter((r) => !observedRefKeys.has(`${r.mediaAssetId}:${r.entityType}:${r.entityId}:${r.fieldName}`));
  if (toStale.length === 0) return 0;
  await db.mediaAssetReference.updateMany({
    where: { id: { in: toStale.map((r) => r.id) } },
    data: { referenceStatus: "stale", updatedAt: scanTime },
  });
  return toStale.length;
}
