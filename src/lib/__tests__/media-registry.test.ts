// ============================================================================
// src/lib/__tests__/media-registry.test.ts — PHASE 1 registry test suite.
// ----------------------------------------------------------------------------
// bun:test (repo convention — see mfa.test.ts). DB-backed integration tests
// against the shared dev database using STRICTLY namespaced test data
// ("_mediatest" storage-key prefixes + zz-media-test-* business rows), with
// full cleanup in afterAll. No real storage credentials are used; the
// local-driver UPLOADS_DIR is redirected to a throwaway temp directory set
// BEFORE the storage-dependent modules are dynamically imported.
//
// Coverage (spec §14):
//   A. Registry      — registration, idempotency, duplicate detection,
//                      provider/key uniqueness, metadata persistence, invalid
//                      metadata rejection.
//   B. References    — canonical URL matching, business-row discovery
//                      (ProductImage / Store / Category / MarketplaceBanner),
//                      URL normalization (query strings), stale flip, multiple
//                      references to one asset, unknown coverage.
//   C. Backfill      — dry run, apply, duplicate prevention, missing files,
//                      symlink protection, unsupported formats, retry.
//   D. Upload        — registration success, storage-success/registry-failure
//                      honesty (file never deleted), retry path.
//   E. Admin Library — pagination, filtering, search, reference counts.
//   F. Regression    — storage seam contract, import-runner fallback, HTTP
//                      authorization on the new admin routes (live dev server
//                      at SMOKE_BASE, default 127.0.0.1:3002).
//
// Run: bun test src/lib/__tests__/media-registry.test.ts
// ============================================================================
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, mkdir, writeFile, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const TEST_BASE_URL = process.env.SMOKE_BASE ?? "http://127.0.0.1:3002";

// CI GUARD (2026-12-24): this suite is a DB-backed integration test against
// the shared dev database + live dev-server smoke (ci.yml env deliberately
// sets a dummy SUPABASE_DATABASE_URL of ci:ci@127.0.0.1:5432 and runs no
// server). GitHub Actions reported "media-registry.test.ts:116:31" (first
// db.setting.findUnique → P1001 connection refused). Skip the whole file in
// CI — it stays fully active in local/dev runs where bun auto-loads .env
// with the real database URL.
const IN_CI = process.env.CI === "true";

/* ----------------------------------------------------- fixture byte builders */

/** 1×1 transparent PNG (IHDR carries width=1, height=1). */
const PNG_1x1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);
/** Minimal JPEG (SOI + JFIF APP0 + EOI). */
const JPEG_MIN = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
  0xff, 0xd9,
]);
/** Minimal GIF89a, 1×1 logical screen. */
const GIF_1x1 = Buffer.from([
  0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00, 0x80, 0x00, 0x00, 0x00, 0x00, 0x00, 0xff, 0xff, 0xff, 0x21,
  0xf9, 0x04, 0x01, 0x00, 0x00, 0x00, 0x2c, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0x02, 0x02, 0x44, 0x01,
  0x00, 0x3b,
]);
/** Minimal WebP (VP8L lossless, 1×1 canvas). */
const WEBP_1x1 = Buffer.from([
  0x52, 0x49, 0x46, 0x46, 0x12, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x4c, 0x06, 0x00, 0x00, 0x00,
  0x2f, 0x00, 0x00, 0x00, 0x00, 0x00,
]);

/* ------------------------------------------------------- module handles */

let uploadsTempDir: string;
// Populated in beforeAll (AFTER env setup) so the storage seam resolves the
// temp UPLOADS_DIR.
let registry: typeof import("../media/registry");
let references: typeof import("../media/references");
let service: typeof import("../media/service");
let reconciliation: typeof import("../media/reconciliation");
let imageMeta: typeof import("../media/image-meta");
let storage: typeof import("../storage/index");
let db: (typeof import("../db"))["db"];
let runner: typeof import("../import/runner");

