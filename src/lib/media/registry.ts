// ============================================================================
// src/lib/media/registry.ts — Phase 1 Central Media Registry core.
// ----------------------------------------------------------------------------
// SERVER-ONLY. MediaAsset registration, retrieval, filtered/paginated listing
// and aggregate stats. Identity rule (spec §3): (storageProvider, storageKey)
// is the unique object identity — publicUrl is informational and re-pointable.
// Registration is IDEMPOTENT: the same provider+key updates metadata in place
// (fills previously-null fields, refreshes known values, preserves the
// earliest createdAt) rather than creating duplicates, so retried writes and
// backfill re-runs can never mint duplicate rows.
//
// Storage-layer independence (spec §2): this module coordinates Prisma on TOP
// of the storage seam — the storage drivers themselves never import Prisma.
// ============================================================================

import { createHash } from "node:crypto";
import { db } from "@/lib/db";
import { ApiError } from "@/lib/api";
import type { MediaAsset, Prisma } from "@prisma/client";

export type AssetSource = "campaign_upload" | "import_image_copy" | "legacy_backfill" | "other";

/** Recommended provider identifiers (spec §3) — plain strings so future
 *  providers need no registry rebuild. */
export const KNOWN_PROVIDERS = ["local", "r2", "bunny", "s3", "other"] as const;

/** Registry validation: reject invalid metadata loudly instead of storing it. */
const PROVIDER_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const MIME_RE = /^[\w.+-]+\/[\w.+-]+$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

export type RegisterAssetInput = {
  storageProvider: string;
  storageKey: string;
  publicUrl?: string | null;
  originalFilename?: string | null;
  mimeType?: string | null;
  /** Byte size as a plain number (converted to BigInt at the Prisma edge). */
  byteSize?: number | null;
  checksumSha256?: string | null;
  width?: number | null;
  height?: number | null;
  durationMs?: number | null;
  ownerType?: string | null;
  ownerId?: string | null;
  source: AssetSource;
  uploadedByUserId?: string | null;
  uploadedByAdminId?: string | null;
  /** Historical timestamp preserved where available (backfill: file mtime). */
  createdAt?: Date | null;
};

/** SHA-256 over raw bytes (the file checksum the registry records). */
export function sha256HexBytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function validateRegistration(input: RegisterAssetInput): void {
  const provider = (input.storageProvider ?? "").trim().toLowerCase();
  if (!PROVIDER_RE.test(provider)) {
    throw new ApiError(400, "VALIDATION", `Invalid storage provider identifier "${input.storageProvider}"`);
  }
  const key = (input.storageKey ?? "").trim();
  if (key.length === 0 || key.length > 1024) {
    throw new ApiError(400, "VALIDATION", "storageKey must be 1–1024 characters");
  }
  if (key.startsWith("/") || key.includes("\\") || key.split("/").some((s) => s === ".." || s === ".")) {
    throw new ApiError(400, "VALIDATION", "storageKey must be a relative object key without traversal segments");
  }
  if (typeof input.byteSize === "number" && (!Number.isInteger(input.byteSize) || input.byteSize < 0)) {
    throw new ApiError(400, "VALIDATION", "byteSize must be a non-negative integer");
  }
  if (input.mimeType != null && input.mimeType !== "" && !MIME_RE.test(input.mimeType)) {
    throw new ApiError(400, "VALIDATION", `Invalid mimeType "${input.mimeType}"`);
  }
  if (input.checksumSha256 != null && input.checksumSha256 !== "" && !SHA256_RE.test(input.checksumSha256)) {
    throw new ApiError(400, "VALIDATION", "checksumSha256 must be a 64-char lowercase hex digest");
  }
  for (const dim of [input.width, input.height, input.durationMs]) {
    if (typeof dim === "number" && (!Number.isInteger(dim) || dim < 0)) {
      throw new ApiError(400, "VALIDATION", "width/height/durationMs must be non-negative integers");
    }
  }
}

/** Null-safe "keep the previous value when no new value is known". */
function keepUnlessKnown<T>(incoming: T | null | undefined, previous: T | null | undefined): T | null | undefined {
  return incoming != null && incoming !== ("" as T) ? incoming : previous ?? null;
}

