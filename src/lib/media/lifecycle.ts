// ============================================================================
// src/lib/media/lifecycle.ts — PHASE 2B media lifecycle & safe deletion
// (spec §4/§5).
// ----------------------------------------------------------------------------
// SERVER-ONLY. The controlled deletion state machine:
//
//   active ──request──▶ pending_deletion ──confirm (privileged)──▶ deleted
//              │              │  grace window            fresh verify
//              │              └─ cancel ──▶ active         object delete +
//              └─ quarantine ─▶ quarantined ─▶ active      post-verify gone
//
// DELETION SAFETY RULES (spec §5 — enforced structurally, not by UI):
//   1. Never delete referenced media — a fresh targeted reference scan over
//      EVERY scanned field group must return zero verified references,
//      twice: at request time AND at confirm time.
//   2. Never delete assets with incomplete reference scans — the asset's
//      referenceScanStatus must be "scanned" (a completed full pass).
//   3. Never delete outside the managed registry — the pipeline starts from
//      a registry asset row; there is no filesystem-inventory entry point.
//      (Repo static assets, external URLs and Base64-in-Postgres objects are
//      therefore structurally unreachable.)
//   4. Grace window is enforced SERVER-SIDE: confirmation refuses before
//      deletionGraceUntil has passed.
//   5. The physical object must exist at confirm time, be deleted through the
//      provider driver, and be verified GONE afterwards; any mismatch leaves
//      the ledger row "failed"/"blocked" — never a silent success.
//   6. Every attempt lands in MediaAssetDeletion (the permanent ledger) and
//      AdminAuditLog.
//
// Zero-references is NOT proof of deletability: the eligibility gate demands
// the FULL completed scan + the fresh targeted re-verification + object
// existence before "eligible" is ever reported.
// ============================================================================

import { db } from "@/lib/db";
import { ApiError } from "@/lib/api";
import type { MediaAsset, MediaAssetDeletion } from "@prisma/client";
import { statObject, deleteObject, type ObjectProvider } from "@/lib/storage/objects";
import { canonicalKeysForUrl } from "./references";
import { SCANNED_FIELDS } from "./reconciliation";

/* ------------------------------------------------------------- constants */

const SETTING_GRACE_HOURS = "media.deletion.grace_hours";
const SETTING_SCAN_FRESH_HOURS = "media.deletion.scan_fresh_hours";
const DEFAULT_GRACE_HOURS = 72;
const DEFAULT_SCAN_FRESH_HOURS = 24;

/** Statuses a deletion request may start from. "missing" is deliberately NOT
 *  among them — the object cannot be deleted twice and the right action for
 *  a missing object is investigation, not tombstoning. */
const REQUESTABLE_STATUSES = new Set(["active", "orphaned"]);

/* ---------------------------------------------------------------- settings */

export type LifecycleSettings = { graceHours: number; scanFreshHours: number };

async function readSettingNumber(key: string, fallback: number, min: number, max: number): Promise<number> {
  const row = await db.setting.findUnique({ where: { key }, select: { valueJson: true } });
  if (!row) return fallback;
  try {
    const v = JSON.parse(row.valueJson);
    if (typeof v === "number" && Number.isFinite(v) && v >= min && v <= max) return v;
  } catch {
    /* stored garbage → default */
  }
  return fallback;
}

export async function lifecycleSettings(): Promise<LifecycleSettings> {
  const [graceHours, scanFreshHours] = await Promise.all([
    readSettingNumber(SETTING_GRACE_HOURS, DEFAULT_GRACE_HOURS, 1, 24 * 30),
    readSettingNumber(SETTING_SCAN_FRESH_HOURS, DEFAULT_SCAN_FRESH_HOURS, 1, 24 * 30),
  ]);
  return { graceHours, scanFreshHours };
}

/* ------------------------------------------------- targeted reference verify */

