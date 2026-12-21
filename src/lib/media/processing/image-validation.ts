// ============================================================================
// src/lib/media/processing/image-validation.ts — PHASE 2C (2026-12-22).
// ----------------------------------------------------------------------------
// Input validation gate for the image-processing pipeline (spec §3A).
//
// Everything the pipeline touches is UNTRUSTED BYTES: magic-byte signature
// verification (never the declared content-type), sharp's own header parse
// for dimensions/pixel-count (decompression-bomb guard), corruption checks,
// and hard format policy. SVG stays REJECTED (the pre-existing platform rule
// for uploads — no sanitization system exists; lifting that is a separately
// reviewed change, not a processing-side default).
//
// Pure sharp + crypto — no storage, no Prisma. Server-side only (the worker
// and the processor both run on the server).
// ============================================================================

import sharp from "sharp";
import type { ProcessingConfig } from "./image-profile";

export type ValidationCategory =
  | "empty"
  | "format_unsupported"
  | "svg_rejected"
  | "corrupt"
  | "excessive_pixels"
  | "excessive_dimension";

export type ValidatedImage = {
  /** Normalized input format name from the actual signature. */
  format: "jpeg" | "png" | "webp" | "gif" | "avif";
  width: number;
  height: number;
  /** Animated input (GIF or animated WebP) — the pipeline takes the
   *  animation-preserving path instead of silently flattening. */
  animated: boolean;
  /** True when the input carries an alpha channel (transparency must be
   *  preserved in webp/avif; jpeg fallback needs a flatten decision). */
  hasAlpha: boolean;
};

export type ValidationResult =
  | { ok: true; image: ValidatedImage }
  | { ok: false; category: ValidationCategory; reason: string };

/** Magic-byte signature check — the ONLY thing trusted about the bytes. */
export function sniffImageFormat(bytes: Uint8Array): "jpeg" | "png" | "webp" | "gif" | "avif" | "svg" | "other" {
  if (bytes.length < 12) return "other";
  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "jpeg";
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  ) {
    return "png";
  }
  // RIFF....WEBP
  if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46) {
    if (bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return "webp";
    return "other";
  }
  // GIF87a / GIF89a — the signature is 6 bytes: "GIF" + 3-char version.
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) {
    const version = String.fromCharCode(bytes[3], bytes[4], bytes[5]);
    if (version === "87a" || version === "89a") return "gif";
    return "other";
  }
  // ISO-BMFF ftyp with avif/avis major brand (offset 4..15)
  const ftypBrand = String.fromCharCode(bytes[4], bytes[5], bytes[6], bytes[7]);
  const majorBrand = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
  if (ftypBrand === "ftyp" && (majorBrand === "avif" || majorBrand === "avis")) return "avif";
  // SVG sniff (text-based): "<?xml" or "<svg" in the first bytes — kept to
  // REJECT it explicitly with the precise reason.
  const head = new TextDecoder("latin1").decode(bytes.slice(0, 256)).trim().toLowerCase();
  if (head.startsWith("<?xml") || head.startsWith("<svg") || head.startsWith("<!doctype svg")) return "svg";
  return "other";
}

/** Full input validation: signature → sharp header parse → policy limits. */
export async function validateImageInput(
  bytes: Uint8Array,
  cfg: ProcessingConfig
): Promise<ValidationResult> {
  if (bytes.length === 0) {
    return { ok: false, category: "empty", reason: "image is empty (0 bytes)" };
  }
  const sniffed = sniffImageFormat(bytes);
  if (sniffed === "svg") {
    return {
      ok: false,
      category: "svg_rejected",
      reason: "SVG is not processed (platform upload policy rejects SVG; no sanitization system exists)",
    };
  }
  if (sniffed === "other") {
    return {
      ok: false,
      category: "format_unsupported",
      reason: `unsupported image signature (first bytes ${bytes[0].toString(16)} ${bytes[1].toString(16)})`,
    };
  }

  // sharp's own header parse: dimensions, page count (animation), alpha.
  // A parse failure IS the corruption verdict — never a best-effort retry.
  let meta;
  try {
    meta = await sharp(bytes, { failOn: "error", limitInputPixels: false }).metadata();
  } catch (e) {
    return {
      ok: false,
      category: "corrupt",
      reason: `corrupt or unreadable image header (${e instanceof Error ? e.name : "parse error"})`,
    };
  }
  if (!meta.width || !meta.height) {
    return { ok: false, category: "corrupt", reason: "image header carries no usable dimensions" };
  }

  const pixels = meta.width * meta.height;
  if (pixels > cfg.maxPixels) {
    return {
      ok: false,
      category: "excessive_pixels",
      reason: `pixel count ${pixels.toLocaleString("en-US")} exceeds the configured ceiling ${cfg.maxPixels.toLocaleString("en-US")} (decompression-bomb guard)`,
    };
  }
  if (meta.width > cfg.maxDimension || meta.height > cfg.maxDimension) {
    return {
      ok: false,
      category: "excessive_dimension",
      reason: `input ${meta.width}×${meta.height} exceeds the configured max dimension ${cfg.maxDimension}px`,
    };
  }

  return {
    ok: true,
    image: {
      format: sniffed as ValidatedImage["format"],
      width: meta.width,
      height: meta.height,
      animated: Boolean(meta.pages && meta.pages > 1),
      hasAlpha: Boolean(meta.hasAlpha),
    },
  };
}
