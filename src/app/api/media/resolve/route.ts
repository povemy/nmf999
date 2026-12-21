import { NextRequest } from "next/server";
import { handle, ok, ApiError } from "@/lib/api";
import { resolveVariantIndex } from "@/lib/media/processing/resolver";

// ============================================================================
// POST /api/media/resolve — public batch variant resolution (Phase 2C spec §8).
// ----------------------------------------------------------------------------
// The frontend media surfaces (MediaImage) batch every image URL they are
// about to render into ONE call; the resolver answers with the ready-variant
// URLs + widths for exactly those URLs (60 s server-side cache, one query per
// page). PUBLIC by design: the response carries ONLY delivery facts (public
// variant URLs, widths, formats, original dimensions) — never registry ids,
// storage keys, checksums or admin metadata.
//
// Honest fallback contract: URLs without variants (external https, /api/img
// placeholders, repository static assets, legacy or unprocessed rows) simply
// come back empty — the caller renders the original URL unchanged.
// ============================================================================

const MAX_URLS = 120;

export const POST = handle(async (req: NextRequest) => {
  let body: { urls?: unknown };
  try {
    body = await req.json();
  } catch {
    throw new ApiError(400, "VALIDATION", "Request body must be JSON");
  }
  const raw = body.urls;
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new ApiError(400, "VALIDATION", "urls must be a non-empty array of image URLs");
  }
  if (raw.length > MAX_URLS) {
    throw new ApiError(400, "VALIDATION", `at most ${MAX_URLS} urls per call (got ${raw.length})`);
  }
  const urls: string[] = [];
  for (const u of raw) {
    if (typeof u !== "string" || u.length === 0 || u.length > 2048) {
      throw new ApiError(400, "VALIDATION", "every url must be a non-empty string (max 2048 chars)");
    }
    // Same-origin / absolute https only — the resolver matches MediaAsset
    // publicUrl values; anything else can never resolve and is skipped rather
    // than rejected (the component falls back to rendering the original).
    if (u.startsWith("/") || /^https:\/\//i.test(u)) urls.push(u);
  }

  const resolved = await resolveVariantIndex(urls);
  const out: Record<
    string,
    { variants: { url: string; width: number; format: string }[]; width: number | null; height: number | null } | null
  > = {};
  for (const url of urls) {
    const r = resolved.get(url) ?? null;
    out[url] = r ? { variants: r.sources, width: r.width, height: r.height } : null;
  }
  return ok({ resolutions: out });
});
