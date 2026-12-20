// ============================================================================
// src/lib/storage/objects.ts — PHASE 2B object-management seam (spec §3).
// ----------------------------------------------------------------------------
// The provider-parametric object operations the media lifecycle, orphan
// detection and migration engine need, layered EXACTLY like putUpload:
//   • keys are FULL provider-native storage keys — the identity the Central
//     Media Registry stores ("campaigns/x.png" for local, "uploads/campaigns/
//     x.png" for r2 / bunny). They arrive from TRUSTED sources (DB rows
//     validated at registration) and are re-validated here anyway (defense in
//     depth — the same discipline as the upload seam).
//   • the dispatcher takes an EXPLICIT provider — migration and lifecycle act
//     on NON-active providers too (the app-write path putUpload stays the
//     STORAGE_MODE-resolved seam; nothing here changes it).
//   • drivers stay Prisma-free (this module too — DB coordination lives in
//     src/lib/media/*). Local operations live here (fs only); r2/bunny
//     delegate to their drivers' object ops.
//
// Capability honesty (spec §3): every provider implements exists / stat /
// get / put / delete / list on its REAL API surface (local fs, R2 SigV4
// S3-compatible ops, Bunny native HTTP). No operation pretends: a provider
// whose API cannot support one would simply not appear here.
//
// Not-found semantics: stat/get return null (404 / ENOENT is a RESULT, not an
// exception); delete throws on 404 (the deletion pipeline pre-verifies
// existence — a vanished object at delete time is a state race to
// investigate, never a silent success).
// ============================================================================

import { promises as fs, constants as fsConstants } from "node:fs";
import path from "node:path";
import { uploadsRoot } from "./index";
import { r2StatObject, r2GetObject, r2PutObject, r2DeleteObject, r2ListObjects } from "./r2";
import {
  bunnyStatObject,
  bunnyGetObject,
  bunnyPutObject,
  bunnyDeleteObject,
  bunnyListObjects,
} from "./bunny";

export type ObjectProvider = "local" | "r2" | "bunny";

export type ObjectStat = { key: string; bytes: number; lastModified: string | null };

/** Full provider-native object key validation — the registry's own rules
 *  (1–1024 chars, relative, no traversal) PLUS a strict per-segment charset,
 *  so a hostile key can never traverse disk or the object namespace. */
export function assertSafeObjectKey(key: string): string {
  const trimmed = (key ?? "").trim();
  if (trimmed.length === 0 || trimmed.length > 1024) {
    throw new Error("storage/objects: key must be 1-1024 characters");
  }
  if (trimmed.startsWith("/") || trimmed.includes("\\") || trimmed.includes("\0")) {
    throw new Error("storage/objects: key must be relative with no backslashes");
  }
  const segments = trimmed.split("/");
  for (const s of segments) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(s)) {
      throw new Error(`storage/objects: unsafe key segment "${s}"`);
    }
  }
  return trimmed;
}

/** Containment guard for the local driver: the resolved path must stay
 *  strictly inside the managed uploads root. */
function localPathFor(key: string): string {
  const root = path.resolve(uploadsRoot);
  const resolved = path.resolve(uploadsRoot, key);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    throw new Error(`storage/objects: key "${key}" escapes the uploads root`);
  }
  return resolved;
}

/* ------------------------------------------------------------------ local ops */

async function localStat(key: string): Promise<ObjectStat | null> {
  try {
    const st = await fs.stat(localPathFor(key));
    if (!st.isFile()) return null;
    return { key, bytes: Number(st.size) || 0, lastModified: st.mtime.toISOString() };
  } catch (e) {
    if (e && typeof e === "object" && "code" in e && (e as { code?: string }).code === "ENOENT") return null;
    throw e instanceof Error ? e : new Error("storage/objects: stat failed");
  }
}

async function localGetObject(key: string): Promise<{ bytes: Uint8Array; contentType: null } | null> {
  try {
    const buf = await fs.readFile(localPathFor(key));
    return { bytes: new Uint8Array(buf), contentType: null };
  } catch (e) {
    if (e && typeof e === "object" && "code" in e && (e as { code?: string }).code === "ENOENT") return null;
    throw e instanceof Error ? e : new Error("storage/objects: read failed");
  }
}

