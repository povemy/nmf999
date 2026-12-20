// ============================================================================
// src/lib/storage/r2.ts — Cloudflare R2 driver (G2.1, DORMANT until flipped)
// ----------------------------------------------------------------------------
// Activated by STORAGE_MODE=r2 plus five R2_* env vars (server-only, NEVER
// NEXT_PUBLIC — see .env.example). Objects are written through the
// S3-compatible endpoint with SigV4 signing via aws4fetch (dependency-free
// signer, listed in Cloudflare's own R2 docs). All creds stay server-side:
// the browser never talks to R2 directly (uploads relay through our API —
// max 3–5 MB per file, no multipart needed, no presigned browser uploads).
//
// Object layout: bucket key = uploads/<subDir>/<filename>. The "uploads/"
// key prefix keeps the legacy URL convention intact BOTH ways:
//   • NEW writes store ABSOLUTE https URLs on R2_PUBLIC_BASE_URL (the
//     bucket's custom domain, same Cloudflare account/zone) — every DB URL
//     sanitizer already accepts http(s), CSP img-src https: already permits.
//   • OLD site-relative "/uploads/…" DB rows keep resolving via ONE reverse-
//     proxy redirect (nginx: `location /uploads/ { return 301
//     https://cdn.example.com$request_uri; }`) → maps 1:1 onto the same
//     object keys. Zero DB migration, zero code edits, retroactively.
//
// Content-Type is stored verbatim on the object (R2 serves it back on every
// request): callers pass the sniffed/verified mime; without it images would
// download as application/octet-stream instead of rendering. Objects also
// carry Cache-Control "public, max-age=31536000, immutable" — filenames are
// uuid/hash-addressed and never rewritten, so edge caches may treat every
// upload as permanently fresh.
//
// Cost model (verified 2026-11-12 against developers.cloudflare.com/r2/pricing/):
// storage $0.015/GB-month (10 GB-month free/mo), Class A writes $4.50/M
// (1M free/mo), Class B reads $0.36/M (10M free/mo), egress ALWAYS $0.
// Operator-scale estimate (100 GB stored, 2M writes, 25M reads) ≈ $11.25/mo
// — vs ≈$260–320/mo for the same profile on S3+CloudFront (egress dominates).
//
// Deliberately simple: ONE PUT attempt, no retry loop (a failed put surfaces
// loudly as the route's 5xx envelope — the admin UI shows it; the import
// runner already degrades to skip-image), no delete flows (none exist in the
// app), no local mirror copy (that would defeat the 40GB-disk relief).
// ============================================================================

import { AwsClient } from "aws4fetch";

/** Bucket key prefix — doubles as the URL path segment for the legacy alias. */
const KEY_PREFIX = "uploads";

const MIME_BY_EXT: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
};

function guessMime(filename: string): string {
  const ext = filename.split(".").pop()?.toLowerCase();
  return (ext && MIME_BY_EXT[ext]) || "application/octet-stream";
}

/** Resolved once per process (server env is read at boot; changing it
 *  requires a restart — same contract as every other G0/G2 env). */
let cached: { client: AwsClient; endpointBase: string; publicBase: string } | null = null;

function r2Context(): { client: AwsClient; endpointBase: string; publicBase: string } {
  if (cached) return cached;
  const accountId = (process.env.R2_ACCOUNT_ID ?? "").trim();
  const accessKeyId = (process.env.R2_ACCESS_KEY_ID ?? "").trim();
  const secretAccessKey = (process.env.R2_SECRET_ACCESS_KEY ?? "").trim();
  const bucket = (process.env.R2_BUCKET ?? "").trim();
  const publicBase = (process.env.R2_PUBLIC_BASE_URL ?? "").trim().replace(/\/+$/, "");
  const missing: string[] = [];
  if (!accountId) missing.push("R2_ACCOUNT_ID");
  if (!accessKeyId) missing.push("R2_ACCESS_KEY_ID");
  if (!secretAccessKey) missing.push("R2_SECRET_ACCESS_KEY");
  if (!bucket) missing.push("R2_BUCKET");
  if (!publicBase) missing.push("R2_PUBLIC_BASE_URL");
  if (missing.length > 0) {
    throw new Error(
      `storage/r2: STORAGE_MODE=r2 requires ${missing.join(", ")} to be set (server env — never NEXT_PUBLIC; see .env.example)`
    );
  }
  if (!/^https:\/\//i.test(publicBase)) {
    throw new Error("storage/r2: R2_PUBLIC_BASE_URL must be an absolute https origin (the bucket's custom domain)");
  }
  cached = {
    // aws4fetch defaults: service "s3", region "us-east-1" — both accepted
    // by the R2 SigV4 scope; creds are used only for request signing.
    client: new AwsClient({ accessKeyId, secretAccessKey }),
    endpointBase: `https://${accountId}.r2.cloudflarestorage.com`,
    publicBase,
  };
  return cached;
}