const createdAssetIds: string[] = [];
const createdStoreIds: string[] = [];
const createdProductIds: string[] = [];
const createdProductImageIds: string[] = [];
const createdCategoryIds: string[] = [];
const createdBannerIds: string[] = [];
let priorBackfillSetting: string | null | undefined; // undefined = absent before
let priorReconcileSetting: string | null | undefined;

async function deleteSetting(key: string): Promise<void> {
  await db.setting.deleteMany({ where: { key } });
}

beforeAll(async () => {
  if (IN_CI) return; // no database in CI — describes below are skipped
  uploadsTempDir = await mkdtemp(path.join(tmpdir(), "media-registry-test-"));
  // Env BEFORE importing storage-dependent modules (storage/index reads
  // UPLOADS_DIR once per process).
  process.env.UPLOADS_DIR = uploadsTempDir;
  process.env.R2_PUBLIC_BASE_URL = "https://cdn.test.example";
  // Pool cap (the shared dev server + mini-services also use the Supabase
  // session pooler — pool_size 15): keeps this suite's 12-way parallel
  // registryStats deterministic instead of occasionally tripping EMAXCONN.
  try {
    const dbUrl = new URL(process.env.SUPABASE_DATABASE_URL ?? "");
    dbUrl.searchParams.set("connection_limit", "2");
    dbUrl.searchParams.set("pgbouncer", "true");
    process.env.SUPABASE_DATABASE_URL = dbUrl.toString();
  } catch {
    /* leave the URL untouched if unparseable */
  }

  registry = await import("../media/registry");
  references = await import("../media/references");
  service = await import("../media/service");
  reconciliation = await import("../media/reconciliation");
  imageMeta = await import("../media/image-meta");
  storage = await import("../storage/index");
  db = (await import("../db")).db;
  runner = await import("../import/runner");

  // Preserve prior run-marker settings so the shared dev DB is untouched.
  const bf = await db.setting.findUnique({ where: { key: "media.registry.last_backfill_at" } });
  priorBackfillSetting = bf?.valueJson ?? null;
  const rc = await db.setting.findUnique({ where: { key: "media.registry.last_reconcile_at" } });
  priorReconcileSetting = rc?.valueJson ?? null;
});

afterAll(async () => {
  // Business fixtures (ProductImage/Product cascade inside their parents).
  if (db) {
    await db.productImage.deleteMany({ where: { id: { in: createdProductImageIds } } });
    await db.product.deleteMany({ where: { id: { in: createdProductIds } } });
    await db.store.deleteMany({ where: { id: { in: createdStoreIds } } });
    await db.category.deleteMany({ where: { id: { in: createdCategoryIds } } });
    await db.marketplaceBanner.deleteMany({ where: { id: { in: createdBannerIds } } });
    // References FIRST (FK is RESTRICT), then assets.
    await db.mediaAssetReference.deleteMany({ where: { mediaAssetId: { in: createdAssetIds } } });
    await db.mediaAsset.deleteMany({ where: { id: { in: createdAssetIds } } });
    // Restore run markers to their pre-test state.
    if (priorBackfillSetting === null) await deleteSetting("media.registry.last_backfill_at");
    if (priorReconcileSetting === null) await deleteSetting("media.registry.last_reconcile_at");
    if (priorBackfillSetting) {
      await db.setting.update({ where: { key: "media.registry.last_backfill_at" }, data: { valueJson: priorBackfillSetting } });
    }
    if (priorReconcileSetting) {
      await db.setting.update({ where: { key: "media.registry.last_reconcile_at" }, data: { valueJson: priorReconcileSetting } });
    }
    await db.$disconnect();
  }
  if (uploadsTempDir) await rm(uploadsTempDir, { recursive: true, force: true });
});

/** Track + register helper so afterAll always cleans every created asset. */
async function trackedRegister(input: import("../media/registry").RegisterAssetInput) {
  const asset = await registry.registerAsset(input);
  createdAssetIds.push(asset.id);
  return asset;
}

/* ====================================================================== A */

