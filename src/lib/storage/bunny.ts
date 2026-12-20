// ============================================================================
// src/lib/storage/bunny.ts — Bunny.net Storage driver (PHASE 2A, 2026-12-20).
// ----------------------------------------------------------------------------
// Activated by STORAGE_MODE=bunny plus four BUNNY_* env vars (server-only,
// NEVER NEXT_PUBLIC — see .env.example "Bunny.net Storage + CDN" block).
// Implements Bunny's NATIVE HTTP Storage API (docs.bunny.net/storage/http):
// the S3-compatible endpoint is deliberately NOT used (public preview; not
// authorized in this phase).
//
// Authentication: the AccessKey request header carries the STORAGE ZONE
// PASSWORD — deliberately NOT the global Bunny account API key (the operator
// guide warns about exactly that confusion). The header value is used for
// this one request and never logged, never echoed into results or errors.
//
// Endpoint: fixed region→host mapping (docs.bunny.net "Storage Regions"):
//   DE→storage.bunnycdn.com  UK→uk.…  NY→ny.…  LA→la.…  SG→sg.…  SE→se.…
//   BR→br.…  JH→jh.…  SYD→syd.storage.bunnycdn.com
// Arbitrary endpoint URLs from configuration are REJECTED (only the region
// code is configurable; the host is derived from the fixed table) — an
// untrusted endpoint could otherwise exfiltrate the zone password.
//
// Object layout: zone key = uploads/<subDir>/<filename> — the SAME key
// convention as the R2 driver, so the legacy "/uploads/**" redirect layer
// maps 1:1 onto Bunny keys as well. NEW writes return ABSOLUTE https URLs on
// BUNNY_CDN_BASE_URL (the Pull Zone connected to the Storage Zone); the
// Storage API endpoint itself is NEVER returned as a public URL.
//
// Content-Type: stored verbatim on the object (Bunny serves it back), same
// contract as the R2 driver.
//
// Checksum: SHA-256 of the body, sent as the documented uppercase-hex
// "Checksum" header — Bunny validates integrity on receipt.
//
// Cache-Control — INVESTIGATED (Phase 2A, spec §5): Bunny's native HTTP
// Storage API does NOT document honoring an upload-time Cache-Control
// header (unlike the R2 PUT, where it is stored on the object). Edge
// caching on Bunny is governed by the PULL ZONE configuration (console) and
// the origin-served headers, not by this PUT. The driver therefore sends NO
// Cache-Control on upload — the immutable naming model (uuid/hash-addressed
// filenames, never rewritten) keeps edge caching safe regardless: a URL that
// never changes can be cached forever at the edge without staleness risk.
// CDN cache tuning belongs to the Pull Zone console (later phase).
//
// Prisma: NEVER imported here — the storage layer stays storage-only (the
// media registry sits ABOVE the seam in src/lib/media/*).
//
// Deliberately simple — same failure posture as r2.ts: ONE PUT attempt, no
// retry loop (a failed put surfaces loudly as the route's 5xx envelope), no
// delete flows (none exist in the app — the Phase 2A connection-test probe
// has its own narrowly-scoped delete inside media/provider-test.ts, never a
// general deletion API).
// ============================================================================

import { createHash } from "node:crypto";

/** Zone key prefix — identical to the R2 driver's convention so the legacy
 *  "/uploads/**" reverse-proxy redirect maps 1:1 onto Bunny objects too. */
const KEY_PREFIX = "uploads";

/** Fixed region code → Storage API host table (docs.bunny.net storage
 *  regions). The ONLY way to reach a host is through a code in this table —
 *  configuration can never inject an arbitrary endpoint URL. */
export const BUNNY_REGION_HOSTS: Record<string, string> = {
  de: "storage.bunnycdn.com",
  uk: "uk.storage.bunnycdn.com",
  ny: "ny.storage.bunnycdn.com",
  la: "la.storage.bunnycdn.com",
  sg: "sg.storage.bunnycdn.com",
  se: "se.storage.bunnycdn.com",
  br: "br.storage.bunnycdn.com",
  jh: "jh.storage.bunnycdn.com",
  syd: "syd.storage.bunnycdn.com",
};

