// ============================================================================
// src/lib/__tests__/phase2c-processing-video.test.ts — PHASE 2C suite.
// ----------------------------------------------------------------------------
// bun:test (repo convention). IMAGE tests run REAL Sharp over the REAL local
// storage driver (throwaway UPLOADS_DIR) and the REAL registry DB, with
// namespaced rows + full cleanup. VIDEO tests are 100% MOCKED at the provider
// boundary (scripted global fetch — never a real Bunny Stream credential,
// never a network request); provider-unconfigured honesty paths are tested
// against the REAL env state.
//
// Coverage (spec §19 matrix):
//   IMAGE — JPEG/PNG/WebP input, transparent-PNG preservation, AVIF
//   generation, JPEG fallback, EXIF orientation + metadata strip, corrupt
//   rejection, pixel-bomb rejection, GIF animation preservation, no-upscale,
//   variant generation + registry rows, duplicate-job prevention, failure →
//   retry → dead-letter, resolver batching, upload-enqueue regression.
//   VIDEO — tus auth shape, unconfigured honesty, ownership + size/format/
//   per-product policies, webhook secret/idempotency/guid validation,
//   provider-truth status mapping + duration policy, draft privacy.
//
// Run: bun test src/lib/__tests__/phase2c-processing-video.test.ts
// ============================================================================
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";

let uploadsTempDir: string;
const createdAssetIds: string[] = [];
const createdVideoIds: string[] = [];
const createdProductIds: string[] = [];
const createdStoreIds: string[] = [];
let realFetch: typeof fetch;

// CI GUARD (2026-12-24): image-pipeline section is DB-backed (REAL registry
// DB) and the HTTP section needs the live dev server — GitHub Actions runs
// with a dummy SUPABASE_DATABASE_URL (ci:ci@127.0.0.1:5432) and no server,
// so the whole file is skipped there (twin guards in media-registry /
// phase2b-lifecycle-migration). Fully active in local/dev runs where bun
// auto-loads .env. The afterAll db import + fetch restore MUST stay guarded
// too: resetting globalThis.fetch to undefined would poison later test
// files sharing this bun process.
const IN_CI = process.env.CI === "true";

beforeAll(async () => {
  if (IN_CI) return; // no database/dev server in CI — describes below are skipped
  uploadsTempDir = await mkdtemp(path.join(tmpdir(), "p2c-processing-test-"));
  process.env.UPLOADS_DIR = uploadsTempDir;
  realFetch = globalThis.fetch;
});

afterAll(async () => {
  if (IN_CI) return; // nothing was set up — restoring fetch=undefined would poison the process
  globalThis.fetch = realFetch;
  const { db } = await import("@/lib/db");
  // Namespaced cleanup, child-first.
  for (const vid of createdVideoIds) {
    await db.productVideo.deleteMany({ where: { mediaVideoId: vid } }).catch(() => undefined);
  }
  await db.streamWebhookEvent.deleteMany({ where: { libraryId: "p2cstreamlib" } }).catch(() => undefined);
  await db.mediaVideo.deleteMany({ where: { id: { in: createdVideoIds } } }).catch(() => undefined);
  await db.mediaProcessingJob.deleteMany({ where: { mediaAssetId: { in: createdAssetIds } } }).catch(() => undefined);
  await db.mediaAssetVariant.deleteMany({ where: { mediaAssetId: { in: createdAssetIds } } }).catch(() => undefined);
  await db.mediaAsset.deleteMany({ where: { id: { in: createdAssetIds } } }).catch(() => undefined);
  await db.product.deleteMany({ where: { id: { in: createdProductIds } } }).catch(() => undefined);
  await db.store.deleteMany({ where: { id: { in: createdStoreIds } } }).catch(() => undefined);
  await rm(uploadsTempDir, { recursive: true, force: true }).catch(() => undefined);
});

/* --------------------------------------------------------------- helpers */

