// ============================================================================
// src/lib/media/processing/image-processor.ts — PHASE 2C (2026-12-22).
// ----------------------------------------------------------------------------
// The Sharp pipeline itself (spec §3). Provider-INDEPENDENT by construction:
// reads the original back through the storage SEAM (getUpload) and writes
// derivatives back through the SAME seam (putUpload) — the processor never
// imports a driver and works identically under local / r2 / bunny.
//
// Pipeline per variant:
//   sharp(original) → .rotate() [EXIF auto-orientation] → resize({width,
//   withoutEnlargement}) → format encoder → bytes → putUpload → MediaAssetVariant row
//
// GUARANTEES (spec §3B/§7):
//   • The ORIGINAL object is never modified, never re-uploaded, never deleted —
//     derivatives get NEW versioned keys beside it (image-variants.ts).
//   • EXIF metadata (including GPS/location) never survives: sharp strips all
//     metadata unless withMetadata() is called — it never is here.
//   • Orientation is applied (.rotate() with no angle = auto-orient), so
//     rotated-phone photos land upright with orientation tag gone.
//   • Transparency: webp/avif preserve alpha; the JPEG FALLBACK composites
//     onto white (flattening) — the only place alpha is deliberately lost,
//     documented and unavoidable for JPEG.
//   • Animation: animated GIF/WebP inputs skip avif/jpeg entirely (flattening
//     or dropping frames would damage them) and produce ANIMATED webp
//     variants only — the original stays the universal fallback.
//   • Never upscale: only widths strictly below the original are generated.
//   • sRGB conversion: every derivative is normalized to sRGB
//     (toColourspace("srgb")) so wide-gamut inputs render uniformly.
//
// Failure contract (spec §7): a variant failure is recorded on the variant
// row (status "failed" + errorCategory) WITHOUT failing the whole job when
// other variants succeeded; the ORIGINAL's delivery is never touched. The
// job-level failure path lives in image-jobs.ts.
// ============================================================================

import sharp from "sharp";
import { db } from "@/lib/db";
import { getUpload, putUpload } from "@/lib/storage";
import { sha256HexBytes } from "@/lib/media/registry";
import {
  effectiveWidths,
  mimeForFormat,
  splitOriginalKey,
  variantFilename,
  variantName,
} from "./image-variants";
import { qualityFor, type ImageProfile, type ProcessingConfig, type VariantFormat } from "./image-profile";
import { validateImageInput, type ValidatedImage } from "./image-validation";

// Resource posture (spec §6/§18): no disk cache (zero temp files), a small
// in-memory cache, single-threaded libvips concurrency. Bound once per process.
sharp.cache({ files: 0, items: 8, memory: 48 });
sharp.concurrency(1);

export type VariantOutcome = {
  name: string;
  format: VariantFormat;
  width: number;
  height: number;
  bytes: number;
  key: string;
  url: string;
  ok: boolean;
  errorCategory?: string;
};

export type ProcessAssetOutcome = {
  jobOutcome: "completed" | "failed";
  validated: ValidatedImage | null;
  validationCategory?: string;
  validationReason?: string;
  variants: VariantOutcome[];
};

/** Encode one derivative (bytes + actual output dimensions). Throws on sharp
 *  errors — the caller classifies per-variant failures. */
async function encodeVariant(
  original: Uint8Array,
  image: ValidatedImage,
  targetWidth: number,
  profile: ImageProfile,
  format: VariantFormat,
  cfg: ProcessingConfig
): Promise<{ bytes: Uint8Array; width: number; height: number }> {
  const quality = qualityFor(format, cfg);
  let pipe = sharp(original, {
    // Animated inputs keep their pages; static inputs single-page as usual.
    animated: image.animated,
    limitInputPixels: false,
    failOn: "error",
  }).rotate(); // EXIF auto-orientation (no angle ⇒ orient from metadata)

  if (profile.square && !image.animated) {
    // Square-crop profile (avatars): cover-fit crop to width×width.
    pipe = pipe.resize(targetWidth, targetWidth, { fit: "cover", withoutEnlargement: true });
  } else {
    pipe = pipe.resize({ width: targetWidth, withoutEnlargement: true });
  }

  pipe = pipe.toColourspace("srgb");

  if (format === "webp") {
    pipe = pipe.webp({ quality, effort: 4, ...(image.animated ? { animated: true } : {}) });
  } else if (format === "avif") {
    pipe = pipe.avif({ quality, effort: 3 });
  } else {
    // JPEG fallback: transparency composites onto white (the only alpha-losing
    // step — JPEG has no alpha; a checkered lie is worse than white).
    if (image.hasAlpha) pipe = pipe.flatten({ background: "#ffffff" });
    pipe = pipe.jpeg({ quality, mozjpeg: true, chromaSubsampling: "4:2:0" });
  }

  const { data, info } = await pipe.toBuffer({ resolveWithObject: true });
  return { bytes: new Uint8Array(data), width: info.width, height: info.height };
}

/** Which formats this input can honestly produce (spec §3B animation rule). */
function formatsFor(image: ValidatedImage, cfg: ProcessingConfig): VariantFormat[] {
  if (image.animated) {
    // Animated: ONLY webp (animated) — avif/jpeg would flatten or drop frames.
    return cfg.formats.includes("webp") ? ["webp" as VariantFormat] : [];
  }
  return cfg.formats;
}