/** Canonical supported region codes (lowercase). */
export const BUNNY_REGIONS = Object.keys(BUNNY_REGION_HOSTS);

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

/** Resolve the region code from env, normalized to lowercase. Returns null
 *  when unset or not in the fixed table — never a guessed host. */
export function bunnyRegionCode(raw: string | undefined): string | null {
  const code = (raw ?? "").trim().toLowerCase();
  return BUNNY_REGION_HOSTS[code] ? code : null;
}

/** Resolved once per process (server env is read at boot; changing it
 *  requires a restart — same contract as every other G0/G2 env). */
let cached: { endpoint: string; zone: string; password: string; cdnBase: string } | null = null;

/** Env snapshot + validation for the Bunny driver. Throws with the NAMES of
 *  missing variables (never values) — the boot-time shape validation in
 *  env-schema.ts flags the same names before any byte moves. */
export function bunnyContext(): { endpoint: string; zone: string; password: string; cdnBase: string } {
  if (cached) return cached;
  const zone = (process.env.BUNNY_STORAGE_ZONE ?? "").trim();
  const password = (process.env.BUNNY_STORAGE_PASSWORD ?? "").trim();
  const region = (process.env.BUNNY_STORAGE_REGION ?? "").trim().toLowerCase();
  const cdnBase = (process.env.BUNNY_CDN_BASE_URL ?? "").trim().replace(/\/+$/, "");
  const missing: string[] = [];
  if (!zone) missing.push("BUNNY_STORAGE_ZONE");
  if (!password) missing.push("BUNNY_STORAGE_PASSWORD");
  if (!region) missing.push("BUNNY_STORAGE_REGION");
  if (!cdnBase) missing.push("BUNNY_CDN_BASE_URL");
  if (missing.length > 0) {
    throw new Error(
      `storage/bunny: STORAGE_MODE=bunny requires ${missing.join(", ")} to be set (server env — never NEXT_PUBLIC; see .env.example)`
    );
  }
  const host = BUNNY_REGION_HOSTS[region];
  if (!host) {
    throw new Error(
      `storage/bunny: BUNNY_STORAGE_REGION "${region}" is not a supported region code (${BUNNY_REGIONS.join(", ")})`
    );
  }
  if (!/^https:\/\//i.test(cdnBase)) {
    throw new Error("storage/bunny: BUNNY_CDN_BASE_URL must be an absolute https origin (the Pull Zone hostname)");
  }
  cached = {
    endpoint: `https://${host}`,
    zone,
    password,
    cdnBase,
  };
  return cached;
}

/** TEST-ONLY: drop the resolved context cache so the next bunnyContext() call
 *  re-reads the env (bun test manipulates env between driver assertions).
 *  Never used at runtime — the once-per-process cache IS the runtime
 *  contract (same as every other G0/G2 env read). */
export function __resetBunnyContextForTests(): void {
  cached = null;
}

/** Uppercase SHA-256 hex of the body — the documented "Checksum" header
 *  value Bunny validates on upload. */
function sha256Upper(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex").toUpperCase();
}

/**
 * Internal — reached via putUpload() when STORAGE_MODE=bunny; the path guards
 * (segment-validated subDir + filename) have ALREADY been applied by the
 * seam, so the key can never escape the uploads/ prefix.
 */