async function localPutObject(key: string, bytes: Uint8Array): Promise<void> {
  const target = localPathFor(key);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, bytes);
}

async function localDeleteObject(key: string): Promise<void> {
  const target = localPathFor(key);
  let st;
  try {
    st = await fs.stat(target);
  } catch (e) {
    if (e && typeof e === "object" && "code" in e && (e as { code?: string }).code === "ENOENT") {
      throw new Error(`storage/objects: DeleteObject ${key} — object not found (ENOENT)`);
    }
    throw e;
  }
  if (!st.isFile()) throw new Error(`storage/objects: DeleteObject ${key} — not a regular file (directories are never deleted)`);
  await fs.unlink(target);
}

/** Bounded recursive walk of the managed uploads root (symlink-free — the
 *  same discipline as the Phase 1 backfill walker). */
async function localListObjects(
  prefix: string,
  cap: { maxEntries: number; maxMs: number }
): Promise<{ entries: ObjectStat[]; truncated: boolean; walkError: string | null }> {
  const entries: ObjectStat[] = [];
  const truncated = { value: false };
  let walkError: string | null = null;
  const started = Date.now();

  const cleanPrefix = prefix.replace(/\/+$/, "");
  const rootDir = cleanPrefix ? localPathFor(cleanPrefix) : path.resolve(uploadsRoot);

  const stack: string[] = [rootDir];
  try {
    while (stack.length > 0) {
      if (entries.length >= cap.maxEntries || Date.now() - started > cap.maxMs) {
        truncated.value = true;
        break;
      }
      const dir = stack.pop() as string;
      const dirents = await fs.readdir(dir, { withFileTypes: true });
      for (const entry of dirents) {
        if (entry.isSymbolicLink()) continue;
        const abs = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          stack.push(abs);
          continue;
        }
        if (!entry.isFile()) continue;
        const name = entry.name.toLowerCase();
        if (name === ".gitkeep" || name.startsWith(".ds_store")) continue;
        try {
          const st = await fs.stat(abs);
          entries.push({
            key: path.relative(path.resolve(uploadsRoot), abs).split(path.sep).join("/"),
            bytes: Number(st.size) || 0,
            lastModified: st.mtime.toISOString(),
          });
        } catch {
          /* stat failure — skipped, counted via truncated honesty below */
        }
        if (entries.length >= cap.maxEntries) {
          truncated.value = true;
          break;
        }
      }
    }
  } catch (e) {
    walkError = e instanceof Error ? `Walk stopped: ${e.name}` : "Walk stopped";
  }
  return { entries, truncated: truncated.value, walkError };
}

/* ------------------------------------------------------------- dispatchers */

export async function statObject(provider: ObjectProvider, key: string): Promise<ObjectStat | null> {
  const k = assertSafeObjectKey(key);
  if (provider === "r2") return r2StatObject(k);
  if (provider === "bunny") return bunnyStatObject(k);
  return localStat(k);
}

export async function objectExists(provider: ObjectProvider, key: string): Promise<boolean> {
  return (await statObject(provider, key)) !== null;
}

export async function getObject(
  provider: ObjectProvider,
  key: string
): Promise<{ bytes: Uint8Array; contentType: string | null } | null> {
  const k = assertSafeObjectKey(key);
  if (provider === "r2") return r2GetObject(k);
  if (provider === "bunny") return bunnyGetObject(k);
  return localGetObject(k);
}

export async function putObject(provider: ObjectProvider, key: string, bytes: Uint8Array, contentType?: string): Promise<void> {
  const k = assertSafeObjectKey(key);
  if (provider === "r2") return r2PutObject(k, bytes, contentType);
  if (provider === "bunny") return bunnyPutObject(k, bytes, contentType);
  return localPutObject(k, bytes);
}