describe.skipIf(IN_CI)("A. media registry", () => {
  test("registers an asset with full metadata persistence", async () => {
    const asset = await trackedRegister({
      storageProvider: "local",
      storageKey: "_mediatest/a/full.png",
      publicUrl: "/uploads/_mediatest/a/full.png",
      originalFilename: "full.png",
      mimeType: "image/png",
      byteSize: 12345,
      checksumSha256: "a".repeat(64),
      width: 10,
      height: 20,
      durationMs: null,
      ownerType: "campaign",
      ownerId: null,
      source: "campaign_upload",
      uploadedByAdminId: "admin-1",
    });
    expect(asset.storageProvider).toBe("local");
    expect(asset.storageKey).toBe("_mediatest/a/full.png");
    expect(Number(asset.byteSize)).toBe(12345);
    expect(asset.mimeType).toBe("image/png");
    expect(asset.width).toBe(10);
    expect(asset.height).toBe(20);
    expect(asset.checksumSha256).toBe("a".repeat(64));
    expect(asset.source).toBe("campaign_upload");
    expect(asset.status).toBe("active");
    expect(asset.referenceScanStatus).toBe("pending");
  });

  test("idempotent re-registration updates metadata, never duplicates", async () => {
    const first = await trackedRegister({
      storageProvider: "local",
      storageKey: "_mediatest/b/idem.png",
      byteSize: 100,
      mimeType: "image/png",
      source: "import_image_copy",
    });
    const again = await registry.registerAsset({
      storageProvider: "local",
      storageKey: "_mediatest/b/idem.png",
      byteSize: 100,
      mimeType: "image/png",
      source: "import_image_copy",
      checksumSha256: "b".repeat(64),
    });
    expect(again.id).toBe(first.id);
    expect(again.checksumSha256).toBe("b".repeat(64));
    const count = await db.mediaAsset.count({ where: { storageProvider: "local", storageKey: "_mediatest/b/idem.png" } });
    expect(count).toBe(1);
  });

  test("provider+key uniqueness: same key under a different provider is a distinct asset", async () => {
    const local = await trackedRegister({ storageProvider: "local", storageKey: "_mediatest/c/uni.png", byteSize: 1, source: "other" });
    const r2 = await trackedRegister({ storageProvider: "r2", storageKey: "uploads/_mediatest/c/uni.png", byteSize: 1, source: "other" });
    expect(local.id).not.toBe(r2.id);
    expect(local.storageProvider).toBe("local");
    expect(r2.storageProvider).toBe("r2");
  });

  test("rejects invalid metadata loudly", async () => {
    const bad: import("../media/registry").RegisterAssetInput[] = [
      { storageProvider: "NOT A PROVIDER", storageKey: "x.png", source: "other" },
      { storageProvider: "local", storageKey: "../etc/passwd", source: "other" },
      { storageProvider: "local", storageKey: "/absolute.png", source: "other" },
      { storageProvider: "local", storageKey: "x.png", byteSize: -5, source: "other" },
      { storageProvider: "local", storageKey: "x.png", mimeType: "not a mime!!", source: "other" },
      { storageProvider: "local", storageKey: "x.png", checksumSha256: "zz", source: "other" },
      { storageProvider: "local", storageKey: "x.png", width: -1, source: "other" },
    ];
    for (const input of bad) {
      let threw = false;
      try {
        await registry.registerAsset(input);
      } catch {
        threw = true;
      }
      expect(threw).toBeTrue();
      const persisted = await db.mediaAsset.findMany({ where: { storageKey: input.storageKey } });
      expect(persisted.filter((p) => p.storageProvider === input.storageProvider).length).toBe(0);
    }
  });
});

/* ====================================================================== B */

