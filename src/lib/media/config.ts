// ============================================================================
// src/lib/media/config.ts — Phase 0 media-infrastructure configuration read.
// ----------------------------------------------------------------------------
// SERVER-ONLY (consumed by /api/admin/media-infra routes). Resolves the media
// storage posture the same way the storage seam does (src/lib/storage/index.ts
// reads env once per process — this module does NOT flip anything, it only
// REPORTS). Phase 0 boundary: read-only. No provider switching, no env
// mutation, no STORAGE_MODE change — ever from here.
//
// Secret policy: presence-only for credentials (never values). The env
// values surfaced are non-secret ones the operator explicitly asked to see:
// the resolved uploads directory, R2_PUBLIC_BASE_URL (a public CDN origin)
// and the Bunny zone name / region / Pull-Zone hostname (public origins; the
// Storage Zone PASSWORD is presence-only, exactly like R2's secret key).
// PHASE 2A (2026-12-20) adds the Bunny snapshot.
// ============================================================================

import { storageMode, uploadsRoot } from "@/lib/storage";
import { bunnyRegionCode, BUNNY_REGIONS, BUNNY_REGION_HOSTS } from "@/lib/storage/bunny";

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

/** Presence/shape snapshot of the four BUNNY_* env vars (Phase 2A). The
 *  password is PRESENCE-ONLY; zone / region / CDN origin are non-secret. */
export type BunnyEnvSnapshot = {
  configured: boolean;
  vars: {
    storageZone: boolean;
    /** Presence only — the value NEVER leaves the server process. */
    storagePassword: boolean;
    storageRegion: boolean;
    cdnBaseUrl: boolean;
  };
  /** True when the region code is inside the fixed supported table. */
  regionValid: boolean;
  /** Non-secret: the exact Storage Zone name, shown when configured. */
  storageZone: string | null;
  /** Non-secret: normalized lowercase region code (null when unset/invalid). */
  region: string | null;
  /** Non-secret: the Pull Zone hostname, shown when configured. */
  cdnBaseUrl: string | null;
  /** Derived Storage API host from the fixed region table (null when the
   *  region is unset/invalid) — shown so the operator can sanity-check the
   *  endpoint without configuring arbitrary URLs. */
  storageHost: string | null;
};

/** Which driver the seam is actually running (mirrors storage/index.ts). */
export function activeStorageDriver(): "local" | "r2" | "bunny" {
  if (storageMode === "r2" || storageMode === "bunny") return storageMode;
  return "local";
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

export function bunnyEnvSnapshot(): BunnyEnvSnapshot {
  const env = process.env;
  const storageZone = (env.BUNNY_STORAGE_ZONE ?? "").trim();
  const cdnBaseUrl = (env.BUNNY_CDN_BASE_URL ?? "").trim().replace(/\/+$/, "");
  const rawRegion = (env.BUNNY_STORAGE_REGION ?? "").trim().toLowerCase();
  const region = bunnyRegionCode(rawRegion);
  const vars = {
    storageZone: Boolean(storageZone),
    storagePassword: Boolean((env.BUNNY_STORAGE_PASSWORD ?? "").trim()),
    storageRegion: Boolean(rawRegion),
    cdnBaseUrl: Boolean(cdnBaseUrl),
  };
  const regionValid = Boolean(rawRegion) && region !== null;
  return {
    configured: Object.values(vars).every(Boolean) && regionValid,
    vars,
    regionValid,
    storageZone: storageZone || null,
    region: region,
    cdnBaseUrl: cdnBaseUrl || null,
    storageHost: region ? `https://${BUNNY_REGION_HOSTS[region]}` : null,
  };
}

/** Fixed supported Bunny region codes (fixed region→host table — surfaced
 *  for admin UI validation hints). */
export const BUNNY_SUPPORTED_REGIONS = BUNNY_REGIONS;

/** Human explanation of what the active mode means (for the Overview tab). */
export function activeModeDetail(): string {
  switch (storageMode) {
    case "r2":
      return "Cloudflare R2 driver — uploads are PUT to the R2 bucket and served from its public custom domain";
    case "bunny":
      return "Bunny.net driver — uploads are PUT to the Bunny Storage Zone (native HTTP API) and served through its connected Pull Zone"
    case "supabase":
      return "Reserved mode name with no driver (would fail loudly) — this state should never be live"
    default:
      return "Local filesystem driver — files are written to public/uploads on this host and served statically at /uploads/**"
  }
}
