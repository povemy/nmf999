-- ============================================================================
-- PHASE 1 — CENTRAL MEDIA REGISTRY (authorized 2026-12-17)
-- Two ADDITIVE tables: MediaAsset + MediaAssetReference. No existing table is
-- created, altered, dropped or re-indexed; no business records change; no
-- media URLs are rewritten. The FK is ON DELETE RESTRICT (spec §4: an asset
-- with registered references cannot be cascade-deleted). Applied to the
-- development/preview database via `prisma db execute` + `migrate resolve` —
-- production application happens separately with this same file.
-- ============================================================================

-- CreateTable
CREATE TABLE "MediaAsset" (
    "id" TEXT NOT NULL,
    "storageProvider" TEXT NOT NULL,
    "storageKey" TEXT NOT NULL,
    "publicUrl" TEXT,
    "originalFilename" TEXT,
    "mimeType" TEXT,
    "byteSize" BIGINT,
    "checksumSha256" TEXT,
    "width" INTEGER,
    "height" INTEGER,
    "durationMs" INTEGER,
    "ownerType" TEXT,
    "ownerId" TEXT,
    "source" TEXT NOT NULL DEFAULT 'other',
    "uploadedByUserId" TEXT,
    "uploadedByAdminId" TEXT,
    "status" TEXT NOT NULL DEFAULT 'active',
    "referenceScanStatus" TEXT NOT NULL DEFAULT 'pending',
    "referenceScannedAt" TIMESTAMP(3),
    "fileCheckedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "MediaAsset_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MediaAssetReference" (
    "id" TEXT NOT NULL,
    "mediaAssetId" TEXT NOT NULL,
    "entityType" TEXT NOT NULL,
    "entityId" TEXT NOT NULL,
    "fieldName" TEXT NOT NULL,
    "referencedUrl" TEXT NOT NULL,
    "referenceStatus" TEXT NOT NULL DEFAULT 'verified',
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "MediaAssetReference_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "MediaAsset_storageProvider_storageKey_key" ON "MediaAsset"("storageProvider", "storageKey");
CREATE INDEX "MediaAsset_storageProvider_idx" ON "MediaAsset"("storageProvider");
CREATE INDEX "MediaAsset_source_idx" ON "MediaAsset"("source");
CREATE INDEX "MediaAsset_status_idx" ON "MediaAsset"("status");
CREATE INDEX "MediaAsset_referenceScanStatus_idx" ON "MediaAsset"("referenceScanStatus");
CREATE INDEX "MediaAsset_mimeType_idx" ON "MediaAsset"("mimeType");
CREATE INDEX "MediaAsset_createdAt_idx" ON "MediaAsset"("createdAt");
CREATE INDEX "MediaAsset_publicUrl_idx" ON "MediaAsset"("publicUrl");
CREATE INDEX "MediaAsset_ownerType_ownerId_idx" ON "MediaAsset"("ownerType", "ownerId");
CREATE UNIQUE INDEX "MediaAssetRef_scope_key" ON "MediaAssetReference"("mediaAssetId", "entityType", "entityId", "fieldName");
CREATE INDEX "MediaAssetReference_entityType_entityId_idx" ON "MediaAssetReference"("entityType", "entityId");
CREATE INDEX "MediaAssetReference_mediaAssetId_refStatus_idx" ON "MediaAssetReference"("mediaAssetId", "referenceStatus");

-- AddForeignKey
ALTER TABLE "MediaAssetReference" ADD CONSTRAINT "MediaAssetReference_mediaAssetId_fkey" FOREIGN KEY ("mediaAssetId") REFERENCES "MediaAsset"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
