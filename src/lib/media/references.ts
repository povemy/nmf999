// ============================================================================
// src/lib/media/references.ts — Phase 1 media reference tracking.
// ----------------------------------------------------------------------------
// SERVER-ONLY. MediaAssetReference is the WHO-USES-WHAT table: which business
// row, which field, which exact URL pointed at a registered asset when the
// scan saw it. Rows are APPEND-ONLY — when a business URL changes, the old row
// is flipped to referenceStatus "stale" (history preserved), never deleted.
//
// Canonical URL matching (spec §7): discovery starts from trusted DB values
// and known provider URL patterns ONLY — no fetching, no heuristics about the
// word "uploads". A business URL maps to a registered asset only when:
//   • it is site-relative "/uploads/<seg>"  → local key <seg> (and the r2 /
//     bunny alias "uploads/<seg>" — PHASE 2B: the site-relative form is
//     provider-agnostic, so it resolves against every managed object-store
//     provider's key convention), or
//   • it is an ABSOLUTE https URL whose origin equals R2_PUBLIC_BASE_URL and
//     whose path is /uploads/<seg> → r2 key "uploads/<seg>", or
//   • it is an ABSOLUTE https URL whose origin equals BUNNY_CDN_BASE_URL and
//     whose path is /uploads/<seg> → bunny key "uploads/<seg>" (PHASE 2B —
//     migrated rows carry absolute Bunny URLs that the /uploads redirect
//     layer cannot serve retroactively).
// Everything else (external hosts, /gen /stores /banners repo assets, data:
// URIs) is classified as an observation and never matched.
// ============================================================================

import { db } from "@/lib/db";

export type ReferenceObservation = {
  entityType: string;
  entityId: string;
  fieldName: string;
  referencedUrl: string;
};

/** A configured provider public origin (non-secret), normalized lowercase. */
function managedPublicBase(raw: string | undefined): string | null {
  const base = (raw ?? "").trim().replace(/\/+$/, "");
  return /^https:\/\//i.test(base) ? base.toLowerCase() : null;
}

/** The r2 driver's public base URL (non-secret CDN origin), normalized. */
function r2PublicBase(): string | null {
  return managedPublicBase(process.env.R2_PUBLIC_BASE_URL);
}

/** The bunny driver's Pull Zone origin (non-secret CDN origin), normalized —
 *  PHASE 2B: migrated rows carry absolute Bunny URLs, so reference matching
 *  must recognize this managed origin exactly like R2's. */
function bunnyCdnBase(): string | null {
  return managedPublicBase(process.env.BUNNY_CDN_BASE_URL);
}

export type UrlCandidateKeys = {
  /** Local-driver storage key (the segment after /uploads/). */
  localKey: string | null;
  /** R2-driver storage key ("uploads/" + the same segment). */
  r2Key: string | null;
  /** Bunny-driver storage key ("uploads/" + the same segment) — PHASE 2B. */
  bunnyKey: string | null;
};

/** Canonical key candidates for a business URL value, or null when the URL
 *  cannot belong to managed storage under any known provider pattern. */
