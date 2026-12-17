// ============================================================================
// src/lib/media/config.ts — Phase 0 media-infrastructure configuration read.
// ----------------------------------------------------------------------------
// SERVER-ONLY (consumed by /api/admin/media-infra routes). Resolves the media
// storage posture the same way the storage seam does (src/lib/storage/index.ts
// reads env once per process — this module does NOT flip anything, it only
// REPORTS). Phase 0 boundary: read-only. No provider switching, no env
// mutation, no STORAGE_MODE change — ever from here.
//
// Secret policy: presence-only for credentials (never values). The only env
// values surfaced are non-secret ones the operator explicitly asked to see:
// the resolved uploads directory and R2_PUBLIC_BASE_URL (a public CDN origin).
// ============================================================================

import { storageMode, uploadsRoot } from "@/lib/storage";

/** Presence/shape snapshot of the five R2_* env vars (values never exposed
 *  except the public base URL, which is a non-secret CDN origin). */
export type R2EnvSnapshot = {
  configured: boolean;
  vars: {
    account: boolean;
    accessKeyId: boolean;
    secretAccessKey: boolean;
    bucket: boolean;
    publicBaseUrl: boolean;
  };
  /** Non-secret: the bucket's public CDN origin, shown when configured. */
  publicBaseUrl: string | null;
  /** True when UPLOADS_DIR overrides the default public/uploads location. */
  uploadsDirOverride: boolean;
};

/** Which driver the seam is actually running (mirrors storage/index.ts). */
export function activeStorageDriver(): "local" | "r2" {
  return storageMode === "r2" ? "r2" : "local";
}

export function mediaUploadsRoot(): string {
  return uploadsRoot;
}

export function r2EnvSnapshot(): R2EnvSnapshot {
  const env = process.env;
  const publicBaseUrl = (env.R2_PUBLIC_BASE_URL ?? "").trim().replace(/\/+$/, "");
  const vars = {
    account: Boolean((env.R2_ACCOUNT_ID ?? "").trim()),
    accessKeyId: Boolean((env.R2_ACCESS_KEY_ID ?? "").trim()),
    secretAccessKey: Boolean((env.R2_SECRET_ACCESS_KEY ?? "").trim()),
    bucket: Boolean((env.R2_BUCKET ?? "").trim()),
    publicBaseUrl: Boolean(publicBaseUrl),
  };
  return {
    configured: Object.values(vars).every(Boolean),
    vars,
    publicBaseUrl: publicBaseUrl || null,
    uploadsDirOverride: Boolean((env.UPLOADS_DIR ?? "").trim()),
  };
}

/** Human explanation of what the active mode means (for the Overview tab). */
export function activeModeDetail(): string {
  switch (storageMode) {
    case "r2":
      return "Cloudflare R2 driver — uploads are PUT to the R2 bucket and served from its public custom domain";
    case "supabase":
      return "Reserved mode name with no driver (would fail loudly) — this state should never be live";
    default:
      return "Local filesystem driver — files are written to public/uploads on this host and served statically at /uploads/**";
  }
}
