// ============================================================================
// src/lib/media/video/stream-config.ts — PHASE 2C (2026-12-22).
// ----------------------------------------------------------------------------
// Bunny Stream configuration resolution (spec §9). Bunny Stream is a
// SEPARATE product from Bunny Storage — THREE distinct credential roles:
//   • BUNNY_STORAGE_PASSWORD — Storage Zone password (uploads into a zone)
//   • BUNNY_ACCOUNT_API_KEY  — account-level key (CDN purge, 2B)
//   • BUNNY_STREAM_API_KEY   — THIS module's Stream library key (video CRUD)
// They must never be reused across roles (env-schema enforces the equality
// bans; this module resolves and carries them separately).
//
// UNCONFIGURED IS A VALID STATE (spec §20): when the library id / API key are
// absent, every Stream capability reports "unconfigured" honestly — mocked
// tests cover the code paths, but no claim of transcoding or playback is made
// without real credentials + a genuine provider test.
// ============================================================================

let cached: StreamConfig | null = null;

export type StreamConfig = {
  configured: true;
  libraryId: string;
  apiKey: string;
  webhookSecret: string | null;
} | { configured: false; missing: string[] };

/** Resolve once per process (restart to change — same contract as every
 *  other G0/G2 env read). NEVER NEXT_PUBLIC: the Stream key is server-only. */
export function streamConfig(): StreamConfig {
  if (cached) return cached;
  const libraryId = (process.env.BUNNY_STREAM_LIBRARY_ID ?? "").trim();
  const apiKey = (process.env.BUNNY_STREAM_API_KEY ?? "").trim();
  const webhookSecret = (process.env.BUNNY_STREAM_WEBHOOK_SECRET ?? "").trim() || null;
  const missing: string[] = [];
  if (!libraryId) missing.push("BUNNY_STREAM_LIBRARY_ID");
  if (!apiKey) missing.push("BUNNY_STREAM_API_KEY");
  if (missing.length > 0) {
    cached = { configured: false, missing };
  } else {
    cached = { configured: true, libraryId, apiKey, webhookSecret };
  }
  return cached;
}

/** TEST-ONLY: drop the resolved cache. */
export function __resetStreamConfigForTests(): void {
  cached = null;
}

/** Presence-only facts for the admin UI (NEVER the key value itself). */
export function streamStatusFacts(): {
  configured: boolean;
  libraryId: string | null;
  apiKeyPresent: boolean;
  webhookSecretPresent: boolean;
  missing: string[];
} {
  const cfg = streamConfig();
  if (!cfg.configured) {
    return { configured: false, libraryId: null, apiKeyPresent: false, webhookSecretPresent: false, missing: cfg.missing };
  }
  return { configured: true, libraryId: cfg.libraryId, apiKeyPresent: true, webhookSecretPresent: cfg.webhookSecret != null, missing: [] };
}

/** The API origin + the tus upload origin (both fixed provider endpoints —
 *  never configurable to arbitrary hosts). */
export const STREAM_API_ORIGIN = "https://api.bunny.net";
export const STREAM_TUS_ORIGIN = "https://video.bunny.net";
/** Bunny's embedded player origin (buyer-facing iframe). */
export const STREAM_EMBED_ORIGIN = "https://iframe.bunny.net";