describe.skipIf(IN_CI)("B. references + canonical URL matching", () => {
  test("canonicalKeysForUrl: relative /uploads/ URLs map to local + r2 keys", () => {
    const c = references.canonicalKeysForUrl("/uploads/campaigns/abc.png");
    expect(c?.localKey).toBe("campaigns/abc.png");
    expect(c?.r2Key).toBe("uploads/campaigns/abc.png");
    // Query strings are stripped — storage keys never contain them.
    const q = references.canonicalKeysForUrl("/uploads/campaigns/abc.png?v=2&x=1");
    expect(q?.localKey).toBe("campaigns/abc.png");
  });

  test("canonicalKeysForUrl: absolute URLs match ONLY the known R2 public base", () => {
    const r2 = references.canonicalKeysForUrl("https://cdn.test.example/uploads/campaigns/abc.png");
    expect(r2?.r2Key).toBe("uploads/campaigns/abc.png");
    expect(r2?.localKey).toBeNull();
    // Any other absolute origin never matches (not managed storage).
    expect(references.canonicalKeysForUrl("https://evil.example.com/uploads/campaigns/abc.png")).toBeNull();
    expect(references.canonicalKeysForUrl("http://127.0.0.1:3000/uploads/campaigns/abc.png")).toBeNull();
  });

  test("non-managed URL classes never match", () => {
    expect(references.canonicalKeysForUrl("/gen/campaigns/raya.png")).toBeNull();
    expect(references.canonicalKeysForUrl("/stores/warung-satu-logo.png")).toBeNull();
    expect(references.canonicalKeysForUrl("/banners/hero-merdeka.png")).toBeNull();
    expect(references.canonicalKeysForUrl("data:image/png;base64,AAAA")).toBeNull();
    expect(references.canonicalKeysForUrl("/uploads/../etc/passwd")).toBeNull();
    expect(references.classifyUnmatchedUrl("data:image/png;base64,AAAA")).toBe("data-uri");
    expect(references.classifyUnmatchedUrl("/gen/x.png")).toBe("repo-static");
    expect(references.classifyUnmatchedUrl("https://img.example.com/x.png")).toBe("external");
  });

  test("reconciliation discovers business references, handles URL changes, marks stale (never deletes)", async () => {
    // Registered asset the business rows will reference.
    const asset = await trackedRegister({
      storageProvider: "local",
      storageKey: "_mediatest/ref/shared.png",
      publicUrl: "/uploads/_mediatest/ref/shared.png",
      mimeType: "image/png",
      byteSize: PNG_1x1.length,
      source: "campaign_upload",
    });

    // Business fixtures.
    const store = await db.store.create({
      data: { name: "zz-media-test store", slug: `zz-media-test-${Date.now()}`, logoUrl: "/uploads/_mediatest/ref/shared.png?v=3" },
    });
    createdStoreIds.push(store.id);
    const product = await db.product.create({
      data: { storeId: store.id, title: "zz-media-test product", slug: `zz-media-test-${Date.now()}` },
    });
    createdProductIds.push(product.id);
    const image = await db.productImage.create({
      data: { productId: product.id, url: "/uploads/_mediatest/ref/shared.png", sortOrder: 0 },
    });
    createdProductImageIds.push(image.id);
    const category = await db.category.create({
      data: { name: "zz-media-test cat", slug: `zz-media-test-cat-${Date.now()}`, imageUrl: "/uploads/_mediatest/ref/shared.png" },
    });
    createdCategoryIds.push(category.id);
    const banner = await db.marketplaceBanner.create({
      data: { title: "zz-media-test banner", imageUrl: "/uploads/_mediatest/ref/shared.png", linkUrl: "https://example.com" },
    });
    createdBannerIds.push(banner.id);

    // Pass 1 — four distinct business entities reference the same asset.
    const first = await reconciliation.runReconciliation();
    const refs = await db.mediaAssetReference.findMany({ where: { mediaAssetId: asset.id } });
    const verified = refs.filter((r) => r.referenceStatus === "verified");
    expect(verified.length).toBe(4); // ProductImage + Store + Category + MarketplaceBanner
    expect(first.referencedAssets).toBeGreaterThan(0);
    const scannedRow = await db.mediaAsset.findUnique({ where: { id: asset.id }, select: { referenceScanStatus: true, referenceScannedAt: true } });
    expect(scannedRow?.referenceScanStatus).toBe("scanned");
    expect(scannedRow?.referenceScannedAt).not.toBeNull();

    // Pass 2 — the product image's URL changes: old ref flips to STALE
    // (append-only history), and the asset keeps its scan coverage.
    await db.productImage.update({ where: { id: image.id }, data: { url: "https://img.example.com/other.png" } });
    const second = await reconciliation.runReconciliation();
    expect(second.staleMarked).toBeGreaterThanOrEqual(1);
    const afterRefs = await db.mediaAssetReference.findMany({ where: { mediaAssetId: asset.id } });
    const productImageRefs = afterRefs.filter((r) => r.entityType === "ProductImage");
    expect(productImageRefs.length).toBe(1);
    expect(productImageRefs[0].referenceStatus).toBe("stale"); // history preserved
    const stillVerified = afterRefs.filter((r) => r.referenceStatus === "verified");
    expect(stillVerified.length).toBe(3); // store/category/banner still verified
    expect(second.unmatched.external).toBeGreaterThanOrEqual(1); // the new external URL is classified, never matched

    // Pass 3 — restore the URL: the stale row flips back to verified.
    await db.productImage.update({ where: { id: image.id }, data: { url: "/uploads/_mediatest/ref/shared.png" } });
    const third = await reconciliation.runReconciliation();
    expect(third.restoredReferences).toBeGreaterThanOrEqual(1);
    const finalRefs = await db.mediaAssetReference.findMany({ where: { mediaAssetId: asset.id, referenceStatus: "verified" } });
    expect(finalRefs.length).toBe(4);
  }, 60_000);

  test("reference upsert is idempotent on (asset, entity, field)", async () => {
    const asset = await trackedRegister({ storageProvider: "local", storageKey: "_mediatest/ref/idem.png", byteSize: 1, source: "other" });
    const obs = { entityType: "Store", entityId: "fake-store", fieldName: "logoUrl", referencedUrl: "/uploads/_mediatest/ref/idem.png" };
    await references.recordReference(asset.id, obs);
    await references.recordReference(asset.id, obs);
    await references.recordReference(asset.id, obs);
    const rows = await db.mediaAssetReference.findMany({ where: { mediaAssetId: asset.id } });
    expect(rows.length).toBe(1);
  });

  test("fresh asset reports unknown scan status (pending) until reconciled", async () => {
    const asset = await trackedRegister({ storageProvider: "local", storageKey: "_mediatest/ref/pending.png", byteSize: 1, source: "other" });
    const fresh = await db.mediaAsset.findUnique({ where: { id: asset.id } });
    expect(fresh?.referenceScanStatus).toBe("pending");
    expect(fresh?.referenceScannedAt).toBeNull();
  });
});

