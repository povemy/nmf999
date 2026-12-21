// ============================================================================
// src/lib/media/video/stream-client.ts — PHASE 2C (2026-12-22).
// ----------------------------------------------------------------------------
// Minimal Bunny Stream REST client (spec §9/§10/§13/§14). Server-only; the
// AccessKey header carries the STREAM library API key (never the account key,
// never the Storage password). Endpoint discipline matches the storage
// drivers: FIXED provider origins (stream-config.ts) — configuration can
// never inject an arbitrary host. Errors carry method + HTTP status only
// (bounded, whitespace-scrubbed body text); the API key can never appear in
// a message (it travels in a header, never in a URL).
//
// ENDPOINTS (docs.bunny.net/stream):
//   POST   /video/{libraryId}            → create video resource { title }
//   GET    /video/{libraryId}/{videoId}   → provider-truth status/metadata
//   POST   /video/{libraryId}/{videoId}   → update (title, collections, …)
// TUS RESUMABLE UPLOAD (docs.bunny.net/stream/upload/tus):
//   PATCH  https://video.bunny.net/tus/{libraryId}/{videoId}
//   HEAD   same URL → Upload-Offset (resume point)
//   Authorization header = SHA-256 hex digest of the Stream API key (the
//   documented tus auth shape — NOT the raw key, and never the account key).
//
// The browser NEVER sees the raw API key. What the backend hands to the
// browser is ONLY the per-video tus endpoint URL + the SHA-256 upload
// credential for THAT already-authorized upload — bounded by our own
// expiring, single-video, ownership-checked grant (video-service.ts).
// ============================================================================

import { createHash, timingSafeEqual } from "node:crypto";
import { STREAM_API_ORIGIN, streamConfig } from "./stream-config";

const API_TIMEOUT_MS = 20_000;

/** Authorization header value for the TUS endpoint — SHA-256 hex of the
 *  Stream library API key (docs.bunny.net/stream/upload/tus). */
export function tusAuthorizationValue(apiKey: string): string {
  return createHash("sha256").update(apiKey).digest("hex");
}

export type BunnyVideo = {
  guid: string;
  title: string | null;
  status: number; // 0 Created | 1 Uploaded | 2 Processing | 3 Ready | 4 Warning | ≥5 Error | -1 Deleted
  lengthSeconds: number | null;
  width: number | null;
  height: number | null;
  encodeProgress: number | null;
  previewUrls: string[];
  availableResolutions: string[];
  sizeBytes: number | null;
  /** Cumulative view count where the provider exposes it. */
  views: number | null;
  storageSizeBytes?: number | null;
};

/** Map the provider's numeric status onto OUR registry vocabulary. Unknown
 *  values map to "processing" (conservative — the reconciliation pass keeps
 *  re-fetching them until a known value lands). */
export function mapBunnyStatus(raw: number): "created" | "uploaded" | "processing" | "ready" | "failed" | "deleted" {
  if (raw === 0) return "created";
  if (raw === 1) return "uploaded";
  if (raw === 2) return "processing";
  if (raw === 3) return "ready";
  if (raw === 4) return "processing"; // Warning — still working, keep watching
  if (raw === -1) return "deleted";
  return raw >= 5 ? "failed" : "processing";
}

async function apiError(res: Response): Promise<string> {
  try {
    return (await res.text()).replace(/\s+/g, " ").trim().slice(0, 200);
  } catch {
    return "";
  }
}

async function streamFetch(path: string, init: RequestInit): Promise<Response> {
  const cfg = streamConfig();
  if (!cfg.configured) {
    throw new Error(`stream-client: Bunny Stream is not configured (missing ${cfg.missing.join(", ")})`);
  }
  return fetch(`${STREAM_API_ORIGIN}${path}`, {
    ...init,
    headers: {
      AccessKey: cfg.apiKey,
      accept: "application/json",
      ...(init.headers as Record<string, string> | undefined),
    },
    signal: AbortSignal.timeout(API_TIMEOUT_MS),
  });
}

/** Create a video resource (the upload target). Only { title } — collection
 *  assignment, captions and every optional/paid feature stay untouched
 *  (spec §14: no billable extras enabled by default). */
export async function createBunnyVideo(title: string): Promise<{ guid: string }> {
  let res: Response;
  try {
    res = await streamFetch(`/video/${streamConfig().configured ? (streamConfig() as { libraryId: string }).libraryId : ""}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title }),
    });
  } catch (e) {
    throw new Error(`stream-client: create video failed (${e instanceof Error ? e.name : "network error"})`);
  }
  if (res.status !== 200 && res.status !== 201) {
    throw new Error(`stream-client: create video failed (HTTP ${res.status}${(await apiError(res)) ? ` — ${await apiError(res)}` : ""})`);
  }
  const json = (await res.json()) as { guid?: string; id?: string };
  const guid = json.guid ?? json.id;
  if (!guid) throw new Error("stream-client: create video returned no guid");
  return { guid };
}

/** Provider-truth metadata for ONE video (used by webhook processing and the
 *  reconciliation pass — the ONLY authority for state transitions, spec §13). */
export async function getBunnyVideo(videoGuid: string): Promise<BunnyVideo | null> {
  const cfg = streamConfig();
  if (!cfg.configured) throw new Error("stream-client: Bunny Stream is not configured");
  let res: Response;
  try {
    res = await streamFetch(`/video/${cfg.libraryId}/${videoGuid}`, { method: "GET" });
  } catch (e) {
    throw new Error(`stream-client: get video ${videoGuid} failed (${e instanceof Error ? e.name : "network error"})`);
  }
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`stream-client: get video ${videoGuid} failed (HTTP ${res.status})`);
  const v = (await res.json()) as Record<string, unknown>;
  return {
    guid: String(v.guid ?? videoGuid),
    title: typeof v.title === "string" ? v.title : null,
    status: Number(v.status ?? 0),
    lengthSeconds: typeof v.length === "number" ? v.length : null,
    width: typeof v.width === "number" ? v.width : null,
    height: typeof v.height === "number" ? v.height : null,
    encodeProgress: typeof v.encodeProgress === "number" ? v.encodeProgress : null,
    previewUrls: Array.isArray(v.previewUrls) ? v.previewUrls.filter((u): u is string => typeof u === "string") : [],
    availableResolutions: Array.isArray(v.availableResolutions) ? v.availableResolutions.filter((r): r is string => typeof r === "string") : [],
    sizeBytes: typeof v.storageSize === "number" ? v.storageSize : null,
    views: typeof v.views === "number" ? v.views : null,
  };
}

/** The per-upload facts our backend may hand to an authorized browser. */
export function tusUploadFacts(videoGuid: string): {
  tusEndpoint: string;
  authorization: string;
} {
  const cfg = streamConfig();
  if (!cfg.configured) throw new Error("stream-client: Bunny Stream is not configured");
  return {
    tusEndpoint: `https://video.bunny.net/tus/${cfg.libraryId}/${videoGuid}`,
    authorization: tusAuthorizationValue(cfg.apiKey),
  };
}

/** Constant-time webhook secret comparison (spec §13): compares digests, not
 *  lengths, and never early-exits on a length mismatch that leaks timing. */
export function webhookSecretMatches(received: string | null | undefined, expected: string): boolean {
  if (typeof received !== "string" || received.length === 0) return false;
  const a = createHash("sha256").update(received).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}
