import { NextRequest } from "next/server";
import { handle, ok, ApiError } from "@/lib/api";
import { requireAdmin } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limit";
import { db } from "@/lib/db";
import { getAssetById, verifiedReferenceCounts } from "@/lib/media/registry";
import { referencesForAsset } from "@/lib/media/references";
import { mediaTypeOf } from "@/lib/media/registry";
import type { MediaLibraryAssetDetail, MediaLibraryReference } from "@/lib/types/api-contract";

// ============================================================================
// GET /api/admin/media-infra/library/[id] — Phase 1 read-only asset detail.
// ----------------------------------------------------------------------------
// Full metadata (provider, storage key, public URL, MIME, bytes, checksum,
// dimensions, source, ownership, scan confidence, file-check time) plus every
// known business reference with a best-effort display label resolved from
// trusted DB rows (ProductImage→product title, Campaign→name, Store→name,
// ShopperUser→email, MarketplaceBanner→title, Category→name, …). READ-ONLY:
// no delete/replace/migrate controls exist in Phase 1 — the UI renders this
// payload only.
// ============================================================================

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/** Batch-resolve display labels for reference rows — grouped queries, no
 *  N+1: one findMany per entity TYPE present on the asset. */
async function resolveLabels(refs: { id: string; entityType: string; entityId: string }[]): Promise<Map<string, string>> {
  const labels = new Map<string, string>();
  const byType = new Map<string, string[]>();
  for (const r of refs) {
    const list = byType.get(r.entityType) ?? [];
    list.push(r.entityId);
    byType.set(r.entityType, list);
  }

  const byId = <T extends { id: string }>(rows: T[]): Map<string, T> => new Map(rows.map((r) => [r.id, r]));

  const productImages = byType.get("ProductImage");
  if (productImages?.length) {
    const rows = await db.productImage.findMany({ where: { id: { in: productImages } }, select: { id: true, productId: true, sortOrder: true } });
    const productIds = [...new Set(rows.map((r) => r.productId))];
    const products = byId(await db.product.findMany({ where: { id: { in: productIds } }, select: { id: true, title: true } }));
    for (const row of rows) {
      const title = products.get(row.productId)?.title ?? `product ${row.productId}`;
      labels.set(`ProductImage:${row.id}`, `Product "${title}" · image #${row.sortOrder + 1}`);
    }
  }

  const variants = byType.get("ProductVariant");
  if (variants?.length) {
    const rows = await db.productVariant.findMany({ where: { id: { in: variants } }, select: { id: true, productId: true, name: true } });
    const productIds = [...new Set(rows.map((r) => r.productId))];
    const products = byId(await db.product.findMany({ where: { id: { in: productIds } }, select: { id: true, title: true } }));
    for (const row of rows) {
      const title = products.get(row.productId)?.title ?? `product ${row.productId}`;
      labels.set(`ProductVariant:${row.id}`, `Product "${title}" · variant "${row.name}"`);
    }
  }

  const stores = byType.get("Store");
  if (stores?.length) {
    const rows = await db.store.findMany({ where: { id: { in: stores } }, select: { id: true, name: true } });
    for (const row of rows) labels.set(`Store:${row.id}`, `Store "${row.name}"`);
  }

  const shoppers = byType.get("ShopperUser");
  if (shoppers?.length) {
    const rows = await db.shopperUser.findMany({ where: { id: { in: shoppers } }, select: { id: true, email: true } });
    for (const row of rows) labels.set(`ShopperUser:${row.id}`, `Shopper ${row.email}`);
  }

  const campaigns = byType.get("Campaign");
  if (campaigns?.length) {
    const rows = await db.campaign.findMany({ where: { id: { in: campaigns } }, select: { id: true, name: true } });
    for (const row of rows) labels.set(`Campaign:${row.id}`, `Campaign "${row.name}"`);
  }

  const banners = byType.get("MarketplaceBanner");
  if (banners?.length) {
    const rows = await db.marketplaceBanner.findMany({ where: { id: { in: banners } }, select: { id: true, title: true } });
    for (const row of rows) labels.set(`MarketplaceBanner:${row.id}`, `Marketplace banner "${row.title}"`);
  }

  const categories = byType.get("Category");
  if (categories?.length) {
    const rows = await db.category.findMany({ where: { id: { in: categories } }, select: { id: true, name: true } });
    for (const row of rows) labels.set(`Category:${row.id}`, `Category "${row.name}"`);
  }

  const seos = byType.get("SeoMeta");
  if (seos?.length) {
    const rows = await db.seoMeta.findMany({ where: { id: { in: seos } }, select: { id: true, entityType: true, entityId: true } });
    for (const row of rows) labels.set(`SeoMeta:${row.id}`, `SEO meta · ${row.entityType} ${row.entityId}`);
  }

  const affiliates = byType.get("AffiliateProfile");
  if (affiliates?.length) {
    const rows = await db.affiliateProfile.findMany({ where: { id: { in: affiliates } }, select: { id: true, displayName: true } });
    for (const row of rows) labels.set(`AffiliateProfile:${row.id}`, `Affiliate "${row.displayName}"`);
  }

  return labels;
}

export const GET = handle(async (req: NextRequest, ctx: Ctx) => {
  rateLimit(req, "media-library-detail", 240);
  await requireAdmin();

  const { id } = await ctx.params;
  const asset = await getAssetById(id);
  if (!asset) throw new ApiError(404, "NOT_FOUND", "Media asset not found");

  const refs = await referencesForAsset(asset.id, 50);
  const labels = await resolveLabels(refs.map((r) => ({ id: r.id, entityType: r.entityType, entityId: r.entityId })));
  const counts = await verifiedReferenceCounts([asset.id]);

  const referenceDtos: MediaLibraryReference[] = refs.map((r) => ({
    id: r.id,
    entityType: r.entityType,
    entityId: r.entityId,
    fieldName: r.fieldName,
    referencedUrl: r.referencedUrl,
    referenceStatus: r.referenceStatus === "stale" ? "stale" : "verified",
    entityLabel: labels.get(`${r.entityType}:${r.entityId}`) ?? null,
    lastSeenAt: r.lastSeenAt.toISOString(),
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  }));

  const payload: MediaLibraryAssetDetail = {
    id: asset.id,
    storageProvider: asset.storageProvider,
    storageKey: asset.storageKey,
    publicUrl: asset.publicUrl,
    originalFilename: asset.originalFilename,
    mimeType: asset.mimeType,
    mediaType: mediaTypeOf(asset.mimeType),
    byteSize: asset.byteSize != null ? Number(asset.byteSize) : null,
    checksumSha256: asset.checksumSha256,
    width: asset.width,
    height: asset.height,
    durationMs: asset.durationMs,
    ownerType: asset.ownerType,
    ownerId: asset.ownerId,
    source: asset.source,
    status: asset.status,
    referenceScanStatus: asset.referenceScanStatus,
    referenceScannedAt: asset.referenceScannedAt ? asset.referenceScannedAt.toISOString() : null,
    referenceCount: counts.get(asset.id) ?? 0,
    createdAt: asset.createdAt.toISOString(),
    updatedAt: asset.updatedAt.toISOString(),
    uploadedByUserId: asset.uploadedByUserId,
    uploadedByAdminId: asset.uploadedByAdminId,
    fileCheckedAt: asset.fileCheckedAt ? asset.fileCheckedAt.toISOString() : null,
    references: referenceDtos,
  };

  return ok(payload);
});