/* ====================================================================== C */

describe.skipIf(IN_CI)("C. backfill", () => {
  test("dry run inventories without writing; apply registers idempotently; symlink + unsupported + missing are handled safely", async () => {
    // Fixture tree inside the temp managed root.
    await mkdir(path.join(uploadsTempDir, "campaigns"), { recursive: true });
    await mkdir(path.join(uploadsTempDir, "storeX"), { recursive: true });
    await mkdir(path.join(uploadsTempDir, "imported"), { recursive: true });
    await writeFile(path.join(uploadsTempDir, "campaigns", "test-a.png"), PNG_1x1);
    await writeFile(path.join(uploadsTempDir, "storeX", "test-b.jpg"), JPEG_MIN);
    await writeFile(path.join(uploadsTempDir, "imported", "test-c.gif"), GIF_1x1);
    await writeFile(path.join(uploadsTempDir, "imported", "test-d.webp"), WEBP_1x1);
    await writeFile(path.join(uploadsTempDir, ".gitkeep"), Buffer.alloc(0)); // ignored
    await writeFile(path.join(uploadsTempDir, "readme.txt"), Buffer.from("not media"));
    await writeFile(path.join(uploadsTempDir, "fake.png"), Buffer.from("definitely not png bytes")); // unknown signature
    // Symlink pointing OUT of the managed root — never followed/registered.
    await symlink(path.resolve("package.json"), path.join(uploadsTempDir, "escape.png"));

    // --- Dry run: zero database writes. ---
    const pre = await db.mediaAsset.count();
    const dry = await reconciliation.runBackfill({ dryRun: true });
    expect(dry.accessible).toBeTrue();
    expect(dry.scannedFiles).toBe(6); // 4 valid images + readme.txt + fake.png (.gitkeep ignored, symlink skipped)
    expect(dry.eligible).toBe(4);
    expect(dry.wouldRegister).toBe(4);
    expect(dry.skipped.unsupported).toBe(1); // readme.txt
    expect(dry.skipped.unknownSignature).toBe(1); // fake.png
    expect(dry.files.find((f) => f.storageKey === "escape.png")).toBeUndefined(); // symlink never inventoried
    expect(await db.mediaAsset.count()).toBe(pre); // dry run wrote nothing

    // --- Apply: registers all four. ---
    const apply = await reconciliation.runBackfill({ dryRun: false });
    expect(apply.registered).toBe(4);
    expect(apply.duplicates).toBe(0);
    const registered = await db.mediaAsset.findMany({ where: { storageProvider: "local", storageKey: { in: ["campaigns/test-a.png", "storeX/test-b.jpg", "imported/test-c.gif", "imported/test-d.webp"] } } });
    expect(registered.length).toBe(4);
    for (const row of registered) createdAssetIds.push(row.id);
    const png = registered.find((r) => r.storageKey === "campaigns/test-a.png");
    expect(png?.mimeType).toBe("image/png");
    expect(png?.width).toBe(1); // real parsed dimension
    expect(png?.height).toBe(1);
    expect(png?.source).toBe("legacy_backfill");
    expect(png?.publicUrl).toBe("/uploads/campaigns/test-a.png");

    // --- Re-run: full duplicates, nothing new. ---
    const rerun = await reconciliation.runBackfill({ dryRun: false });
    expect(rerun.registered).toBe(0);
    expect(rerun.duplicates).toBe(4);
    expect(await db.mediaAsset.count({ where: { storageKey: { in: ["campaigns/test-a.png", "storeX/test-b.jpg", "imported/test-c.gif", "imported/test-d.webp"] } } })).toBe(4);

    // --- Missing file detection: registered-but-absent flips to "missing". ---
    const ghost = await trackedRegister({ storageProvider: "local", storageKey: "campaigns/ghost.png", byteSize: 1, mimeType: "image/png", source: "legacy_backfill" });
    const withGhost = await reconciliation.runBackfill({ dryRun: false });
    expect(withGhost.missingMarked).toBeGreaterThanOrEqual(1);
    const ghostRow = await db.mediaAsset.findUnique({ where: { id: ghost.id } });
    expect(ghostRow?.status).toBe("missing");

    // --- Missing file restored on disk: the re-registration itself flips the
    // status back to "active" (registerAsset sets status on re-observation),
    // and the presence pass confirms it on disk. ---
    await writeFile(path.join(uploadsTempDir, "campaigns", "ghost.png"), PNG_1x1);
    const restored = await reconciliation.runBackfill({ dryRun: false });
    expect(restored.missingRestored).toBeGreaterThanOrEqual(0);
    const ghostBack = await db.mediaAsset.findUnique({ where: { id: ghost.id } });
    expect(ghostBack?.status).toBe("active");
  }, 60_000);
});