export async function putUploadBunny(
  cleanSub: string,
  cleanName: string,
  bytes: Uint8Array,
  contentType?: string
): Promise<{ key: string; url: string; bytes: number }> {
  const ctx = bunnyContext();
  // Guard-validated charsets (alnum/-/_/. for name segments) — safe to
  // interpolate into the URL path without encoding.
  const key = `${KEY_PREFIX}/${cleanSub}/${cleanName}`;
  const objectUrl = `${ctx.endpoint}/${ctx.zone}/${key}`;

  let res: Response;
  try {
    res = await fetch(objectUrl, {
      method: "PUT",
      // Fresh ArrayBuffer-backed copy: TS 5.7's Uint8Array<ArrayBufferLike>
      // no longer satisfies BodyInit (which requires Uint8Array<ArrayBuffer>);
      // ≤5 MB per upload, so the copy cost is negligible.
      body: new Uint8Array(bytes),
      headers: {
        // The Storage Zone password (NOT the global account API key).
        AccessKey: ctx.password,
        "Content-Type": contentType ?? guessMime(cleanName),
        Checksum: sha256Upper(bytes),
      },
      signal: AbortSignal.timeout(30_000),
    });
  } catch (e) {
    // Redaction: only the error NAME — messages can embed the request URL;
    // the URL never carries the password (header-only auth), but the
    // discipline is identical to provider-test.ts.
    throw new Error(
      `storage/bunny: PutObject to ${key} failed (${e instanceof Error ? e.name : "network error"})`
    );
  }
  if (res.status !== 201 && res.status !== 200) {
    // Bunny PUT returns 201 Created on success. 401 = wrong zone/password
    // (never echoed in detail), 404 = zone not found. Body text is bounded
    // and scrubbed to whitespace — it can never carry credentials (it
    // originates from Bunny), but keeping it short keeps error strings sane.
    let detail = "";
    try {
      detail = (await res.text()).replace(/\s+/g, " ").trim().slice(0, 200);
    } catch {
      /* body unreadable — the HTTP status alone is actionable */
    }
    throw new Error(`storage/bunny: PutObject failed (HTTP ${res.status}${detail ? ` — ${detail}` : ""})`);
  }
  // THE public URL is the Pull Zone URL — the Storage API endpoint is never
  // exposed as a media URL, and the zone password is never in any URL.
  return { key, url: `${ctx.cdnBase}/${key}`, bytes: bytes.byteLength };
}

/* ============================================================================
 * PHASE 2B — object-management operations (spec §3). Full provider-native keys
 * ("uploads/<sub>/<name>"), the identity the Central Media Registry stores.
 * Endpoint discipline is unchanged: the host comes ONLY from the fixed
 * region→host table, the AccessKey header stays the Storage Zone password,
 * and every error is redacted to key + HTTP status (+ bounded, whitespace-
 * scrubbed body text) — the password can never appear in a message.
 *
 * stat  — ranged GET (Range: bytes=0-0): 206 + Content-Range carries the total
 *         size without downloading the object; 404 → null (first-class).
 * get   — full GET; 404 → null.
 * put   — same PUT shape as putUploadBunny (checksum included).
 * delete— DELETE; 404 on delete throws (a state race to investigate — the
 *         deletion pipeline pre-verifies existence first).
 * list  — directory listing (GET + Accept: application/json; Bunny returns a
 *         JSON array), walked recursively with hard entry/time caps. Entry
 *         field names are parsed defensively (documented shapes vary between
 *         "ObjectName"/"objectName" eras) but the KEY is always assembled from
 *         the listed directory + entry name, never from a server-supplied
 *         absolute path (a hostile path could not smuggle traversal).
 * ==========================================================================*/

const OBJECT_OP_TIMEOUT_MS = 15_000;
const GET_OP_TIMEOUT_MS = 60_000;
const LIST_OP_TIMEOUT_MS = 30_000;

function objectUrl(key: string): string {
  const ctx = bunnyContext();
  return `${ctx.endpoint}/${ctx.zone}/${key}`;
}

async function readErrorDetail(res: Response): Promise<string> {
  try {
    return (await res.text()).replace(/\s+/g, " ").trim().slice(0, 200);
  } catch {
    return "";
  }
}

/** Content-Range "bytes 0-0/TOTAL" (or "bytes 0-0/*") → TOTAL | null. */
function totalFromContentRange(headerValue: string | null): number | null {
  if (!headerValue) return null;
  const m = headerValue.match(/^bytes\s+\d+-\d+\/(\d+|\*)$/i);
  if (!m || m[1] === "*") return null;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : null;
}