export type ReferenceVerdict = {
  /** Verified references on this asset from a FULL fresh scan of every
   *  supported media-bearing field group (read-only — no writes). */
  verifiedCount: number;
  references: { entityType: string; entityId: string; fieldName: string; referencedUrl: string }[];
  /** Number of field groups the scan covered (evidence of completeness). */
  scannedFieldGroups: number;
  at: string;
};

/**
 * Fresh, read-only reference verification for ONE asset: scans every
 * SCANNED_FIELDS group (the same complete set the reconciliation pass uses)
 * and reports every business row whose URL resolves to this asset's storage
 * key under ANY managed provider pattern. This is the deletion pipeline's
 * trust anchor — a zero here means "the entire known business surface was
 * just checked and nothing points at this object".
 */
export async function verifyAssetReferences(asset: MediaAsset): Promise<ReferenceVerdict> {
  // Candidate keys for this asset under every provider convention: the asset
  // itself (provider+key) plus the cross-provider aliases of the same segment
  // (site-relative rows match any provider's key convention).
  const localKey = asset.storageProvider === "local" ? asset.storageKey : null;
  const objectKey = asset.storageProvider === "local" ? `uploads/${asset.storageKey}` : asset.storageKey;
  const segment = asset.storageProvider === "local" ? asset.storageKey : stripUploadsPrefix(asset.storageKey);

  const candidates = new Set<string>();
  if (localKey) candidates.add(localKey);
  if (objectKey) candidates.add(objectKey);
  if (segment) {
    candidates.add(segment);
    candidates.add(`uploads/${segment}`);
  }

  const found: { entityType: string; entityId: string; fieldName: string; referencedUrl: string }[] = [];

  for (const spec of SCANNED_FIELDS) {
    const select: Record<string, boolean> = { id: true };
    for (const f of spec.fields) select[f] = true;
    // Intentionally loose dynamic select (compile-time constant per model).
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
          found.push({ entityType: spec.entityType, entityId: String(row.id), fieldName: field, referencedUrl: raw });
        }
      }
    }
  }

  return { verifiedCount: found.length, references: found, scannedFieldGroups: SCANNED_FIELDS.length, at: new Date().toISOString() };
}

function stripUploadsPrefix(key: string): string | null {
  return key.startsWith("uploads/") ? key.slice("uploads/".length) : null;
}

/* ------------------------------------------------------------ eligibility */

export type EligibilityCheck = {
  assetId: string;
  eligible: boolean;
  reasons: string[];
  checks: {
    assetFound: boolean;
    providerManaged: boolean;
    statusRequestable: boolean;
    referenceScanComplete: boolean;
    scanFresh: boolean | null;
    verifiedReferences: number;
    freshVerifiedReferences: number | null;
    objectExists: boolean | null;
    objectStatError: string | null;
  };
};

/** Provider eligibility for physical operations (the registry accepts other
 *  provider strings for informational rows — but the lifecycle can only act
 *  on the three managed drivers). */
function managedProvider(provider: string): ObjectProvider | null {
  if (provider === "local" || provider === "r2" || provider === "bunny") return provider;
  return null;
}

/**
 * Deletion eligibility preflight (spec §5 gate list). Pure check — no writes.
 * `fresh` controls whether the expensive parts (targeted reference scan,
 * object existence probe) run; the eligibility VERDICT always requires them.
 * `requireFreshScan` (default true) — the full-registry scan must be recent.
 * The GC path passes false: its OWN age threshold (unreferenced state proven
 * by an older completed scan + re-verified fresh right now) replaces the
 * recency heuristic.
 */
