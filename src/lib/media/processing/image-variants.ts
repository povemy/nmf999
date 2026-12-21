// ============================================================================
// src/lib/media/processing/image-variants.ts — PHASE 2C (2026-12-22).
// ----------------------------------------------------------------------------
// Variant IDENTITY derivation (spec §4/§5): stable, versioned, collision-free
// storage keys + variant names from the ORIGINAL's identity. Pure functions —
// shared by the processor (writes) and the resolver (reads).
//
// Key scheme (versioned — spec §4 "include the processing version in the
// variant identity"):
//   original local key   "campaigns/abc.jpg"
//   variant local key    "campaigns/abc__w320_v1.webp"
//   original r2/bunny key "uploads/campaigns/abc.jpg"
//   variant r2/bunny key  "uploads/campaigns/abc__w320_v1.webp"
// The original file is NEVER overwritten (immutable naming, both sides); a
// future processing version v2 creates NEW keys next to v1.
// ============================================================================

import type { VariantFormat } from "./image-profile";

/** Variant display/identity name — "w320-webp". Unique per
 *  (mediaAssetId, variantName, processingVersion). */
export function variantName(width: number, format: VariantFormat): string {
  return `w${width}-${format}`;
}

/** The stored FILE name for one derivative — "abc__w320_v1.webp". */
export function variantFilename(originalName: string, width: number, version: number, format: VariantFormat): string {
  const dot = originalName.lastIndexOf(".");
  const base = dot > 0 ? originalName.slice(0, dot) : originalName;
  return `${base}__w${width}_v${version}.${format}`;
}

/** Derive the original's (subDir, filename) from a registry storage key.
 *   "campaigns/abc.jpg"            → ["campaigns", "abc.jpg"]
 *   "uploads/campaigns/abc.jpg"     → ["campaigns", "abc.jpg"] (r2/bunny prefix stripped)
 * Malformed keys throw — the processor must never operate on a guess. */
export function splitOriginalKey(storageKey: string): { subDir: string; filename: string } {
  const parts = storageKey.split("/").filter((s) => s.length > 0);
  if (parts.length < 2) throw new Error(`image-variants: malformed storage key "${storageKey}"`);
  if (parts[0] === "uploads") parts.shift(); // r2/bunny key prefix
  if (parts.length < 2) throw new Error(`image-variants: malformed storage key "${storageKey}"`);
  const filename = parts.pop() as string;
  const subDir = parts.join("/");
  if (!subDir) throw new Error(`image-variants: key has no sub-directory "${storageKey}"`);
  return { subDir, filename };
}

/** MIME by output format. */
export function mimeForFormat(format: VariantFormat): string {
  if (format === "webp") return "image/webp";
  if (format === "avif") return "image/avif";
  return "image/jpeg";
}

/** Compute the rungs the processor should actually generate for one original:
 *  only widths STRICTLY BELOW the original width (never upscale; a rung at or
 *  above the original is redundant — the original itself is that answer). */
export function effectiveWidths(profileWidths: number[], originalWidth: number): number[] {
  return profileWidths.filter((w) => w < originalWidth);
}
