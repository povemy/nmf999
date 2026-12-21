// ============================================================================
// src/lib/media/processing/image-profile.ts — PHASE 2C (2026-12-22).
// ----------------------------------------------------------------------------
// Reusable image-processing PROFILES (spec §4) + the settings-resolved
// processing configuration (spec §3C: quality/format/limit knobs live in the
// SETTINGS_REGISTRY — never arbitrary executable options).
//
// Profiles are MAXIMUM-WIDTH presets, not an instruction to generate every
// size for every image: the processor skips any width at or above the
// original (never upscale, never duplicate near-identical variants).
//
// PURE DATA + typed settings resolution only — no storage imports, no
// Prisma imports (the profile layer is shared by the API routes, the admin
// UI payloads and the worker).
// ============================================================================

export type ProfileKey =
  | "product_thumbnail"
  | "product_detail"
  | "product_gallery"
  | "shop_avatar"
  | "shop_banner"
  | "campaign_creative";

export type VariantFormat = "webp" | "avif" | "jpeg";

/** One reusable processing profile. `square: true` profiles crop to a square
 *  fit (avatars) — everything else preserves the original aspect ratio. */
export type ImageProfile = {
  key: ProfileKey;
  label: string;
  /** Maximum-width rungs, ascending. Each rung renders ≤ this width. */
  widths: number[];
  /** Square-crop behaviour (avatar circles/squares). */
  square?: boolean;
  /** Where this profile's images typically render (srcset sizes hint). */
  sizesHint: string;
};

export const IMAGE_PROFILES: Record<ProfileKey, ImageProfile> = {
  product_thumbnail: {
    key: "product_thumbnail",
    label: "Product Thumbnail (cards, lists)",
    widths: [160, 320, 640],
    sizesHint: "(min-width: 1024px) 200px, (min-width: 640px) 25vw, 50vw",
  },
  product_detail: {
    key: "product_detail",
    label: "Product Detail (PDP main)",
    widths: [640, 960, 1280],
    sizesHint: "(min-width: 1024px) 640px, 92vw",
  },
  product_gallery: {
    key: "product_gallery",
    label: "Product Gallery (zoomable hero)",
    widths: [960, 1280, 1920],
    sizesHint: "(min-width: 1024px) 960px, 96vw",
  },
  shop_avatar: {
    key: "shop_avatar",
    label: "Shop Avatar (logo circles)",
    widths: [96, 192, 384],
    square: true,
    sizesHint: "96px",
  },
  shop_banner: {
    key: "shop_banner",
    label: "Shop Banner (storefront hero)",
    widths: [640, 1280, 1920],
    sizesHint: "100vw",
  },
  campaign_creative: {
    key: "campaign_creative",
    label: "Campaign Creative (banners)",
    widths: [640, 1280, 1920],
    sizesHint: "100vw",
  },
};

export const PROFILE_KEYS = Object.keys(IMAGE_PROFILES) as ProfileKey[];

/** Upload-context → profile mapping (spec §7). Every managed-media write
 *  site enqueues through its profile; unknown sources get no job (honest
 *  no-op, never a guessed profile). */
export const SOURCE_PROFILE: Record<string, ProfileKey> = {
  campaign_upload: "campaign_creative",
  import_image_copy: "product_detail",
};

/** The processing version of the current generator. Bumped when the pipeline
 *  semantics change (new formats/quality ladder) — a bump re-enqueues assets
 *  as NEW jobs/variants instead of mutating v1 rows (spec §4: include the
 *  processing version in the variant identity). */
export const PROCESSING_VERSION = 1;

/** Settings-resolved processing configuration (spec §3C). Read from the
 *  SETTINGS_REGISTRY-backed Setting rows via setting-read.ts; every value is
 *  clamped to the registry's declared min/max. */
export type ProcessingConfig = {
  enabled: boolean;
  webpQuality: number;
  avifQuality: number;
  jpegQuality: number;
  formats: VariantFormat[];
  maxDimension: number;
  maxPixels: number;
  concurrency: number;
};

export const DEFAULT_PROCESSING_CONFIG: ProcessingConfig = {
  enabled: true,
  webpQuality: 78,
  avifQuality: 50,
  jpegQuality: 80,
  formats: ["webp", "jpeg"],
  maxDimension: 4096,
  maxPixels: 40_000_000,
  concurrency: 1,
};

export function qualityFor(format: VariantFormat, cfg: ProcessingConfig): number {
  if (format === "webp") return cfg.webpQuality;
  if (format === "avif") return cfg.avifQuality;
  return cfg.jpegQuality;
}