export async function deletionEligibility(
  assetId: string,
  opts: { fresh?: boolean; requireFreshScan?: boolean } = {}
): Promise<EligibilityCheck> {
  const fresh = opts.fresh !== false;
  const requireFreshScan = opts.requireFreshScan !== false;
  const reasons: string[] = [];
  const asset = await db.mediaAsset.findUnique({ where: { id: assetId } });
  if (!asset) {
    return {
      assetId,
      eligible: false,
      reasons: ["Asset not found in the registry"],
      checks: {
        assetFound: false,
        providerManaged: false,
        statusRequestable: false,
        referenceScanComplete: false,
        scanFresh: null,
        verifiedReferences: 0,
        freshVerifiedReferences: null,
        objectExists: null,
        objectStatError: null,
      },
    };
  }

  const provider = managedProvider(asset.storageProvider);
  if (!provider) reasons.push(`Storage provider "${asset.storageProvider}" is not a managed lifecycle provider (local/r2/bunny)`);

  if (!REQUESTABLE_STATUSES.has(asset.status)) {
    reasons.push(`Asset status is "${asset.status}" — deletion requests start from active/orphaned only`);
  }

  if (asset.referenceScanStatus !== "scanned") {
    reasons.push(`Reference coverage incomplete (referenceScanStatus="${asset.referenceScanStatus}") — a completed full reconciliation scan is required before deletion`);
  }

  const [dbRefCount] = await Promise.all([
    db.mediaAssetReference.count({ where: { mediaAssetId: assetId, referenceStatus: "verified" } }),
  ]);
  if (dbRefCount > 0) reasons.push(`${dbRefCount} verified reference(s) recorded — referenced media is never deletable`);

  const settings = await lifecycleSettings();
  let scanFresh: boolean | null = null;
  if (asset.referenceScannedAt) {
    const ageHours = (Date.now() - asset.referenceScannedAt.getTime()) / 3_600_000;
    scanFresh = ageHours <= settings.scanFreshHours;
    if (requireFreshScan && !scanFresh) {
      reasons.push(`Last full reference scan is ${Math.round(ageHours)}h old (freshness window ${settings.scanFreshHours}h) — rerun reconciliation before requesting deletion`);
    }
  } else if (requireFreshScan) {
    reasons.push("No completed reference scan timestamp — rerun reconciliation before requesting deletion");
  }

  let freshVerifiedReferences: number | null = null;
  if (fresh) {
    const verdict = await verifyAssetReferences(asset);
    freshVerifiedReferences = verdict.verifiedCount;
    if (verdict.verifiedCount > 0) {
      reasons.push(`Fresh targeted scan found ${verdict.verifiedCount} live business reference(s) — referenced media is never deletable`);
    }
  }

  let objectExists: boolean | null = null;
  let objectStatError: string | null = null;
  if (provider && fresh) {
    try {
      const stat = await statObject(provider, asset.storageKey);
      objectExists = stat !== null;
      if (stat === null) reasons.push("Provider object does not exist — the registry row points at nothing (status should be investigated as missing, not deleted)");
    } catch (e) {
      objectStatError = e instanceof Error ? e.name : "stat error";
      reasons.push(`Object existence could not be verified (${objectStatError}) — deletion is blocked while verification is not trustworthy`);
    }
  }

  const eligible =
    reasons.length === 0 &&
    provider !== null &&
    REQUESTABLE_STATUSES.has(asset.status) &&
    asset.referenceScanStatus === "scanned" &&
    dbRefCount === 0 &&
    (requireFreshScan ? scanFresh === true : true) &&
    freshVerifiedReferences === 0 &&
    objectExists === true;

  return {
    assetId,
    eligible,
    reasons,
    checks: {
      assetFound: true,
      providerManaged: provider !== null,
      statusRequestable: REQUESTABLE_STATUSES.has(asset.status),
      referenceScanComplete: asset.referenceScanStatus === "scanned",
      scanFresh,
      verifiedReferences: dbRefCount,
      freshVerifiedReferences,
      objectExists,
      objectStatError,
    },
  };
}

/* ------------------------------------------------------------ request flow */

export type DeletionRequestResult = {
  assetId: string;
  graceUntil: string;
  ledgerId: string;
  eligibility: EligibilityCheck;
};