/* ====================================================================== D */

describe.skipIf(IN_CI)("D. upload integration (cross-system failure contract)", () => {
  test("putUploadAndRegister: file + registry row in one operation", async () => {
    const { stored, registered, registrationError, assetId } = await service.putUploadAndRegister({
      subDir: "campaigns",
      filename: `campaign-${crypto.randomUUID()}.png`,
      bytes: new Uint8Array(PNG_1x1),
      contentType: "image/png",
      source: "campaign_upload",
      originalFilename: "hero.png",
      uploadedByAdminId: "admin-1",
      ownerType: "campaign",
    });
    expect(registered).toBeTrue();
    expect(registrationError).toBeNull();
    expect(assetId).toBeString();
    if (assetId) createdAssetIds.push(assetId);
    // File physically present in the managed root.
    const { readFile } = await import("node:fs/promises");
    const onDisk = await readFile(path.join(uploadsTempDir, "campaigns", stored.key.split("/").pop() as string));
    expect(onDisk.length).toBe(PNG_1x1.length);
    // Registry row with full metadata.
    const row = assetId ? await db.mediaAsset.findUnique({ where: { id: assetId } }) : null;
    expect(row?.byteSize).toBe(BigInt(PNG_1x1.length));
    expect(row?.mimeType).toBe("image/png");
    expect(row?.width).toBe(1);
    expect(row?.checksumSha256).toBe(registry.sha256HexBytes(new Uint8Array(PNG_1x1)));
  });

  test("registry failure NEVER deletes the uploaded file and is reported honestly", async () => {
    // Force the registry write to fail via invalid metadata (bad contentType
    // string fails registry validation AFTER the file write succeeds).
    const filename = `campaign-${crypto.randomUUID()}.png`;
    const { stored, registered, registrationError } = await service.putUploadAndRegister({
      subDir: "campaigns",
      filename,
      bytes: new Uint8Array(PNG_1x1),
      contentType: "definitely!!not-a-mime",
      source: "campaign_upload",
    });
    expect(registered).toBeFalse();
    expect(registrationError).toBeString();
    expect(registrationError).not.toBe("");
    // THE FILE SURVIVES — never deleted because the DB write failed.
    const { stat } = await import("node:fs/promises");
    const st = await stat(path.join(uploadsTempDir, "campaigns", filename));
    expect(st.size).toBe(PNG_1x1.length);

    // Retry path: the same stored object re-registers cleanly (idempotent).
    const retry = await service.retryRegistration({
      stored,
      bytes: new Uint8Array(PNG_1x1),
      contentType: "image/png",
      source: "campaign_upload",
    });
    expect(retry.registered).toBeTrue();
    if (retry.assetId) createdAssetIds.push(retry.assetId);

    // And backfill (the designed retry mechanism) also picks it up — no duplicates.
    const backfillAgain = await reconciliation.runBackfill({ dryRun: false });
    expect(backfillAgain.duplicates).toBeGreaterThan(0);
    const count = await db.mediaAsset.count({ where: { storageProvider: "local", storageKey: stored.key } });
    expect(count).toBe(1);
  });
});