/**
 * Register (or idempotently refresh) a media asset, keyed on
 * (storageProvider, storageKey). Read-then-write (not a blind upsert) so the
 * update branch can apply the FILL-ONLY policy for ownership snapshot fields
 * and preserve the earliest createdAt — a retried registration refreshes
 * known metadata but never rewrites history or duplicates the row.
 */
export async function registerAsset(input: RegisterAssetInput): Promise<MediaAsset> {
  validateRegistration(input);
  const provider = input.storageProvider.trim().toLowerCase();
  const storageKey = input.storageKey.trim();

  const existing = await db.mediaAsset.findUnique({
    where: { storageProvider_storageKey: { storageProvider: provider, storageKey } },
  });

  if (!existing) {
    return db.mediaAsset.create({
      data: {
        storageProvider: provider,
        storageKey,
        publicUrl: input.publicUrl ?? null,
        originalFilename: input.originalFilename ?? null,
        mimeType: input.mimeType ?? null,
        byteSize: typeof input.byteSize === "number" ? BigInt(input.byteSize) : null,
        checksumSha256: input.checksumSha256 ?? null,
        width: input.width ?? null,
        height: input.height ?? null,
        durationMs: input.durationMs ?? null,
        ownerType: input.ownerType ?? null,
        ownerId: input.ownerId ?? null,
        source: input.source,
        uploadedByUserId: input.uploadedByUserId ?? null,
        uploadedByAdminId: input.uploadedByAdminId ?? null,
        status: "active",
        ...(input.createdAt ? { createdAt: input.createdAt } : {}),
      },
    });
  }

  return db.mediaAsset.update({
    where: { id: existing.id },
    data: {
      // Known-now values refresh; ownership/first-sighting fields fill only.
      publicUrl: input.publicUrl ?? existing.publicUrl,
      originalFilename: keepUnlessKnown(input.originalFilename, existing.originalFilename) ?? null,
      mimeType: keepUnlessKnown(input.mimeType, existing.mimeType) ?? null,
      byteSize: typeof input.byteSize === "number" ? BigInt(input.byteSize) : existing.byteSize,
      checksumSha256: keepUnlessKnown(input.checksumSha256, existing.checksumSha256) ?? null,
      width: input.width ?? existing.width,
      height: input.height ?? existing.height,
      durationMs: input.durationMs ?? existing.durationMs,
      ownerType: keepUnlessKnown(input.ownerType, existing.ownerType) ?? null,
      ownerId: keepUnlessKnown(input.ownerId, existing.ownerId) ?? null,
      uploadedByUserId: keepUnlessKnown(input.uploadedByUserId, existing.uploadedByUserId) ?? null,
      uploadedByAdminId: keepUnlessKnown(input.uploadedByAdminId, existing.uploadedByAdminId) ?? null,
      // Re-registered ⇒ the object is physically present again.
      status: "active",
    },
  });
}

/** Fetch one asset by id (registry detail view). */
export async function getAssetById(id: string): Promise<MediaAsset | null> {
  return db.mediaAsset.findUnique({ where: { id } });
}

export type ListAssetsFilter = {
  search?: string | null;
  provider?: string | null;
  mediaType?: string | null;
  source?: string | null;
  status?: string | null;
  referenceStatus?: "any" | "referenced" | "unreferenced" | "unknown" | null;
  createdFrom?: string | null;
  createdTo?: string | null;
  sort?: "createdAt" | "byteSize" | "originalFilename" | "publicUrl" | null;
  order?: "asc" | "desc" | null;
};

/** Derive the coarse media type bucket from a MIME string. */
export function mediaTypeOf(mimeType: string | null | undefined): "image" | "video" | "audio" | "other" | "unknown" {
  if (!mimeType) return "unknown";
  if (mimeType.startsWith("image/")) return "image";
  if (mimeType.startsWith("video/")) return "video";
  if (mimeType.startsWith("audio/")) return "audio";
  return "other";
}

const SORT_COLUMNS = ["createdAt", "byteSize", "originalFilename", "publicUrl"] as const;
type SortKey = (typeof SORT_COLUMNS)[number];