/**
 * Step 1 of the pipeline: verify ownership/storage key, run the FULL
 * eligibility gate, then move the asset to pending_deletion with a server-
 * enforced grace window. Idempotent refusal: an asset already inside a
 * deletion request does not get a second ledger row. `channel` "gc" relaxes
 * ONLY the scan-recency heuristic (the GC path substitutes its own older-scan
 * age threshold + fresh targeted verification).
 */
export async function requestDeletion(input: { assetId: string; reason: string; adminId: string; channel?: "manual" | "gc" }): Promise<DeletionRequestResult> {
  const channel = input.channel === "gc" ? "gc" : "manual";
  const reason = input.reason.trim();
  if (reason.length < 10 || reason.length > 500) {
    throw new ApiError(400, "VALIDATION", "A deletion reason of 10-500 characters is required (recorded permanently in the ledger)");
  }
  const asset = await db.mediaAsset.findUnique({ where: { id: input.assetId } });
  if (!asset) throw new ApiError(404, "NOT_FOUND", "Asset not found in the registry");

  if (asset.status === "pending_deletion") {
    throw new ApiError(409, "DELETION_PENDING", "This asset is already inside a pending deletion request (cancel it first to re-request)");
  }
  if (asset.status === "deleted") throw new ApiError(409, "ALREADY_DELETED", "This asset is already deleted (tombstone)");
  if (asset.status === "quarantined") throw new ApiError(409, "QUARANTINED", "This asset is quarantined — unquarantine before requesting deletion");

  const eligibility = await deletionEligibility(asset.id, { fresh: true, requireFreshScan: channel !== "gc" });
  if (!eligibility.eligible) {
    throw new ApiError(409, "NOT_ELIGIBLE", "Deletion is not currently safe for this asset", eligibility.reasons);
  }

  const { graceHours } = await lifecycleSettings();
  const now = new Date();
  const graceUntil = new Date(now.getTime() + graceHours * 3_600_000);

  const [, ledger] = await Promise.all([
    db.mediaAsset.update({
      where: { id: asset.id },
      data: {
        status: "pending_deletion",
        deletionRequestedAt: now,
        deletionGraceUntil: graceUntil,
        deletionReason: reason,
      },
    }),
    db.mediaAssetDeletion.create({
      data: {
        mediaAssetId: asset.id,
        storageProvider: asset.storageProvider,
        storageKey: asset.storageKey,
        channel,
        reason,
        status: "requested",
        requestedByAdminId: input.adminId,
        requestedAt: now,
        graceUntil,
        verificationJson: JSON.stringify({
          eligibility: eligibility.checks,
          reasons: eligibility.reasons,
        }),
      },
    }),
  ]);

  return { assetId: asset.id, graceUntil: graceUntil.toISOString(), ledgerId: ledger.id, eligibility };
}

/**
 * Step 2 of the pipeline (privileged — callers MUST have enforced password
 * re-verification + MFA before reaching here; this function cannot check them
 * itself). Re-verifies EVERYTHING fresh, then deletes the object through the
 * provider driver, verifies it is gone, and tombstones the asset.
 */
