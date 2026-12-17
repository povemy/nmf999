import { NextRequest } from "next/server";
import { handle, okPaged, getPagination, ApiError } from "@/lib/api";
import { requireAdmin } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limit";
import { listAssets, verifiedReferenceCounts, mediaTypeOf, type ListAssetsFilter } from "@/lib/media/registry";
import type { MediaLibraryRow } from "@/lib/types/api-contract";

// ============================================================================
// GET /api/admin/media-infra/library — Phase 1 READ-ONLY Media Library list.
// ----------------------------------------------------------------------------
// Server-side pagination + filters (search over filename/storage key/public
// URL/checksum, provider, media type, source, registration status, reference
// status, date range, sort). Reads from the REGISTRY only — never a raw
// directory scan (spec §13). requireAdmin surface: every admin role may
// browse; mutations live under the cap-gated backfill/reconcile routes.
// ============================================================================

export const dynamic = "force-dynamic";

const PROVIDERS = ["all", "local", "r2", "bunny", "s3", "other"];
const MEDIA_TYPES = ["all", "image", "video", "audio", "other", "unknown"];
const SOURCES = ["all", "campaign_upload", "import_image_copy", "legacy_backfill", "other"];
const STATUSES = ["all", "active", "registration_pending", "missing", "orphaned", "processing"];
const REF_FILTERS = ["any", "referenced", "unreferenced", "unknown"];
const SORTS = ["createdAt", "byteSize", "originalFilename", "publicUrl"];

function enumParam(url: URL, name: string, allowed: string[], fallback: string): string {
  const raw = url.searchParams.get(name);
  if (raw == null || raw === "") return fallback;
  if (!allowed.includes(raw)) throw new ApiError(400, "VALIDATION", `Invalid ${name} filter "${raw}"`);
  return raw;
}

/** BigInt-safe Prisma row → JSON DTO (byteSize as JS number). */
function toRow(a: {
  id: string;
  storageProvider: string;
  storageKey: string;
  publicUrl: string | null;
  originalFilename: string | null;
  mimeType: string | null;
  byteSize: bigint | null;
  checksumSha256: string | null;
  width: number | null;
  height: number | null;
  durationMs: number | null;
  ownerType: string | null;
  ownerId: string | null;
  source: string;
  status: string;
  referenceScanStatus: string;
  referenceScannedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  referenceCount: number;
}): MediaLibraryRow {
  return {
    id: a.id,
    storageProvider: a.storageProvider,
    storageKey: a.storageKey,
    publicUrl: a.publicUrl,
    originalFilename: a.originalFilename,
    mimeType: a.mimeType,
    mediaType: mediaTypeOf(a.mimeType),
    byteSize: a.byteSize != null ? Number(a.byteSize) : null,
    checksumSha256: a.checksumSha256,
    width: a.width,
    height: a.height,
    durationMs: a.durationMs,
    ownerType: a.ownerType,
    ownerId: a.ownerId,
    source: a.source,
    status: a.status,
    referenceScanStatus: a.referenceScanStatus,
    referenceScannedAt: a.referenceScannedAt ? a.referenceScannedAt.toISOString() : null,
    referenceCount: a.referenceCount,
    createdAt: a.createdAt.toISOString(),
    updatedAt: a.updatedAt.toISOString(),
  };
}

export const GET = handle(async (req: NextRequest) => {
  rateLimit(req, "media-library-list", 240);
  await requireAdmin();

  const url = new URL(req.url);
  const { page, skip, take } = getPagination(url, 50);

  const q = (url.searchParams.get("q") ?? "").trim().slice(0, 200);
  const filter: ListAssetsFilter = {
    search: q || null,
    provider: enumParam(url, "provider", PROVIDERS, "all"),
    mediaType: enumParam(url, "type", MEDIA_TYPES, "all"),
    source: enumParam(url, "source", SOURCES, "all"),
    status: enumParam(url, "status", STATUSES, "all"),
    referenceStatus: enumParam(url, "refs", REF_FILTERS, "any") as ListAssetsFilter["referenceStatus"],
    createdFrom: url.searchParams.get("from"),
    createdTo: url.searchParams.get("to"),
    sort: enumParam(url, "sort", SORTS, "createdAt") as ListAssetsFilter["sort"],
    order: enumParam(url, "order", ["asc", "desc"], "desc") as ListAssetsFilter["order"],
  };
  // Date validation: reject unparseable dates loudly instead of ignoring them.
  for (const [name, value] of [["from", filter.createdFrom], ["to", filter.createdTo]] as const) {
    if (value != null && value !== "" && Number.isNaN(Date.parse(value.length === 10 ? `${value}T00:00:00Z` : value))) {
      throw new ApiError(400, "VALIDATION", `Invalid ${name} date "${value}"`);
    }
  }

  const { assets, total } = await listAssets(filter, { skip, take });
  const counts = await verifiedReferenceCounts(assets.map((a) => a.id));

  const rows: MediaLibraryRow[] = assets.map((a) =>
    toRow({
      id: a.id,
      storageProvider: a.storageProvider,
      storageKey: a.storageKey,
      publicUrl: a.publicUrl,
      originalFilename: a.originalFilename,
      mimeType: a.mimeType,
      byteSize: a.byteSize,
      checksumSha256: a.checksumSha256,
      width: a.width,
      height: a.height,
      durationMs: a.durationMs,
      ownerType: a.ownerType,
      ownerId: a.ownerId,
      source: a.source,
      status: a.status,
      referenceScanStatus: a.referenceScanStatus,
      referenceScannedAt: a.referenceScannedAt,
      createdAt: a.createdAt,
      updatedAt: a.updatedAt,
      referenceCount: counts.get(a.id) ?? 0,
    })
  );

  return okPaged(rows, { page, size: take, total });
});