async function makeTestImage(opts: { width: number; height?: number; format?: "jpeg" | "png" | "webp"; alpha?: boolean; orientation?: number }): Promise<Uint8Array> {
  const sharpMod = await import("sharp");
  const sharp = sharpMod.default;
  let pipe = sharp({
    create: {
      width: opts.width,
      height: opts.height ?? opts.width,
      channels: opts.alpha ? 4 : 3,
      background: opts.alpha ? { r: 0, g: 128, b: 128, alpha: 0 } : { r: 42, g: 157, b: 143 },
    },
  });
  if (opts.orientation) {
    // A JPEG carrying an EXIF orientation tag (rotated capture posture).
    pipe = pipe.withMetadata({ orientation: opts.orientation });
  }
  const buf = await (opts.alpha ? pipe.png() : opts.format === "png" ? pipe.png() : opts.format === "webp" ? pipe.webp() : pipe.jpeg()).toBuffer();
  return new Uint8Array(buf);
}

async function uploadAndRegister(bytes: Uint8Array, filename: string, contentType: string, source: "campaign_upload" | "import_image_copy" = "campaign_upload") {
  const { putUploadAndRegister } = await import("@/lib/media/service");
  const res = await putUploadAndRegister({
    subDir: "campaigns",
    filename,
    bytes,
    contentType,
    source,
    originalFilename: filename,
  });
  expect(res.registered).toBe(true);
  expect(res.assetId).toBeTruthy();
  createdAssetIds.push(res.assetId as string);
  return res;
}

/** The shared worker step — claims + processes exactly one job. */
async function runOneJob(): Promise<unknown> {
  const { runNextJob } = await import("@/lib/media/processing/worker-runtime");
  return runNextJob("p2c-test-worker", 5_000);
}

async function variantsOf(assetId: string) {
  const { db } = await import("@/lib/db");
  return db.mediaAssetVariant.findMany({
    where: { mediaAssetId: assetId },
    orderBy: [{ width: "asc" }, { format: "asc" }],
  });
}

/* ===================================================================== */
/* A. IMAGE PIPELINE (real Sharp + real local storage + real registry)    */
/* ===================================================================== */