/**
 * Internal — reached via putUpload() when STORAGE_MODE=r2; the path guards
 * (segment-validated subDir + filename) have ALREADY been applied by the
 * seam, so the key can never escape the uploads/ prefix.
 */
export async function putUploadR2(
  cleanSub: string,
  cleanName: string,
  bytes: Uint8Array,
  contentType?: string
): Promise<{ key: string; url: string; bytes: number }> {
  const ctx = r2Context();
  // Guard-validated charsets (alnum/-/_/. for name segments) — safe to
  // interpolate into the URL path without encoding.
  const key = `${KEY_PREFIX}/${cleanSub}/${cleanName}`;
  const objectUrl = `${ctx.endpointBase}/${process.env.R2_BUCKET?.trim()}/${key}`;

  let res: Response;
  try {
    res = await ctx.client.fetch(objectUrl, {
      method: "PUT",
      // Fresh ArrayBuffer-backed copy: TS 5.7's Uint8Array<ArrayBufferLike>
      // no longer satisfies BodyInit (which requires Uint8Array<ArrayBuffer>);
      // ≤5 MB per upload, so the copy cost is negligible.
      body: new Uint8Array(bytes),
      headers: {
        "Content-Type": contentType ?? guessMime(cleanName),
        // Hash/uuid-addressed objects are immutable — tell every cache layer.
        "Cache-Control": "public, max-age=31536000, immutable",
      },
      signal: AbortSignal.timeout(30_000),
    });
  } catch (e) {
    throw new Error(
      `storage/r2: PutObject to ${key} failed (${e instanceof Error ? e.message : "network error"})`
    );
  }
  if (!res.ok) {
    let detail = "";
    try {
      detail = (await res.text()).replace(/\s+/g, " ").trim().slice(0, 200);
    } catch {
      /* body unreadable — the HTTP status alone is actionable */
    }
    throw new Error(`storage/r2: PutObject failed (HTTP ${res.status}${detail ? ` — ${detail}` : ""})`);
  }
  return { key, url: `${ctx.publicBase}/${key}`, bytes: bytes.byteLength };
}

/* ============================================================================
 * PHASE 2B — object-management operations (spec §3). Full provider-native keys
 * ("uploads/<sub>/<name>") — the identity the Central Media Registry stores.
 * All requests stay signed (aws4fetch) with the same credentials; timeouts are
 * per-operation; errors carry the key + HTTP status only (redaction identical
 * to the upload path — the signing key never appears in any message).
 * "Not found" is a FIRST-CLASS result for stat/get (null) so callers can
 * distinguish "object absent" from "operation failed".
 * ==========================================================================*/

const OBJECT_OP_TIMEOUT_MS = 15_000;
const LIST_OP_TIMEOUT_MS = 30_000;
const LIST_PAGE_SIZE = 1000;

function objectUrl(key: string): string {
  return `${r2Context().endpointBase}/${process.env.R2_BUCKET?.trim()}/${key}`;
}

/** Stat an object — 200 → size + last-modified, 404 → null, else throws. */
export async function r2StatObject(key: string): Promise<{ key: string; bytes: number; lastModified: string | null } | null> {
  let res: Response;
  try {
    res = await r2Context().client.fetch(objectUrl(key), { method: "HEAD", signal: AbortSignal.timeout(OBJECT_OP_TIMEOUT_MS) });
  } catch (e) {
    throw new Error(`storage/r2: HeadObject ${key} failed (${e instanceof Error ? e.name : "network error"})`);
  }
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`storage/r2: HeadObject ${key} failed (HTTP ${res.status})`);
  const len = Number(res.headers.get("content-length"));
  return { key, bytes: Number.isFinite(len) ? len : 0, lastModified: res.headers.get("last-modified") };
}

/** Read object bytes — 404 → null. Caller-bounded object sizes only. */
export async function r2GetObject(key: string): Promise<{ bytes: Uint8Array; contentType: string | null } | null> {
  let res: Response;
  try {
    res = await r2Context().client.fetch(objectUrl(key), { method: "GET", signal: AbortSignal.timeout(60_000) });
  } catch (e) {
    throw new Error(`storage/r2: GetObject ${key} failed (${e instanceof Error ? e.name : "network error"})`);
  }
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`storage/r2: GetObject ${key} failed (HTTP ${res.status})`);
  const buf = await res.arrayBuffer();
  return { bytes: new Uint8Array(buf), contentType: res.headers.get("content-type") };
}

