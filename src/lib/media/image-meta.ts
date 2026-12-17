// ============================================================================
// src/lib/media/image-meta.ts — best-effort pixel dimensions from headers.
// ----------------------------------------------------------------------------
// SERVER-ONLY. PURE, dependency-free header parsing for the four image formats
// the storage seam actually accepts (PNG / JPEG / GIF / WebP). This is NOT
// image-processing infrastructure (no transcoding, no sharp, no thumbnails) —
// it reads a few well-known header fields so the registry can record REAL
// dimensions at registration time, and returns null whenever anything is
// short, malformed or unsupported. Dimensions are recorded only when reliably
// known; they are never fabricated.
// ============================================================================

export type ImageDimensions = { width: number; height: number };

/** PNG: 8-byte signature, then chunks; IHDR (first chunk) carries big-endian
 *  width at offset 16 and height at offset 20. */
function pngSize(b: Uint8Array): ImageDimensions | null {
  if (b.length < 24) return null;
  if (!(b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47)) return null;
  // Chunk type at 12..16 must be "IHDR".
  if (!(b[12] === 0x49 && b[13] === 0x48 && b[14] === 0x44 && b[15] === 0x52)) return null;
  const width = (b[16] << 24) | (b[17] << 16) | (b[18] << 8) | b[19];
  const height = (b[20] << 24) | (b[21] << 16) | (b[22] << 8) | b[23];
  if (width <= 0 || height <= 0) return null;
  return { width, height };
}

/** GIF: logical screen descriptor — little-endian dims at offsets 6..10. */
function gifSize(b: Uint8Array): ImageDimensions | null {
  if (b.length < 10) return null;
  if (!(b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46)) return null; // "GIF"
  const width = b[6] | (b[7] << 8);
  const height = b[8] | (b[9] << 8);
  if (width <= 0 || height <= 0) return null;
  return { width, height };
}

/** JPEG: walk segment markers to the first SOF frame; big-endian dims. */
function jpegSize(b: Uint8Array): ImageDimensions | null {
  if (b.length < 4) return null;
  if (!(b[0] === 0xff && b[1] === 0xd8)) return null; // SOI
  let i = 2;
  // SOF markers carrying frame dimensions (0xC0..0xCF minus restart/misc).
  const SOF = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) {
      i += 1;
      continue;
    }
    const marker = b[i + 1];
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      // Standalone markers — no length field.
      i += 2;
      continue;
    }
    if (SOF.has(marker)) {
      const height = (b[i + 5] << 8) | b[i + 6];
      const width = (b[i + 7] << 8) | b[i + 8];
      if (width <= 0 || height <= 0) return null;
      return { width, height };
    }
    const len = (b[i + 2] << 8) | b[i + 3];
    if (len < 2) return null; // corrupt length — bail rather than mis-read
    i += 2 + len;
  }
  return null;
}

/** WebP: RIFF container; the first chunk is VP8X / VP8L / VP8. */
function webpSize(b: Uint8Array): ImageDimensions | null {
  if (b.length < 30) return null;
  if (!(b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46)) return null; // "RIFF"
  if (!(b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50)) return null; // "WEBP"
  const fourcc = String.fromCharCode(b[12], b[13], b[14], b[15]);
  if (fourcc === "VP8X") {
    // Extended format: 24-bit canvas size at offsets 24 / 27 (minus one).
    const width = 1 + ((b[24] | (b[25] << 8) | (b[26] << 16)) & 0xffffff);
    const height = 1 + ((b[27] | (b[28] << 8) | (b[29] << 16)) & 0xffffff);
    if (width <= 0 || height <= 0 || width > 1 << 24 || height > 1 << 24) return null;
    return { width, height };
  }
  if (fourcc === "VP8L") {
    // Lossless: 14-bit signature, then 14-bit width-1, 14-bit height-1
    // (LE-packed across bytes 21..25).
    if (b.length < 26) return null;
    const l0 = b[21] | (b[22] << 8) | (b[23] << 16) | (b[24] << 24);
    const sig = l0 & 0x3fff;
    if (sig !== 0x2f) return null;
    const width = 1 + ((l0 >>> 14) & 0x3fff);
    const height = 1 + (((l0 >>> 28) | (b[25] << 4)) & 0x3fff);
    if (width <= 0 || height <= 0) return null;
    return { width, height };
  }
  if (fourcc === "VP8 ") {
    // Lossy: 3-byte frame tag, 3-byte sync code, then LE 16-bit dims with the
    // top 2 bits reserved (mask 0x3FFF).
    if (b.length < 30) return null;
    const sync = b[23] === 0x9d && b[24] === 0x01 && b[25] === 0x2a;
    if (!sync) return null;
    const width = (b[26] | (b[27] << 8)) & 0x3fff;
    const height = (b[28] | (b[29] << 8)) & 0x3fff;
    if (width <= 0 || height <= 0) return null;
    return { width, height };
  }
  return null;
}

/** Best-effort dimensions for a sniffed image buffer. `mime` (from the magic
 *  byte sniffer, not the client's claim) selects the parser; null for every
 *  unknown/short/malformed case — never a guess. */
export function imageDimensions(bytes: Uint8Array, mime: string | null): ImageDimensions | null {
  try {
    switch (mime) {
      case "image/png":
        return pngSize(bytes);
      case "image/gif":
        return gifSize(bytes);
      case "image/jpeg":
        return jpegSize(bytes);
      case "image/webp":
        return webpSize(bytes);
      default:
        return null;
    }
  } catch {
    return null;
  }
}

/** Magic-byte MIME sniffing shared by the registry (backfill) and the media
 *  service — the same four formats the storage seam accepts. Returns null for
 *  anything unrecognized (the caller decides whether to skip or reject). */
export function sniffImageMime(bytes: Uint8Array): string | null {
  if (bytes.length >= 12 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
    return "image/webp";
  }
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && (bytes[3] === 0x38) && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) {
    return "image/gif";
  }
  return null;
}