describe.skipIf(IN_CI)("phase2c image pipeline", () => {
  test("A1 JPEG input → webp + jpeg variants, registry rows with real facts", async () => {
    const bytes = await makeTestImage({ width: 1600, height: 1200, format: "jpeg" });
    const res = await uploadAndRegister(bytes, `p2c-a1-${Date.now()}.jpg`, "image/jpeg");
    const outcome = await runOneJob();
    expect((outcome as { kind: string }).kind).toBe("done");
    const vs = await variantsOf(res.assetId as string);
    // 1600px original → rungs 640/1280 (1920 skipped: never upscale).
    const names = vs.map((v) => v.variantName).sort();
    expect(names).toEqual(["w1280-jpeg", "w1280-webp", "w640-jpeg", "w640-webp"]);
    for (const v of vs) {
      expect(v.status).toBe("ready");
      expect(v.width).toBeGreaterThan(0);
      expect(v.width).toBeLessThanOrEqual(1280);
      expect(v.height).toBeGreaterThan(0);
      expect(Number(v.byteSize)).toBeGreaterThan(0);
      expect(v.checksumSha256).toMatch(/^[0-9a-f]{64}$/);
      expect(v.publicUrl).toContain("__w");
      expect(v.publicUrl).toContain("_v1.");
    }
    const { db } = await import("@/lib/db");
    const asset = await db.mediaAsset.findUnique({ where: { id: res.assetId as string } });
    expect(asset?.processingStatus).toBe("complete");
    expect(asset?.processedAt).toBeTruthy();
  });

  test("A2 no upscaling: small original produces only rungs below it", async () => {
    const bytes = await makeTestImage({ width: 400, height: 300, format: "jpeg" });
    const res = await uploadAndRegister(bytes, `p2c-a2-${Date.now()}.jpg`, "image/jpeg");
    await runOneJob();
    const vs = await variantsOf(res.assetId as string);
    // campaign_creative rungs 640/1280/1920 are ALL ≥ 400 → no variants at all;
    // the original IS the answer (and the job completes honestly).
    expect(vs.length).toBe(0);
    const { db } = await import("@/lib/db");
    const asset = await db.mediaAsset.findUnique({ where: { id: res.assetId as string } });
    expect(asset?.processingStatus).toBe("complete");
  });

  test("A3 transparent PNG → webp keeps alpha, jpeg composites white", async () => {
    const bytes = await makeTestImage({ width: 900, height: 900, alpha: true });
    const res = await uploadAndRegister(bytes, `p2c-a3-${Date.now()}.png`, "image/png");
    await runOneJob();
    const vs = await variantsOf(res.assetId as string);
    expect(vs.length).toBeGreaterThan(0);
    const sharp = (await import("sharp")).default;
    for (const v of vs) {
      const meta = await sharp(v.publicUrl!.replace("/uploads/", `${uploadsTempDir}/`)).metadata();
      if (v.format === "webp") {
        expect(meta.hasAlpha).toBe(true); // transparency preserved
      } else {
        expect(meta.hasAlpha).toBeFalsy(); // jpeg fallback flattened to white
      }
    }
  });

  test("A4 EXIF orientation applied + all metadata stripped", async () => {
    // Orientation 6 = rotate 90 CW at capture.
    const bytes = await makeTestImage({ width: 800, height: 600, format: "jpeg", orientation: 6 });
    const res = await uploadAndRegister(bytes, `p2c-a4-${Date.now()}.jpg`, "image/jpeg");
    await runOneJob();
    const vs = await variantsOf(res.assetId as string);
    const sharp = (await import("sharp")).default;
    const webp = vs.find((v) => v.variantName === "w640-webp");
    expect(webp).toBeTruthy();
    // 800x600 with orientation 6 → upright = 600x800; resize({width:640})
    // is capped by withoutEnlargement → stays 600x800 (no upscale of the
    // upright width) — the guard proving itself on the rotated edge.
    expect(webp?.width).toBe(600);
    expect(webp?.height).toBe(800);
    const meta = await sharp(webp!.publicUrl!.replace("/uploads/", `${uploadsTempDir}/`)).metadata();
    expect(meta.orientation).toBeUndefined(); // EXIF stripped (never re-serialized)
  });

  test("A5 animated GIF → animation preserved (webp only, no flatten)", async () => {
    // Real 2-frame animated GIF (Pillow-generated fixture, loop 2).
    const sharp = (await import("sharp")).default;
    const { ANIMATED_GIF_BYTES } = await import("./fixtures-p2c");
    const gif = ANIMATED_GIF_BYTES();
    const res = await uploadAndRegister(gif, `p2c-a5-${Date.now()}.gif`, "image/gif");
    await runOneJob();
    const vs = await variantsOf(res.assetId as string);
    expect(vs.length).toBeGreaterThan(0);
    for (const v of vs) {
      expect(v.format).toBe("webp"); // ONLY webp for animated sources
    }
    const webp = vs[0];
    // Reading animated output needs animated:true on decode for page metadata.
    const meta = await sharp(webp.publicUrl!.replace("/uploads/", `${uploadsTempDir}/`), { animated: true }).metadata();
    expect(meta.pages).toBeGreaterThan(1); // animation survived
    expect(meta.loop).toBeGreaterThan(0);
  });

  test("A6 corrupted bytes rejected honestly (original untouched)", async () => {
    const garbage = new Uint8Array(256).fill(0x00);
    garbage.set([0xff, 0xd8, 0xff], 0); // valid JPEG magic, garbage body
    const res = await uploadAndRegister(garbage, `p2c-a6-${Date.now()}.jpg`, "image/jpeg");
    const outcome = await runOneJob();
    expect((outcome as { kind: string }).kind).toBe("failed");
    const { db } = await import("@/lib/db");
    const job = await db.mediaProcessingJob.findFirst({ where: { mediaAssetId: res.assetId as string } });
    expect(job?.errorCategory).toMatch(/corrupt|format_unsupported/);
    const asset = await db.mediaAsset.findUnique({ where: { id: res.assetId as string } });
    expect(asset?.processingStatus).toBe("failed");
    // The ORIGINAL still delivers — file exists, URL intact.
    const { getUpload } = await import("@/lib/storage");
    const original = await getUpload(asset!.storageKey);
    expect(original).not.toBeNull();
  });

  test("A7 decompression-bomb guard (pixel ceiling)", async () => {
    const bytes = await makeTestImage({ width: 1600, height: 1200, format: "jpeg" });
    const { db } = await import("@/lib/db");
    // Shrink the ceiling to below this image's pixels for the duration.
    const existing = await db.setting.findUnique({ where: { key: "media.image_processing.max_pixels" } });
    await db.setting.upsert({
      where: { key: "media.image_processing.max_pixels" },
      create: { key: "media.image_processing.max_pixels", valueJson: "1000000" },
      update: { valueJson: "1000000" },
    });
    try {
      const res = await uploadAndRegister(bytes, `p2c-a7-${Date.now()}.jpg`, "image/jpeg");
      const outcome = await runOneJob();
      expect((outcome as { kind: string }).kind).toBe("failed");
      const { db: db2 } = await import("@/lib/db");
      const job = await db2.mediaProcessingJob.findFirst({ where: { mediaAssetId: res.assetId as string } });
      expect(job?.errorCategory).toBe("excessive_pixels");
    } finally {
      await db.setting.upsert({
        where: { key: "media.image_processing.max_pixels" },
        create: { key: "media.image_processing.max_pixels", valueJson: existing?.valueJson ?? "40000000" },
        update: { valueJson: existing?.valueJson ?? "40000000" },
      });
    }
  });

  test("A8 AVIF generation when the format is enabled", async () => {
    const { db } = await import("@/lib/db");
    const existing = await db.setting.findUnique({ where: { key: "media.image_processing.formats" } });
    await db.setting.upsert({
      where: { key: "media.image_processing.formats" },
      create: { key: "media.image_processing.formats", valueJson: JSON.stringify(["webp", "avif", "jpeg"]) },
      update: { valueJson: JSON.stringify(["webp", "avif", "jpeg"]) },
    });
    try {
      const bytes = await makeTestImage({ width: 1500, height: 1000, format: "webp" });
      const res = await uploadAndRegister(bytes, `p2c-a8-${Date.now()}.webp`, "image/webp");
      await runOneJob();
      const vs = await variantsOf(res.assetId as string);
      const avif = vs.find((v) => v.format === "avif");
      expect(avif).toBeTruthy();
      expect(avif?.publicUrl).toContain(".avif");
      const sharp = (await import("sharp")).default;
      const meta = await sharp(avif!.publicUrl!.replace("/uploads/", `${uploadsTempDir}/`)).metadata();
      // sharp decodes AVIF as the HEIF container family it IS — the variant
      // row itself carries format "avif" + .avif extension + image/avif mime.
      expect(["avif", "heif"]).toContain(meta.format);
    } finally {
      await db.setting.upsert({
        where: { key: "media.image_processing.formats" },
        create: { key: "media.image_processing.formats", valueJson: existing?.valueJson ?? JSON.stringify(["webp", "jpeg"]) },
        update: { valueJson: existing?.valueJson ?? JSON.stringify(["webp", "jpeg"]) },
      });
    }
  });

  test("A9 duplicate-job prevention: re-enqueue is the SAME row", async () => {
    const bytes = await makeTestImage({ width: 1100, height: 800, format: "jpeg" });
    const res = await uploadAndRegister(bytes, `p2c-a9-${Date.now()}.jpg`, "image/jpeg");
    const { enqueueImageProcessingJob } = await import("@/lib/media/processing/image-jobs");
    const j1 = await enqueueImageProcessingJob(res.assetId as string, "campaign_creative");
    const j2 = await enqueueImageProcessingJob(res.assetId as string, "campaign_creative");
    expect(j1).toBe(j2); // identical job row id — duplicates collapse
    await runOneJob();
    // Re-enqueue AFTER completion must NOT restart a completed job.
    await enqueueImageProcessingJob(res.assetId as string, "campaign_creative");
    const { db } = await import("@/lib/db");
    const job = await db.mediaProcessingJob.findUnique({ where: { id: j1 as string } });
    expect(job?.status).toBe("completed");
  });

  test("A10 failed job retries to dead-letter after the attempts cap", async () => {
    const garbage = new Uint8Array(64).fill(0x41);
    const res = await uploadAndRegister(garbage, `p2c-a10-${Date.now()}.jpg`, "image/jpeg");
    const { db } = await import("@/lib/db");
    // Cap attempts at 2 for the test, then drive both attempts.
    await db.mediaProcessingJob.updateMany({ where: { mediaAssetId: res.assetId as string }, data: { maxAttempts: 2 } });
    const o1 = (await runOneJob()) as { kind: string };
    expect(o1.kind).toBe("failed");
    // Requeue (the retry path), attempt 2 → dead.
    await db.mediaProcessingJob.updateMany({ where: { mediaAssetId: res.assetId as string, status: "failed" }, data: { status: "queued" } });
    const o2 = (await runOneJob()) as { kind: string };
    expect(o2.kind).toBe("failed");
    const job = await db.mediaProcessingJob.findFirst({ where: { mediaAssetId: res.assetId as string } });
    expect(job?.status).toBe("dead");
    expect(job?.attempts).toBe(2);
    const log = await db.activityLog.findFirst({ where: { action: "media.processing.job_dead", entityId: job?.id } });
    expect(log).toBeTruthy(); // dead-letter is a loud system event
  });

  test("A11 resolver batches URLs and answers honestly for unknown ones", async () => {
    const { resolveVariantIndex, __clearResolverCacheForTests } = await import("@/lib/media/processing/resolver");
    __clearResolverCacheForTests();
    const bytes = await makeTestImage({ width: 1300, height: 900, format: "jpeg" });
    const res = await uploadAndRegister(bytes, `p2c-a11-${Date.now()}.jpg`, "image/jpeg");
    await runOneJob();
    const asset = await (await import("@/lib/db")).db.mediaAsset.findUnique({ where: { id: res.assetId as string } });
    const urls = [asset!.publicUrl!, "https://external.example.com/x.jpg", "/api/img/placeholder?w=900"];
    const index = await resolveVariantIndex(urls);
    expect(index.get(asset!.publicUrl!)?.sources.length).toBeGreaterThan(0);
    expect(index.get("https://external.example.com/x.jpg")).toBeNull(); // external → honest null
    expect(index.get("/api/img/placeholder?w=900")).toBeNull();
  });

  test("A12 read-back works through the seam (getUpload)", async () => {
    const bytes = await makeTestImage({ width: 700, height: 500, format: "png" });
    const res = await uploadAndRegister(bytes, `p2c-a12-${Date.now()}.png`, "image/png");
    const { db } = await import("@/lib/db");
    const asset = await db.mediaAsset.findUnique({ where: { id: res.assetId as string } });
    const { getUpload } = await import("@/lib/storage");
    const read = await getUpload(asset!.storageKey);
    expect(read?.bytes.length).toBe(bytes.length);
    expect(await getUpload("campaigns/no-such-file.png")).toBeNull(); // 404 → first-class null
  });
});