/** PUT by full key (migration writes bypass the active-mode seam). */
export async function r2PutObject(key: string, bytes: Uint8Array, contentType?: string): Promise<void> {
  let res: Response;
  try {
    res = await r2Context().client.fetch(objectUrl(key), {
      method: "PUT",
      body: new Uint8Array(bytes),
      headers: {
        "Content-Type": contentType ?? guessMime(key),
        "Cache-Control": "public, max-age=31536000, immutable",
      },
      signal: AbortSignal.timeout(60_000),
    });
  } catch (e) {
    throw new Error(`storage/r2: PutObject to ${key} failed (${e instanceof Error ? e.name : "network error"})`);
  }
  if (!res.ok) {
    let detail = "";
    try {
      detail = (await res.text()).replace(/\s+/g, " ").trim().slice(0, 200);
    } catch {
      /* body unreadable */
    }
    throw new Error(`storage/r2: PutObject failed (HTTP ${res.status}${detail ? ` — ${detail}` : ""})`);
  }
}

/** DELETE an object. 2xx → deleted. 404 → throws (the caller's existence
 *  pre-check should have prevented this — a 404 on delete is a state race to
 *  investigate, not a silent success). */
export async function r2DeleteObject(key: string): Promise<void> {
  let res: Response;
  try {
    res = await r2Context().client.fetch(objectUrl(key), { method: "DELETE", signal: AbortSignal.timeout(OBJECT_OP_TIMEOUT_MS) });
  } catch (e) {
    throw new Error(`storage/r2: DeleteObject ${key} failed (${e instanceof Error ? e.name : "network error"})`);
  }
  if (res.status === 404) throw new Error(`storage/r2: DeleteObject ${key} — object not found (404)`);
  if (!res.ok) throw new Error(`storage/r2: DeleteObject ${key} failed (HTTP ${res.status})`);
}

/** Extract <Contents> blocks (Key + Size + LastModified) from a
 *  ListObjectsV2 XML body. Registry keys are strictly [A-Za-z0-9/._-] so no
 *  XML-escaped characters can occur — a literal block scan is exact. */
function parseListV2(xml: string): { key: string; bytes: number; lastModified: string | null }[] {
  const out: { key: string; bytes: number; lastModified: string | null }[] = [];
  const blocks = xml.match(/<Contents>[\s\S]*?<\/Contents>/g) ?? [];
  for (const block of blocks) {
    const key = block.match(/<Key>([\s\S]*?)<\/Key>/)?.[1];
    if (!key) continue;
    const sizeRaw = block.match(/<Size>(\d+)<\/Size>/)?.[1];
    const lm = block.match(/<LastModified>([\s\S]*?)<\/LastModified>/)?.[1] ?? null;
    out.push({ key, bytes: sizeRaw ? Number(sizeRaw) : 0, lastModified: lm });
  }
  return out;
}

/** List objects under a prefix (ListObjectsV2, paginated, bounded). Returns
 *  entries + truncated flag — never pretends completeness past the caps. */
export async function r2ListObjects(
  prefix: string,
  cap: { maxEntries: number; maxMs: number }
): Promise<{ entries: { key: string; bytes: number; lastModified: string | null }[]; truncated: boolean }> {
  const ctx = r2Context();
  const entries: { key: string; bytes: number; lastModified: string | null }[] = [];
  const started = Date.now();
  let token: string | null = null;
  let truncated = false;
  do {
    const url = new URL(`${ctx.endpointBase}/${process.env.R2_BUCKET?.trim()}/`);
    url.searchParams.set("list-type", "2");
    if (prefix) url.searchParams.set("prefix", prefix);
    if (token) url.searchParams.set("continuation-token", token);
    url.searchParams.set("max-keys", String(LIST_PAGE_SIZE));
    let res: Response;
    try {
      res = await ctx.client.fetch(url.toString(), { method: "GET", signal: AbortSignal.timeout(LIST_OP_TIMEOUT_MS) });
    } catch (e) {
      throw new Error(`storage/r2: ListObjectsV2 failed (${e instanceof Error ? e.name : "network error"})`);
    }
    if (!res.ok) throw new Error(`storage/r2: ListObjectsV2 failed (HTTP ${res.status})`);
    const xml = await res.text();
    for (const e of parseListV2(xml)) {
      if (entries.length >= cap.maxEntries || Date.now() - started > cap.maxMs) {
        truncated = true;
        break;
      }
      entries.push(e);
    }
    const isTrunc = /<IsTruncated>\s*true\s*<\/IsTruncated>/.test(xml);
    token = xml.match(/<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/)?.[1] ?? null;
    if (!isTrunc || !token) break;
  } while (entries.length < cap.maxEntries && Date.now() - started <= cap.maxMs);
  return { entries, truncated };
}