export async function confirmDeletion(input: { assetId: string; adminId: string }): Promise<{ outcome: "completed" | "failed" | "blocked"; detail: string; steps: string[] }> {
  const asset = await db.mediaAsset.findUnique({ where: { id: input.assetId } });
  if (!asset) throw new ApiError(404, "NOT_FOUND", "Asset not found in the registry");
  if (asset.status !== "pending_deletion") {
    throw new ApiError(409, "NOT_PENDING", `Asset status is "${asset.status}" — only pending_deletion assets can be confirmed`);
  }

  const ledger = await db.mediaAssetDeletion.findFirst({
    where: { mediaAssetId: asset.id, status: { in: ["requested", "failed"] } },
    orderBy: { requestedAt: "desc" },
  });
  if (!ledger) throw new ApiError(409, "NO_LEDGER", "No open deletion ledger row for this asset (data inconsistency — investigate)");

  const steps: string[] = [];

  // Gate 1 — grace window must have fully elapsed (server-side clock).
  if (asset.deletionGraceUntil && Date.now() < asset.deletionGraceUntil.getTime()) {
    const hours = Math.ceil((asset.deletionGraceUntil.getTime() - Date.now()) / 3_600_000);
    throw new ApiError(409, "GRACE_ACTIVE", `The grace window is still active — ${hours}h remain before this deletion can be confirmed`);
  }
  steps.push("grace window elapsed");

  // Gate 2 — fresh full reference verification.
  const verdict = await verifyAssetReferences(asset);
  if (verdict.verifiedCount > 0) {
    await db.mediaAssetDeletion.update({
      where: { id: ledger.id },
      data: { status: "blocked", lastAttemptJson: JSON.stringify({ step: "reference_verification", verifiedCount: verdict.verifiedCount, references: verdict.references.slice(0, 20) }) },
    });
    await db.mediaAsset.update({ where: { id: asset.id }, data: { status: "active", deletionRequestedAt: null, deletionGraceUntil: null } });
    return {
      outcome: "blocked",
      detail: `Reference verification found ${verdict.verifiedCount} live business reference(s) — the deletion request was BLOCKED and the asset returned to active`,
      steps: [...steps, "reference verification FAILED"],
    };
  }
  steps.push(`fresh reference scan over ${verdict.scannedFieldGroups} field groups: 0 references`);

  const provider = managedProvider(asset.storageProvider);
  if (!provider) {
    await db.mediaAssetDeletion.update({
      where: { id: ledger.id },
      data: { status: "blocked", lastAttemptJson: JSON.stringify({ step: "provider", provider: asset.storageProvider }) },
    });
    return { outcome: "blocked", detail: `Storage provider "${asset.storageProvider}" is not managed by the lifecycle drivers`, steps: [...steps, "provider unmanaged"] };
  }

  // Gate 3 — object must exist immediately before deletion.
  let preStat;
  try {
    preStat = await statObject(provider, asset.storageKey);
  } catch (e) {
    const name = e instanceof Error ? e.name : "stat error";
    await db.mediaAssetDeletion.update({
      where: { id: ledger.id },
      data: { status: "failed", lastAttemptJson: JSON.stringify({ step: "pre_delete_stat", error: name }) },
    });
    return { outcome: "failed", detail: `Pre-deletion existence check failed (${name}) — nothing was deleted`, steps: [...steps, "pre-delete existence check ERROR"] };
  }
  if (preStat === null) {
    await db.mediaAsset.update({ where: { id: asset.id }, data: { status: "missing", fileCheckedAt: new Date(), deletionRequestedAt: null, deletionGraceUntil: null } });
    await db.mediaAssetDeletion.update({
      where: { id: ledger.id },
      data: { status: "blocked", lastAttemptJson: JSON.stringify({ step: "pre_delete_stat", objectExists: false }) },
    });
    return { outcome: "blocked", detail: "The provider object no longer exists — the asset was marked missing and the deletion request blocked (investigate the gap)", steps: [...steps, "object missing"] };
  }
  steps.push("object exists (pre-delete)");

  // Gate 4 — the physical delete through the provider driver.
  try {
    await deleteObject(provider, asset.storageKey);
    steps.push("provider delete issued");
  } catch (e) {
    const detail = e instanceof Error ? e.message.slice(0, 300) : "delete error";
    await db.mediaAssetDeletion.update({
      where: { id: ledger.id },
      data: { status: "failed", lastAttemptJson: JSON.stringify({ step: "delete", error: detail }) },
    });
    return { outcome: "failed", detail: `Provider object deletion failed (${detail}) — the asset remains pending_deletion; retry after investigating`, steps: [...steps, "provider delete FAILED"] };
  }

  // Gate 5 — verify the object is GONE (the deletion's own proof).
  let postStat;
  try {
    postStat = await statObject(provider, asset.storageKey);
  } catch (e) {
    const name = e instanceof Error ? e.name : "stat error";
    await db.mediaAssetDeletion.update({
      where: { id: ledger.id },
      data: { status: "failed", lastAttemptJson: JSON.stringify({ step: "post_delete_stat", error: name, note: "object delete succeeded but absence could not be verified" }) },
    });
    return { outcome: "failed", detail: `Object was deleted but absence verification failed (${name}) — the asset remains pending_deletion; retry the confirmation to re-verify`, steps: [...steps, "post-delete verification ERROR"] };
  }
  if (postStat !== null) {
    await db.mediaAssetDeletion.update({
      where: { id: ledger.id },
      data: { status: "failed", lastAttemptJson: JSON.stringify({ step: "post_delete_stat", objectStillExists: true }) },
    });
    return { outcome: "failed", detail: "The provider still reports the object after deletion — the asset remains pending_deletion; investigate before retrying", steps: [...steps, "post-delete verification FAILED (still present)"] };
  }
  steps.push("object verified gone");

  const completedAt = new Date();
  await Promise.all([
    db.mediaAsset.update({
      where: { id: asset.id },
      data: { status: "deleted", deletedAt: completedAt, deletedByAdminId: input.adminId },
    }),
    db.mediaAssetDeletion.update({
      where: { id: ledger.id },
      data: {
        status: "completed",
        confirmedAt: completedAt,
        confirmedByAdminId: input.adminId,
        completedAt,
        verificationJson: JSON.stringify({
          at: completedAt.toISOString(),
          freshVerifiedReferences: verdict.verifiedCount,
          scannedFieldGroups: verdict.scannedFieldGroups,
          objectExistedPreDelete: true,
          objectVerifiedGone: true,
        }),
      },
    }),
  ]);

  return { outcome: "completed", detail: "Deletion completed — object removed and verified gone; the tombstone and ledger row are permanent", steps };
}