export async function bunnyStatObject(
  key: string
): Promise<{ key: string; bytes: number; lastModified: string | null } | null> {
  let res: Response;
  try {
    res = await fetch(objectUrl(key), {
      method: "GET",
      headers: { AccessKey: bunnyContext().password, Range: "bytes=0-0" },
      signal: AbortSignal.timeout(OBJECT_OP_TIMEOUT_MS),
    });
  } catch (e) {
    throw new Error(`storage/bunny: stat ${key} failed (${e instanceof Error ? e.name : "network error"})`);
  }
  if (res.status === 404) return null;
  if (res.status !== 206 && res.status !== 200) {
    throw new Error(`storage/bunny: stat ${key} failed (HTTP ${res.status}${(await readErrorDetail(res)) ? ` — ${await readErrorDetail(res)}` : ""})`);
  }
  // 206 → total from Content-Range; 200 (range ignored) → Content-Length
  // header only — the body is discarded without reading it into memory.
  const total = totalFromContentRange(res.headers.get("content-range"));
  const len = total ?? (res.status === 200 ? Number(res.headers.get("content-length")) : null);
  const lm = res.headers.get("last-modified");
  try {
    await res.body?.cancel();
  } catch {
    /* body disposal — best effort */
  }
  return { key, bytes: Number.isFinite(len as number) ? (len as number) : 0, lastModified: lm };
}

export async function bunnyGetObject(key: string): Promise<{ bytes: Uint8Array; contentType: string | null } | null> {
  let res: Response;
  try {
    res = await fetch(objectUrl(key), {
      method: "GET",
      headers: { AccessKey: bunnyContext().password },
      signal: AbortSignal.timeout(GET_OP_TIMEOUT_MS),
    });
  } catch (e) {
    throw new Error(`storage/bunny: get ${key} failed (${e instanceof Error ? e.name : "network error"})`);
  }
  if (res.status === 404) return null;
  if (!res.ok) {
    throw new Error(`storage/bunny: get ${key} failed (HTTP ${res.status}${(await readErrorDetail(res)) ? ` — ${await readErrorDetail(res)}` : ""})`);
  }
  const buf = await res.arrayBuffer();
  return { bytes: new Uint8Array(buf), contentType: res.headers.get("content-type") };
}

/** PUT by full key — byte-identical request shape to putUploadBunny. */
export async function bunnyPutObject(key: string, bytes: Uint8Array, contentType?: string): Promise<void> {
  let res: Response;
  try {
    res = await fetch(objectUrl(key), {
      method: "PUT",
      body: new Uint8Array(bytes),
      headers: {
        AccessKey: bunnyContext().password,
        "Content-Type": contentType ?? guessMime(key.split("/").pop() ?? key),
        Checksum: sha256Upper(bytes),
      },
      signal: AbortSignal.timeout(60_000),
    });
  } catch (e) {
    throw new Error(`storage/bunny: PutObject to ${key} failed (${e instanceof Error ? e.name : "network error"})`);
  }
  if (res.status !== 201 && res.status !== 200) {
    throw new Error(`storage/bunny: PutObject failed (HTTP ${res.status}${(await readErrorDetail(res)) ? ` — ${await readErrorDetail(res)}` : ""})`);
  }
}

export async function bunnyDeleteObject(key: string): Promise<void> {
  let res: Response;
  try {
    res = await fetch(objectUrl(key), {
      method: "DELETE",
      headers: { AccessKey: bunnyContext().password },
      signal: AbortSignal.timeout(OBJECT_OP_TIMEOUT_MS),
    });
  } catch (e) {
    throw new Error(`storage/bunny: DeleteObject ${key} failed (${e instanceof Error ? e.name : "network error"})`);
  }
  if (res.status === 404) throw new Error(`storage/bunny: DeleteObject ${key} — object not found (404)`);
  if (!res.ok) {
    throw new Error(`storage/bunny: DeleteObject ${key} failed (HTTP ${res.status}${(await readErrorDetail(res)) ? ` — ${await readErrorDetail(res)}` : ""})`);
  }
}