/* ====================================================================== E */

describe.skipIf(IN_CI)("E. admin library queries (pagination / filters / search)", () => {
  test("listAssets: server-side pagination + filters + search + reference counts", async () => {
    // Seed a small known page of assets.
    const markers = ["p1", "p2", "p3", "p4", "p5"];
    for (const m of markers) {
      await trackedRegister({
        storageProvider: "local",
        storageKey: `_mediatest/page/${m}.png`,
        originalFilename: `${m}.png`,
        mimeType: "image/png",
        byteSize: 10,
        source: m === "p5" ? "legacy_backfill" : "campaign_upload",
      });
    }

    // Pagination.
    const page1 = await registry.listAssets({ search: "_mediatest/page/" }, { skip: 0, take: 2 });
    expect(page1.assets.length).toBe(2);
    expect(page1.total).toBe(5);
    const page3 = await registry.listAssets({ search: "_mediatest/page/" }, { skip: 4, take: 2 });
    expect(page3.assets.length).toBe(1);

    // Source filter narrows the total.
    const legacyOnly = await registry.listAssets({ search: "_mediatest/page/", source: "legacy_backfill" }, { skip: 0, take: 10 });
    expect(legacyOnly.total).toBe(1);
    expect(legacyOnly.assets[0].storageKey.endsWith("p5.png")).toBeTrue();

    // Provider filter.
    const localOnly = await registry.listAssets({ search: "_mediatest/page/", provider: "local" }, { skip: 0, take: 10 });
    expect(localOnly.total).toBe(5);
    const r2Only = await registry.listAssets({ search: "_mediatest/page/", provider: "r2" }, { skip: 0, take: 10 });
    expect(r2Only.total).toBe(0);

    // Reference-count join (single groupBy — no N+1). Assets with ZERO
    // verified refs are absent from the groupBy result — the route layer
    // bridges that to 0 via `counts.get(id) ?? 0`.
    const counts = await registry.verifiedReferenceCounts(page1.assets.map((a) => a.id));
    expect(counts.size).toBe(0);
    expect(counts.get(page1.assets[0].id)).toBeUndefined();

    // Unreferenced + scanned filter requires a scan first.
    await reconciliation.runReconciliation();
    const unreferenced = await registry.listAssets({ search: "_mediatest/page/", referenceStatus: "unreferenced" }, { skip: 0, take: 10 });
    expect(unreferenced.total).toBe(5); // scanned, zero references discovered
    const unknown = await registry.listAssets({ search: "_mediatest/page/", referenceStatus: "unknown" }, { skip: 0, take: 10 });
    expect(unknown.total).toBe(0); // every asset is now covered by a scan
  });

  test("registryStats aggregates counts, bytes, providers and run markers", async () => {
    const stats = await registry.registryStats();
    expect(stats.totalAssets).toBeGreaterThan(0);
    expect(stats.byProvider.find((p) => p.provider === "local")).toBeDefined();
    expect(stats.byMediaType.find((t) => t.type === "image")).toBeDefined();
    expect(stats.lastBackfillAt).toBeString(); // backfill ran during suite
    expect(stats.lastReconcileAt).toBeString(); // reconcile ran during suite
  });
});