export async function listAssets(
  filter: ListAssetsFilter,
  page: { skip: number; take: number }
): Promise<{ assets: MediaAsset[]; total: number }> {
  const search = (filter.search ?? "").trim();
  const where: Prisma.MediaAssetWhereInput = {};
  if (search !== "") {
    where.OR = [
      { originalFilename: { contains: search, mode: "insensitive" } },
      { storageKey: { contains: search, mode: "insensitive" } },
      { publicUrl: { contains: search, mode: "insensitive" } },
      { checksumSha256: { contains: search } },
    ];
  }
  if (filter.provider && filter.provider !== "all") where.storageProvider = filter.provider;

  // Coarse media type: image/video/audio prefix match; "other" = a non-null
  // MIME outside all three prefixes; "unknown" = null MIME.
  const mt = filter.mediaType;
  if (mt && mt !== "all") {
    if (mt === "unknown") where.mimeType = null;
    else if (mt === "other") where.NOT = { OR: [{ mimeType: { startsWith: "image/" } }, { mimeType: { startsWith: "video/" } }, { mimeType: { startsWith: "audio/" } }, { mimeType: null }] };
    else where.mimeType = { startsWith: `${mt}/` };
  }

  if (filter.source && filter.source !== "all") where.source = filter.source;
  if (filter.status && filter.status !== "all") where.status = filter.status;

  const createdFrom = parseDate(filter.createdFrom);
  const createdTo = parseDate(filter.createdTo);
  if (createdFrom || createdTo) {
    where.createdAt = { ...(createdFrom ? { gte: createdFrom } : {}), ...(createdTo ? { lte: createdTo } : {}) };
  }

  if (filter.referenceStatus === "unknown") {
    // Never covered by a scan — reference coverage genuinely unknown.
    where.referenceScanStatus = "pending";
    where.references = { none: { referenceStatus: "verified" } };
  } else if (filter.referenceStatus === "referenced") {
    where.references = { some: { referenceStatus: "verified" } };
  } else if (filter.referenceStatus === "unreferenced") {
    // Scanned with no discovered refs (still NOT proof of deletability).
    where.referenceScanStatus = "scanned";
    where.references = { none: { referenceStatus: "verified" } };
  }

  const sortKey: SortKey = filter.sort && (SORT_COLUMNS as readonly string[]).includes(filter.sort) ? (filter.sort as SortKey) : "createdAt";
  const direction: Prisma.SortOrder = filter.order === "asc" ? "asc" : "desc";
  const nulls: "first" | "last" = direction === "asc" ? "last" : "first";
  const orderBy: Prisma.MediaAssetOrderByWithRelationInput =
    sortKey === "createdAt"
      ? { createdAt: direction }
      : sortKey === "byteSize"
        ? { byteSize: { sort: direction, nulls } }
        : sortKey === "originalFilename"
          ? { originalFilename: { sort: direction, nulls } }
          : { publicUrl: { sort: direction, nulls } };

  const [assets, total] = await Promise.all([
    db.mediaAsset.findMany({ where, orderBy, skip: page.skip, take: page.take }),
    db.mediaAsset.count({ where }),
  ]);
  return { assets, total };
}