/** Cancel a pending deletion (grace-period escape hatch). */
export async function cancelDeletion(input: { assetId: string; adminId: string; reason?: string }): Promise<{ assetId: string }> {
  const asset = await db.mediaAsset.findUnique({ where: { id: input.assetId } });
  if (!asset) throw new ApiError(404, "NOT_FOUND", "Asset not found in the registry");
  if (asset.status !== "pending_deletion") throw new ApiError(409, "NOT_PENDING", `Asset status is "${asset.status}" — nothing to cancel`);

  const ledger = await db.mediaAssetDeletion.findFirst({
    where: { mediaAssetId: asset.id, status: { in: ["requested", "failed"] } },
    orderBy: { requestedAt: "desc" },
  });

  await db.mediaAsset.update({
    where: { id: asset.id },
    data: { status: "active", deletionRequestedAt: null, deletionGraceUntil: null, deletionReason: null },
  });
  if (ledger) {
    await db.mediaAssetDeletion.update({
      where: { id: ledger.id },
      data: { status: "cancelled", lastAttemptJson: JSON.stringify({ step: "cancelled", by: input.adminId, reason: (input.reason ?? "").slice(0, 200) }) },
    });
  }
  return { assetId: asset.id };
}

/** Quarantine / release an asset (review hold — blocks deletion requests). */
export async function setQuarantine(input: { assetId: string; on: boolean; adminId: string }): Promise<{ assetId: string; status: string }> {
  const asset = await db.mediaAsset.findUnique({ where: { id: input.assetId } });
  if (!asset) throw new ApiError(404, "NOT_FOUND", "Asset not found in the registry");

  if (input.on) {
    if (asset.status === "pending_deletion") throw new ApiError(409, "DELETION_PENDING", "Cancel the pending deletion before quarantining");
    if (asset.status === "deleted") throw new ApiError(409, "ALREADY_DELETED", "Deleted tombstones cannot be quarantined");
    if (asset.status === "quarantined") return { assetId: asset.id, status: "quarantined" };
    await db.mediaAsset.update({ where: { id: asset.id }, data: { status: "quarantined", quarantinedAt: new Date() } });
    return { assetId: asset.id, status: "quarantined" };
  }

  if (asset.status !== "quarantined") return { assetId: asset.id, status: asset.status };
  await db.mediaAsset.update({ where: { id: asset.id }, data: { status: "active", quarantinedAt: null } });
  return { assetId: asset.id, status: "active" };
}