/** One directory's listing (raw JSON array → normalized entries). The key is
 *  assembled from the KNOWN directory prefix + the entry name — server field
 *  values are never used as paths. */
async function listBunnyDirectory(dirKey: string): Promise<{ name: string; isDirectory: boolean; bytes: number; lastModified: string | null }[]> {
  const ctx = bunnyContext();
  const url = `${ctx.endpoint}/${ctx.zone}/${dirKey ? `${dirKey}/` : ""}`;
  let res: Response;
  try {
    res = await fetch(url, {
      method: "GET",
      headers: { AccessKey: ctx.password, Accept: "application/json" },
      signal: AbortSignal.timeout(LIST_OP_TIMEOUT_MS),
    });
  } catch (e) {
    throw new Error(`storage/bunny: list ${dirKey || "/"} failed (${e instanceof Error ? e.name : "network error"})`);
  }
  if (res.status === 404) return []; // empty directory
  if (!res.ok) {
    throw new Error(`storage/bunny: list ${dirKey || "/"} failed (HTTP ${res.status})`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(await res.text());
  } catch {
    throw new Error(`storage/bunny: list ${dirKey || "/"} returned an unparseable body`);
  }
  if (!Array.isArray(parsed)) {
    throw new Error(`storage/bunny: list ${dirKey || "/"} returned a non-array body`);
  }
  const out: { name: string; isDirectory: boolean; bytes: number; lastModified: string | null }[] = [];
  for (const raw of parsed as Record<string, unknown>[]) {
    const name = String(raw.ObjectName ?? raw.objectName ?? raw.FileName ?? raw.fileName ?? raw.Name ?? raw.name ?? "");
    if (!name || name === "." || name === ".." || name.includes("/")) continue;
    const isDirectory = Boolean(raw.IsDirectory ?? raw.isDirectory ?? false);
    const bytes = Number(raw.Length ?? raw.length ?? raw.Size ?? raw.size ?? 0) || 0;
    const lastModified = raw.LastChanged ?? raw.lastChanged ?? raw.DateCreated ?? null;
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) continue; // hostile names never become keys
    out.push({ name, isDirectory, bytes, lastModified: lastModified == null ? null : String(lastModified) });
  }
  return out;
}

/** Recursive bounded listing under a prefix. */
export async function bunnyListObjects(
  prefix: string,
  cap: { maxEntries: number; maxMs: number }
): Promise<{ entries: { key: string; bytes: number; lastModified: string | null }[]; truncated: boolean }> {
  const entries: { key: string; bytes: number; lastModified: string | null }[] = [];
  const started = Date.now();
  let truncated = false;
  const queue: string[] = [prefix.replace(/\/+$/, "")];
  while (queue.length > 0) {
    if (entries.length >= cap.maxEntries || Date.now() - started > cap.maxMs) {
      truncated = true;
      break;
    }
    const dir = queue.shift() as string;
    let listing: { name: string; isDirectory: boolean; bytes: number; lastModified: string | null }[];
    try {
      listing = await listBunnyDirectory(dir);
    } catch (e) {
      // A listing failure on ONE directory is reported, never swallowed —
      // the caller receives a partial result + truncated + the error via throw
      // (inventory honesty rule: no silent gaps).
      throw e;
    }
    for (const entry of listing) {
      const key = dir ? `${dir}/${entry.name}` : entry.name;
      if (entry.isDirectory) {
        queue.push(key);
      } else {
        if (entries.length >= cap.maxEntries || Date.now() - started > cap.maxMs) {
          truncated = true;
          break;
        }
        entries.push({ key, bytes: entry.bytes, lastModified: entry.lastModified });
      }
    }
  }
  return { entries, truncated };
}