/**
 * Process ONE registered asset through the profile. Reads the original via
 * the storage seam, validates, generates every useful derivative, writes them
 * back through the same seam, and registers MediaAssetVariant rows
 * idempotently (unique mediaAssetId+variantName+processingVersion).
 */
export async function processImageAsset(
  assetId: string,
  profile: ImageProfile,
  cfg: ProcessingConfig,
  version: number
): Promise<ProcessAssetOutcome> {
  const asset = await db.mediaAsset.findUnique({ where: { id: assetId } });
  if (!asset) {
    return {
      jobOutcome: "failed",
      validated: null,
      validationCategory: "unknown_asset",
      validationReason: "MediaAsset row not found",
      variants: [],
    };
  }

  const original = await getUpload(asset.storageKey);
  if (!original) {
    return {
      jobOutcome: "failed",
      validated: null,
      validationCategory: "missing_original",
      validationReason: `original object not found at storage key ${asset.storageKey}`,
      variants: [],
    };
  }

  const validation = await validateImageInput(original.bytes, cfg);
  if (!validation.ok) {
    return {
      jobOutcome: "failed",
      validated: null,
      validationCategory: validation.category,
      validationReason: validation.reason,
      variants: [],
    };
  }
  const image = validation.image;

  const { subDir, filename } = splitOriginalKey(asset.storageKey);
  const widths = effectiveWidths(profile.widths, image.width);
  const formats = formatsFor(image, cfg);
  const outcomes: VariantOutcome[] = [];

  for (const width of widths) {
    for (const format of formats) {
      const name = variantName(width, format);
      const fname = variantFilename(filename, width, version, format);
      try {
        const encoded = await encodeVariant(original.bytes, image, width, profile, format, cfg);
        const stored = await putUpload(subDir, fname, encoded.bytes, { contentType: mimeForFormat(format) });
        // Idempotent registration: a retried job re-registers the same rows.
        await db.mediaAssetVariant.upsert({
          where: {
            mediaAssetId_variantName_processingVersion: {
              mediaAssetId: assetId,
              variantName: name,
              processingVersion: version,
            },
          },
          create: {
            mediaAssetId: assetId,
            variantName: name,
            format,
            storageProvider: asset.storageProvider,
            storageKey: stored.key,
            publicUrl: stored.url,
            mimeType: mimeForFormat(format),
            byteSize: BigInt(encoded.bytes.length),
            width: encoded.width,
            height: encoded.height,
            checksumSha256: sha256HexBytes(encoded.bytes),
            processingVersion: version,
            status: "ready",
            errorCategory: null,
          },
          update: {
            storageProvider: asset.storageProvider,
            storageKey: stored.key,
            publicUrl: stored.url,
            mimeType: mimeForFormat(format),
            byteSize: BigInt(encoded.bytes.length),
            width: encoded.width,
            height: encoded.height,
            checksumSha256: sha256HexBytes(encoded.bytes),
            status: "ready",
            errorCategory: null,
          },
        });
        outcomes.push({
          name,
          format,
          width: encoded.width,
          height: encoded.height,
          bytes: encoded.bytes.length,
          key: stored.key,
          url: stored.url,
          ok: true,
        });
      } catch (e) {
        // Per-variant failure: recorded, never fatal to the asset's other
        // variants, never touches the original's delivery.
        const reason = e instanceof Error ? e.message.slice(0, 200) : "unknown encode error";
        await db.mediaAssetVariant.upsert({
          where: {
            mediaAssetId_variantName_processingVersion: {
              mediaAssetId: assetId,
              variantName: name,
              processingVersion: version,
            },
          },
          create: {
            mediaAssetId: assetId,
            variantName: name,
            format,
            storageProvider: asset.storageProvider,
            storageKey: `${asset.storageKey}__${name}`,
            publicUrl: "",
            mimeType: mimeForFormat(format),
            byteSize: null,
            width: null,
            height: null,
            checksumSha256: null,
            processingVersion: version,
            status: "failed",
            errorCategory: `encode_${format}`,
          },
          update: { status: "failed", errorCategory: `encode_${format}` },
        }).catch(() => undefined);
        outcomes.push({
          name,
          format,
          width: 0,
          height: 0,
          bytes: 0,
          key: "",
          url: "",
          ok: false,
          errorCategory: `encode_${format}: ${reason}`,
        });
      }
    }
  }

  const ready = outcomes.filter((o) => o.ok).length;
  const failedCount = outcomes.length - ready;
  // Zero ATTEMPTED variants is SUCCESS (every rung ≥ original — nothing to
  // do, the original IS the answer); actual failure = attempts happened and
  // none succeeded. This distinction keeps small originals from being marked
  // "failed" (spec §4: avoid duplicate/near-identical variants).
  const attempted = outcomes.length;
  const jobOutcome = attempted === 0 ? "completed" : ready > 0 || failedCount === 0 ? "completed" : "failed";
  return {
    jobOutcome,
    validated: image,
    variants: outcomes,
  };
}