export async function deleteObject(provider: ObjectProvider, key: string): Promise<void> {
  const k = assertSafeObjectKey(key);
  if (provider === "r2") return r2DeleteObject(k);
  if (provider === "bunny") return bunnyDeleteObject(k);
  return localDeleteObject(k);
}

export type ObjectInventory = {
  entries: ObjectStat[];
  truncated: boolean;
  /** Local walk only: non-fatal walk failure note. */
  walkError: string | null;
};

/** Provider inventory under a prefix (local → fs walk; r2 → ListObjectsV2;
 *  bunny → JSON directory listing). Bounded by maxEntries/maxMs — the
 *  truncated flag keeps inventory honest. */
export async function listObjects(
  provider: ObjectProvider,
  opts: { prefix?: string; maxEntries?: number; maxMs?: number } = {}
): Promise<ObjectInventory> {
  const prefix = opts.prefix ? assertSafeObjectKey(opts.prefix) : "";
  const cap = { maxEntries: opts.maxEntries ?? 2000, maxMs: opts.maxMs ?? 30_000 };
  if (provider === "r2") {
    const r = await r2ListObjects(prefix, cap);
    return { entries: r.entries, truncated: r.truncated, walkError: null };
  }
  if (provider === "bunny") {
    const r = await bunnyListObjects(prefix, cap);
    return { entries: r.entries, truncated: r.truncated, walkError: null };
  }
  return localListObjects(prefix, cap);
}

/** Whether a provider's configuration is present enough to attempt object
 *  operations (drives eligibility checks BEFORE any network call). Mirrors
 *  the drivers' own context resolution — presence-only, never values. */
export function providerConfigured(provider: ObjectProvider): boolean {
  const env = process.env;
  if (provider === "local") return true;
  if (provider === "r2") {
    return Boolean(
      (env.R2_ACCOUNT_ID ?? "").trim() &&
        (env.R2_ACCESS_KEY_ID ?? "").trim() &&
        (env.R2_SECRET_ACCESS_KEY ?? "").trim() &&
        (env.R2_BUCKET ?? "").trim() &&
        (env.R2_PUBLIC_BASE_URL ?? "").trim()
    );
  }
  return Boolean(
    (env.BUNNY_STORAGE_ZONE ?? "").trim() &&
      (env.BUNNY_STORAGE_PASSWORD ?? "").trim() &&
      (env.BUNNY_STORAGE_REGION ?? "").trim() &&
      (env.BUNNY_CDN_BASE_URL ?? "").trim()
  );
}

/** The public delivery origin for a provider's objects (non-secret) — used to
 *  build canonical URLs. Throws when the provider is unconfigured (callers
 *  gate on providerConfigured first). */
export function providerPublicBase(provider: ObjectProvider): string {
  if (provider === "local") return "/uploads"; // site-relative (the app serves it)
  const base = provider === "r2" ? process.env.R2_PUBLIC_BASE_URL : process.env.BUNNY_CDN_BASE_URL;
  const trimmed = (base ?? "").trim().replace(/\/+$/, "");
  if (!trimmed || !/^https:\/\//i.test(trimmed)) {
    throw new Error(`storage/objects: provider "${provider}" has no valid public base URL configured`);
  }
  return trimmed;
}

/** Canonical public URL for a provider + full key. */
export function publicUrlFor(provider: ObjectProvider, key: string): string {
  const base = providerPublicBase(provider);
  return provider === "local" ? `${base}/${key}` : `${base}/${key}`;
}

/** fs readability probe for the managed uploads root (status boards). */
export async function uploadsRootReadable(): Promise<{ accessible: boolean; error: string | null }> {
  try {
    await fs.access(uploadsRoot, fsConstants.R_OK);
    return { accessible: true, error: null };
  } catch (e) {
    const code = e && typeof e === "object" && "code" in e ? (e as { code?: string }).code : undefined;
    return {
      accessible: false,
      error: code === "ENOENT" ? "Managed uploads directory does not exist" : `Uploads directory not readable (${e instanceof Error ? e.name : "access error"})`,
    };
  }
}