/* ------------------------------------------------------------ status boards */

export type LifecycleBoard = {
  counts: Record<string, number>;
  pending: PendingDeletionRow[];
  recentLedger: LedgerRow[];
  settings: LifecycleSettings;
};

export type PendingDeletionRow = {
  assetId: string;
  storageProvider: string;
  storageKey: string;
  byteSize: number | null;
  reason: string | null;
  requestedAt: string;
  graceUntil: string;
  graceRemainingHours: number;
  requestedByAdminId: string;
};

export type LedgerRow = {
  id: string;
  mediaAssetId: string;
  storageProvider: string;
  storageKey: string;
  channel: string;
  status: string;
  reason: string;
  requestedAt: string;
  confirmedAt: string | null;
  completedAt: string | null;
  graceUntil: string | null;
};

function toLedgerRow(row: MediaAssetDeletion): LedgerRow {
  return {
    id: row.id,
    mediaAssetId: row.mediaAssetId,
    storageProvider: row.storageProvider,
    storageKey: row.storageKey,
    channel: row.channel,
    status: row.status,
    reason: row.reason,
    requestedAt: row.requestedAt.toISOString(),
    confirmedAt: row.confirmedAt?.toISOString() ?? null,
    completedAt: row.completedAt?.toISOString() ?? null,
    graceUntil: row.graceUntil?.toISOString() ?? null,
  };
}

export async function lifecycleBoard(): Promise<LifecycleBoard> {
  const [statusGroup, pendingAssets, recentLedger, settings] = await Promise.all([
    db.mediaAsset.groupBy({ by: ["status"], _count: { _all: true } }),
    db.mediaAsset.findMany({
      where: { status: "pending_deletion" },
      orderBy: { deletionRequestedAt: "asc" },
      take: 100,
    }),
    db.mediaAssetDeletion.findMany({ orderBy: { requestedAt: "desc" }, take: 100 }),
    lifecycleSettings(),
  ]);

  const counts: Record<string, number> = {};
  for (const g of statusGroup) counts[g.status] = Number(g._count._all);

  // Requester ids for the pending set — one grouped query over the open
  // ledger rows (no per-row awaits, no N+1).
  const openLedger = await db.mediaAssetDeletion.findMany({
    where: { mediaAssetId: { in: pendingAssets.map((a) => a.id) }, status: { in: ["requested", "failed"] } },
    orderBy: { requestedAt: "desc" },
  });
  const requesterByAsset = new Map<string, string>();
  for (const row of openLedger) {
    if (!requesterByAsset.has(row.mediaAssetId)) requesterByAsset.set(row.mediaAssetId, row.requestedByAdminId);
  }

  return {
    counts,
    pending: pendingAssets.map((a) => ({
      assetId: a.id,
      storageProvider: a.storageProvider,
      storageKey: a.storageKey,
      byteSize: a.byteSize != null ? Number(a.byteSize) : null,
      reason: a.deletionReason,
      requestedAt: (a.deletionRequestedAt ?? a.updatedAt).toISOString(),
      graceUntil: (a.deletionGraceUntil ?? new Date(0)).toISOString(),
      graceRemainingHours: a.deletionGraceUntil ? Math.max(0, Math.round((a.deletionGraceUntil.getTime() - Date.now()) / 3_600_000)) : 0,
      requestedByAdminId: requesterByAsset.get(a.id) ?? "",
    })),
    recentLedger: recentLedger.map(toLedgerRow),
    settings,
  };
}