/* ====================================================================== F */

describe.skipIf(IN_CI)("F. regression", () => {
  test("storage seam contract unchanged: putUpload → { key, url, bytes } in the managed root", async () => {
    const stored = await storage.putUpload("campaigns", `regression-${crypto.randomUUID()}.png`, new Uint8Array(PNG_1x1), {
      contentType: "image/png",
    });
    expect(stored.key).toBeString();
    expect(stored.url).toBe(`/uploads/${stored.key}`);
    expect(stored.bytes).toBe(PNG_1x1.length);
  });

  test("import runner fallback preserved: SSRF/private host copy returns null (source-URL fallback behaviour)", async () => {
    // 127.0.0.1 is a private host — assertPublicHost rejects before any
    // network request is made; the image "falls back" to its source URL.
    const result = await runner.copyExternalImage("some-store", "http://127.0.0.1:1/img.png");
    expect(result).toBeNull();
  });

  test("image-meta sniffing: PNG / JPEG / GIF / WebP magic bytes + real dimensions", () => {
    expect(imageMeta.sniffImageMime(new Uint8Array(PNG_1x1))).toBe("image/png");
    expect(imageMeta.sniffImageMime(new Uint8Array(JPEG_MIN))).toBe("image/jpeg");
    expect(imageMeta.sniffImageMime(new Uint8Array(GIF_1x1))).toBe("image/gif");
    expect(imageMeta.sniffImageMime(new Uint8Array(WEBP_1x1))).toBe("image/webp");
    expect(imageMeta.sniffImageMime(new Uint8Array(Buffer.from("plain text")))).toBeNull();
    expect(imageMeta.imageDimensions(new Uint8Array(PNG_1x1), "image/png")).toEqual({ width: 1, height: 1 });
    expect(imageMeta.imageDimensions(new Uint8Array(GIF_1x1), "image/gif")).toEqual({ width: 1, height: 1 });
  });

  test("HTTP: new admin library routes reject unauthenticated access (401 envelope)", async () => {
    const paths = [
      "/api/admin/media-infra/library",
      "/api/admin/media-infra/library/stats",
    ];
    for (const p of paths) {
      const res = await fetch(`${TEST_BASE_URL}${p}`);
      expect(res.status).toBe(401);
      const body = (await res.json()) as { error?: { code?: string } };
      expect(body.error?.code).toBe("UNAUTHORIZED");
    }
    const post = await fetch(`${TEST_BASE_URL}/api/admin/media-infra/library/backfill`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    expect(post.status).toBe(401);
    // Campaign media route regression: still requires an authenticated admin.
    const campaign = await fetch(`${TEST_BASE_URL}/api/admin/campaign-media`, { method: "POST" });
    expect(campaign.status).toBe(401);
  });
});