/* ===================================================================== */
/* B. VIDEO (mocked provider boundary; unconfigured-honesty vs real env) */
/* ===================================================================== */

describe.skipIf(IN_CI)("phase2c video streaming", () => {
  test("B1 tus auth shape: SHA-256 hex of the Stream key (never the raw key)", async () => {
    const { tusAuthorizationValue } = await import("@/lib/media/video/stream-client");
    const key = "p2c-test-stream-key";
    const value = tusAuthorizationValue(key);
    expect(value).toBe(createHash("sha256").update(key).digest("hex"));
    expect(value).toMatch(/^[0-9a-f]{64}$/);
    expect(value).not.toContain(key);
  });

  test("B2 unconfigured provider: authorization fails with the honest 503", async () => {
    const { __resetStreamConfigForTests } = await import("@/lib/media/video/stream-config");
    const prev = { ...process.env };
    delete process.env.BUNNY_STREAM_LIBRARY_ID;
    delete process.env.BUNNY_STREAM_API_KEY;
    delete process.env.BUNNY_STREAM_WEBHOOK_SECRET;
    __resetStreamConfigForTests();
    try {
      const { authorizeProductVideoUpload } = await import("@/lib/media/video/video-service");
      let thrown: unknown;
      try {
        await authorizeProductVideoUpload({ storeId: "s", sellerUserId: "u", productId: "p", filename: "v.mp4", declaredSizeBytes: 1000 });
      } catch (e) {
        thrown = e;
      }
      expect(thrown).toBeInstanceOf(Error);
      expect((thrown as { message?: string }).message).toContain("not configured");
    } finally {
      Object.assign(process.env, prev);
      __resetStreamConfigForTests();
    }
  });

  test("B3 webhook secret: constant-time compare (match, mismatch, missing)", async () => {
    const { webhookSecretMatches } = await import("@/lib/media/video/stream-client");
    const secret = "p2c-webhook-secret-0123456789abcdef";
    expect(webhookSecretMatches(secret, secret)).toBe(true);
    expect(webhookSecretMatches("wrong", secret)).toBe(false);
    expect(webhookSecretMatches(null, secret)).toBe(false);
    expect(webhookSecretMatches(undefined, secret)).toBe(false);
  });

  test("B4 status mapping: provider numerics → registry vocabulary", async () => {
    const { mapBunnyStatus } = await import("@/lib/media/video/stream-client");
    expect(mapBunnyStatus(0)).toBe("created");
    expect(mapBunnyStatus(1)).toBe("uploaded");
    expect(mapBunnyStatus(2)).toBe("processing");
    expect(mapBunnyStatus(3)).toBe("ready");
    expect(mapBunnyStatus(4)).toBe("processing"); // Warning → keep watching
    expect(mapBunnyStatus(-1)).toBe("deleted");
    expect(mapBunnyStatus(5)).toBe("failed");
  });

  test("B5 full mocked flow: authorize → webhook → provider-truth ready → product attach → idempotency", async () => {
    const { __resetStreamConfigForTests } = await import("@/lib/media/video/stream-config");
    const prev = { ...process.env };
    process.env.BUNNY_STREAM_LIBRARY_ID = "p2cstreamlib";
    process.env.BUNNY_STREAM_API_KEY = "p2c-stream-key";
    process.env.BUNNY_STREAM_WEBHOOK_SECRET = "p2c-webhook-secret-0123456789abcdef";
    __resetStreamConfigForTests();

    // A real store + product (namespaced), owned by the test store.
    const { db } = await import("@/lib/db");
    const store = await db.store.create({ data: { name: "zz-p2c-video-store", slug: `zz-p2c-video-${Date.now()}` } });
    createdStoreIds.push(store.id);
    const product = await db.product.create({ data: { storeId: store.id, title: "zz-p2c video product", slug: `zz-p2c-vp-${Date.now()}` } });
    createdProductIds.push(product.id);

    // Provider mock: create returns a guid; get returns a READY video.
    const guid = `p2c-${Math.random().toString(36).slice(2)}`;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.startsWith("https://api.bunny.net/video/p2cstreamlib") && method === "POST") {
        return new Response(JSON.stringify({ guid }), { status: 200 });
      }
      if (url.startsWith(`https://api.bunny.net/video/p2cstreamlib/${guid}`) && method === "GET") {
        return new Response(
          JSON.stringify({
            guid,
            title: product.title,
            status: 3, // Ready
            length: 42,
            width: 1920,
            height: 1080,
            encodeProgress: 100,
            previewUrls: ["https://vz-example.b-cdn.net/p2c-poster.jpg"],
            availableResolutions: ["240p", "360p", "720p", "1080p"],
            storageSize: 51_000_000,
          }),
          { status: 200 }
        );
      }
      throw new Error(`unexpected fetch in test: ${url}`);
    }) as unknown as typeof fetch;

    try {
      const { authorizeProductVideoUpload, processBunnyStreamWebhook } = await import("@/lib/media/video/video-service");

      // 1. Authorization with policy enforcement data.
      const authz = await authorizeProductVideoUpload({
        storeId: store.id,
        sellerUserId: "p2c-seller",
        productId: product.id,
        filename: "demo.mp4",
        declaredSizeBytes: 51_000_000,
        mimeType: "video/mp4",
      });
      expect(authz.tusEndpoint).toContain("https://video.bunny.net/tus/p2cstreamlib/");
      expect(authz.tusAuthorization).toMatch(/^[0-9a-f]{64}$/); // NOT the raw key
      expect(authz.policy.maxSizeMb).toBe(100);
      createdVideoIds.push(authz.videoId);

      // 2. Size policy rejection.
      let oversize: unknown;
      try {
        await authorizeProductVideoUpload({ storeId: store.id, sellerUserId: "p2c-seller", productId: product.id, filename: "big.mp4", declaredSizeBytes: 200 * 1024 * 1024 });
      } catch (e) {
        oversize = e;
      }
      expect((oversize as { message?: string }).message).toContain("MB limit");

      // 3. Format policy rejection.
      let badformat: unknown;
      try {
        await authorizeProductVideoUpload({ storeId: store.id, sellerUserId: "p2c-seller", productId: product.id, filename: "clip.avi", declaredSizeBytes: 1000 });
      } catch (e) {
        badformat = e;
      }
      expect((badformat as { message?: string }).message).toContain("Unsupported video format");

      // 4. Cross-store rejection: another store's product id.
      const otherStore = await db.store.create({ data: { name: "zz-p2c-other-store", slug: `zz-p2c-other-${Date.now()}` } });
      createdStoreIds.push(otherStore.id);
      let cross: unknown;
      try {
        await authorizeProductVideoUpload({ storeId: otherStore.id, sellerUserId: "p2c-seller", productId: product.id, filename: "steal.mp4", declaredSizeBytes: 1000 });
      } catch (e) {
        cross = e;
      }
      expect((cross as { message?: string }).message).toContain("Product not found in your store");

      // 5. Webhook: wrong secret → rejected BEFORE any provider call.
      const rejected = await processBunnyStreamWebhook({
        libraryId: "p2cstreamlib",
        videoGuid: guid,
        eventName: "video:encodingCompleted",
        webhookId: "wh-p2c-1",
        bodyDigest: "0".repeat(64),
        receivedSecret: "wrong-secret",
      });
      expect(rejected.kind).toBe("rejected");

      // 6. Webhook: unknown guid → rejected (never processed).
      const unknown = await processBunnyStreamWebhook({
        libraryId: "p2cstreamlib",
        videoGuid: "not-registered-guid",
        eventName: "video:created",
        webhookId: "wh-p2c-2",
        bodyDigest: "1".repeat(64),
        receivedSecret: process.env.BUNNY_STREAM_WEBHOOK_SECRET,
      });
      expect(unknown.kind).toBe("rejected");

      // 7. Webhook: valid → provider re-fetch → ready → ProductVideo attached.
      const processed = await processBunnyStreamWebhook({
        libraryId: "p2cstreamlib",
        videoGuid: guid,
        eventName: "video:encodingCompleted",
        webhookId: "wh-p2c-3",
        bodyDigest: "2".repeat(64),
        receivedSecret: process.env.BUNNY_STREAM_WEBHOOK_SECRET,
      });
      expect(processed.kind).toBe("processed");
      const video = await db.mediaVideo.findUnique({ where: { id: authz.videoId } });
      expect(video?.status).toBe("ready");
      expect(video?.durationSeconds).toBe(42);
      expect(video?.posterUrl).toContain("p2c-poster");
      expect(video?.playbackUrl).toContain("https://iframe.bunny.net/p2cstreamlib/");
      const pv = await db.productVideo.findFirst({ where: { productId: product.id } });
      expect(pv?.mediaVideoId).toBe(authz.videoId);

      // 8. Duplicate webhook → duplicate, no re-processing.
      const dup = await processBunnyStreamWebhook({
        libraryId: "p2cstreamlib",
        videoGuid: guid,
        eventName: "video:encodingCompleted",
        webhookId: "wh-p2c-3",
        bodyDigest: "2".repeat(64),
        receivedSecret: process.env.BUNNY_STREAM_WEBHOOK_SECRET,
      });
      expect(dup.kind).toBe("duplicate");
    } finally {
      globalThis.fetch = realFetch;
      Object.assign(process.env, prev);
      __resetStreamConfigForTests();
    }
  });

  test("B6 duration policy: provider-reported over-limit → failed with policy category", async () => {
    const { __resetStreamConfigForTests } = await import("@/lib/media/video/stream-config");
    const prev = { ...process.env };
    process.env.BUNNY_STREAM_LIBRARY_ID = "p2cstreamlib";
    process.env.BUNNY_STREAM_API_KEY = "p2c-stream-key";
    process.env.BUNNY_STREAM_WEBHOOK_SECRET = "p2c-webhook-secret-0123456789abcdef";
    __resetStreamConfigForTests();

    const { db } = await import("@/lib/db");
    const store = await db.store.create({ data: { name: "zz-p2c-dur-store", slug: `zz-p2c-dur-${Date.now()}` } });
    createdStoreIds.push(store.id);
    const product = await db.product.create({ data: { storeId: store.id, title: "zz-p2c dur product", slug: `zz-p2c-dp-${Date.now()}` } });
    createdProductIds.push(product.id);

    const guid = `p2c-${Math.random().toString(36).slice(2)}`;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const method = init?.method ?? "GET";
      if (method === "POST") return new Response(JSON.stringify({ guid }), { status: 200 });
      return new Response(JSON.stringify({ guid, status: 3, length: 999, width: 1280, height: 720, encodeProgress: 100, previewUrls: [], availableResolutions: [] }), { status: 200 });
    }) as unknown as typeof fetch;

    try {
      const { authorizeProductVideoUpload, syncVideoFromProvider } = await import("@/lib/media/video/video-service");
      const authz = await authorizeProductVideoUpload({ storeId: store.id, sellerUserId: "p2c-seller", productId: product.id, filename: "long.mp4", declaredSizeBytes: 1000 });
      createdVideoIds.push(authz.videoId);
      const sync = await syncVideoFromProvider(authz.videoId);
      expect(sync.status).toBe("failed"); // provider says ready, policy says 999s > 120s
      const video = await db.mediaVideo.findUnique({ where: { id: authz.videoId } });
      expect(video?.failureCategory).toBe("policy_duration");
      const pv = await db.productVideo.findFirst({ where: { productId: product.id } });
      expect(pv).toBeNull(); // NOT attached: policy-violating videos stay private
    } finally {
      globalThis.fetch = realFetch;
      Object.assign(process.env, prev);
      __resetStreamConfigForTests();
    }
  });
});

/* ===================================================================== */
/* C. DELIVERY SURFACE smoke (live dev server, read-only endpoints)      */
/* ===================================================================== */

describe.skipIf(IN_CI)("phase2c delivery surfaces (HTTP)", () => {
  const BASE = process.env.SMOKE_BASE ?? "http://127.0.0.1:3002";

  test("C1 /api/media/resolve batches and answers public variant facts", async () => {
    const res = await fetch(`${BASE}/api/media/resolve`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ urls: ["https://external.example.com/a.jpg"] }),
    });
    expect(res.ok).toBe(true);
    const json = (await res.json()) as { data?: { resolutions?: Record<string, unknown> } };
    expect(json.data?.resolutions?.["https://external.example.com/a.jpg"]).toBeNull();
  });

  test("C2 /api/public/product-video: unknown product → honest null (no draft leak)", async () => {
    const res = await fetch(`${BASE}/api/public/product-video?productId=nonexistent-p2c`);
    expect(res.ok).toBe(true);
    const json = (await res.json()) as { data?: unknown };
    expect(json.data).toBeNull();
  });
});