function parseDate(iso: string | null | undefined): Date | null {
  if (!iso) return null;
  const d = new Date(iso.length === 10 ? `${iso}T00:00:00Z` : iso);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Verified reference counts for a page of asset ids (one groupBy — no N+1). */
export async function verifiedReferenceCounts(assetIds: string[]): Promise<Map<string, number>> {
  if (assetIds.length === 0) return new Map();
  const grouped = await db.mediaAssetReference.groupBy({
    by: ["mediaAssetId"],
    where: { mediaAssetId: { in: assetIds }, referenceStatus: "verified" },
    _count: { _all: true },
  });
  return new Map(grouped.map((g) => [g.mediaAssetId, Number(g._count._all)]));
}

export type RegistryStats = {
  totalAssets: number;
  totalRegisteredBytes: number | null;
  byProvider: { provider: string; count: number; bytes: number | null }[];
  byMediaType: { type: string; count: number }[];
  bySource: { source: string; count: number }[];
  referencedAssets: number;
  unreferencedScanned: number;
  unknownScanStatus: number;
  missingAssets: number;
  latestRegistrations: { id: string; storageKey: string; provider: string; source: string; byteSize: number | null; createdAt: string }[];
  lastBackfillAt: string | null;
  lastReconcileAt: string | null;
};

/** Aggregate registry stats — DB aggregates + counts only, never a disk walk.
 *  `referencedAssets` / `unreferencedScanned` / `unknownScanStatus` are the
 *  three coverage tiers (verified refs / scanned-no-refs / never scanned). */
export async function registryStats(): Promise<RegistryStats> {
  const [total, sum, byProvider, bySource, statusGroup, mimeRows, latest, referencedCount, unreferencedScanned, pendingCount, lastBackfill, lastReconcile] =
    await Promise.all([
      db.mediaAsset.count(),
      db.mediaAsset.aggregate({ _sum: { byteSize: true } }),
      db.mediaAsset.groupBy({ by: ["storageProvider"], _count: { _all: true }, _sum: { byteSize: true } }),
      db.mediaAsset.groupBy({ by: ["source"], _count: { _all: true } }),
      db.mediaAsset.groupBy({ by: ["status"], _count: { _all: true } }),
      db.mediaAsset.groupBy({ by: ["mimeType"], _count: { _all: true } }),
      db.mediaAsset.findMany({ orderBy: { createdAt: "desc" }, take: 5, select: { id: true, storageKey: true, storageProvider: true, source: true, byteSize: true, createdAt: true } }),
      db.mediaAsset.count({ where: { references: { some: { referenceStatus: "verified" } } } }),
      db.mediaAsset.count({ where: { referenceScanStatus: "scanned", references: { none: { referenceStatus: "verified" } } } }),
      db.mediaAsset.count({ where: { referenceScanStatus: "pending" } }),
      db.setting.findUnique({ where: { key: "media.registry.last_backfill_at" }, select: { valueJson: true } }),
      db.setting.findUnique({ where: { key: "media.registry.last_reconcile_at" }, select: { valueJson: true } }),
    ]);

  const buckets = new Map<string, number>();
  for (const row of mimeRows) {
    const type = mediaTypeOf(row.mimeType);
    buckets.set(type, (buckets.get(type) ?? 0) + Number(row._count._all));
  }

  const readIso = (raw: string | null): string | null => {
    if (raw == null) return null;
    try {
      const v = JSON.parse(raw);
      return typeof v === "string" ? v : null;
    } catch {
      return null;
    }
  };

  return {
    totalAssets: total,
    totalRegisteredBytes: sum._sum.byteSize != null ? Number(sum._sum.byteSize) : null,
    byProvider: byProvider.map((g) => ({
      provider: g.storageProvider,
      count: Number(g._count._all),
      bytes: g._sum.byteSize != null ? Number(g._sum.byteSize) : null,
    })),
    byMediaType: [...buckets.entries()].map(([type, count]) => ({ type, count })).sort((a, b) => b.count - a.count),
    bySource: bySource.map((g) => ({ source: g.source, count: Number(g._count._all) })),
    referencedAssets: referencedCount,
    unreferencedScanned,
    unknownScanStatus: pendingCount,
    missingAssets: Number(statusGroup.find((g) => g.status === "missing")?._count._all ?? 0),
    latestRegistrations: latest.map((a) => ({
      id: a.id,
      storageKey: a.storageKey,
      provider: a.storageProvider,
      source: a.source,
      byteSize: a.byteSize != null ? Number(a.byteSize) : null,
      createdAt: a.createdAt.toISOString(),
    })),
    lastBackfillAt: readIso(lastBackfill?.valueJson ?? null),
    lastReconcileAt: readIso(lastReconcile?.valueJson ?? null),
  };
}

/** Persist a registry operation timestamp in the Setting KV store (internal
 *  keys — the admin UI reads them through stats, never directly). */
export async function markRegistryRun(kind: "backfill" | "reconcile"): Promise<void> {
  await db.setting.upsert({
    where: { key: `media.registry.last_${kind}_at` },
    create: { key: `media.registry.last_${kind}_at`, valueJson: JSON.stringify(new Date().toISOString()) },
    update: { valueJson: JSON.stringify(new Date().toISOString()) },
  });
}