export function canonicalKeysForUrl(rawUrl: string): UrlCandidateKeys | null {
  const raw = (rawUrl ?? "").trim();
  if (raw === "") return null;
  // Strip query/fragment — storage keys never contain them.
  const bare = raw.split(/[?#]/, 1)[0];

  if (bare.startsWith("/uploads/")) {
    const seg = bare.slice("/uploads/".length);
    if (!isPlainKeySegment(seg)) return null;
    // Site-relative form maps to BOTH object-store providers' key convention
    // (the /uploads redirect serves whichever provider is active; the
    // registry matches whichever one actually holds the object).
    return { localKey: seg, r2Key: `uploads/${seg}`, bunnyKey: `uploads/${seg}` };
  }

  if (/^https?:\/\//i.test(bare)) {
    try {
      const url = new URL(bare);
      const origin = `${url.protocol}//${url.host}`.toLowerCase();
      const r2Base = r2PublicBase();
      const bunnyBase = bunnyCdnBase();
      // Only the R2 / Bunny public-base origins are KNOWN managed-media
      // domains. Other absolute origins (third-party hosts, arbitrary CDNs)
      // never match.
      if (url.pathname.startsWith("/uploads/")) {
        const seg = url.pathname.slice("/uploads/".length);
        if (isPlainKeySegment(seg)) {
          if (r2Base && origin === r2Base) return { localKey: null, r2Key: `uploads/${seg}`, bunnyKey: null };
          if (bunnyBase && origin === bunnyBase) return { localKey: null, r2Key: null, bunnyKey: `uploads/${seg}` };
        }
      }
      return null;
    } catch {
      return null;
    }
  }
  return null;
}

/** Storage keys are strictly [A-Za-z0-9/._-] — anything else (percent-
 *  encoding, traversal, backslashes) is not a managed key and never matches. */
function isPlainKeySegment(seg: string): boolean {
  return seg.length > 0 && /^[A-Za-z0-9/._-]+$/.test(seg) && !seg.split("/").some((s) => s === ".." || s === "." || s === "");
}

/** Classify an unmatched observation for honest reporting (never matched,
 *  never fetched — counts only). */
export function classifyUnmatchedUrl(rawUrl: string): "external" | "repo-static" | "data-uri" | "empty" | "relative-other" {
  const raw = (rawUrl ?? "").trim();
  if (raw === "") return "empty";
  if (raw.startsWith("data:")) return "data-uri";
  if (/^https?:\/\//i.test(raw)) return "external";
  if (raw.startsWith("/")) {
    // Repository-shipped static asset prefixes (spec §6/§8 exclusions).
    if (/^\/(gen|stores|banners|products|icons|img|images|favicon|assets|sw|manifest)\//.test(raw)) return "repo-static";
    return "relative-other";
  }
  return "external";
}

/** Record (upsert) a verified reference observation. Idempotent on
 *  (mediaAssetId, entityType, entityId, fieldName); re-observation flips a
 *  stale row back to verified and refreshes lastSeenAt + the raw URL. */
export async function recordReference(assetId: string, obs: ReferenceObservation): Promise<"created" | "refreshed" | "restored"> {
  const where = {
    mediaAssetId_entityType_entityId_fieldName: {
      mediaAssetId: assetId,
      entityType: obs.entityType,
      entityId: obs.entityId,
      fieldName: obs.fieldName,
    },
  };
  const existing = await db.mediaAssetReference.findUnique({ where });
  if (!existing) {
    await db.mediaAssetReference.create({
      data: {
        mediaAssetId: assetId,
        entityType: obs.entityType,
        entityId: obs.entityId,
        fieldName: obs.fieldName,
        referencedUrl: obs.referencedUrl,
        referenceStatus: "verified",
        lastSeenAt: new Date(),
      },
    });
    return "created";
  }
  await db.mediaAssetReference.update({
    where: { id: existing.id },
    data: {
      referencedUrl: obs.referencedUrl,
      referenceStatus: "verified",
      lastSeenAt: new Date(),
    },
  });
  return existing.referenceStatus === "stale" ? "restored" : "refreshed";
}

/** References for one asset (detail view) with verified-first ordering. */
export async function referencesForAsset(assetId: string, take = 50) {
  return db.mediaAssetReference.findMany({
    where: { mediaAssetId: assetId },
    orderBy: [{ referenceStatus: "asc" }, { lastSeenAt: "desc" }],
    take,
  });
}

/** Mark references NOT observed in a completed full scan as stale (history
 *  kept — rows are never deleted). Only called after a full pass over every
 *  supported field so a stale flip is genuinely a vanished URL, not a scan
 *  gap. Returns the number of rows flipped. */
export async function markStaleUnobserved(
  assetIds: string[],
  observedKeys: Set<string>,
  scanTime: Date
): Promise<number> {
  if (assetIds.length === 0) return 0;
  const rows = await db.mediaAssetReference.findMany({
    where: { mediaAssetId: { in: assetIds }, referenceStatus: "verified" },
    select: { id: true, mediaAssetId: true, entityType: true, entityId: true, fieldName: true },
  });
  const toStale = rows.filter((r) => !observedKeys.has(`${r.mediaAssetId}:${r.entityType}:${r.entityId}:${r.fieldName}`));
  if (toStale.length === 0) return 0;
  await db.mediaAssetReference.updateMany({
    where: { id: { in: toStale.map((r) => r.id) } },
    data: { referenceStatus: "stale", updatedAt: scanTime },
  });
  return toStale.length;
}
