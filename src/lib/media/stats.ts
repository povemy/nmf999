// ============================================================================
// src/lib/media/stats.ts — Phase 0 storage measurement (managed uploads only).
// ----------------------------------------------------------------------------
// SERVER-ONLY. Measures the MANAGED uploads directory (the storage seam's
// root — public/uploads by default, UPLOADS_DIR when overridden) and the
// filesystem that hosts it. The two measurements are deliberately DISTINCT:
//   A. Managed upload-directory usage  — files + bytes inside the uploads root
//      only (never repo marketing assets like public/products|stores|banners).
//   B. VPS filesystem usage            — statfs() of the containing disk.
// They are never merged or presented as one number.
//
// Cost control: the recursive walk is cached in-process (TTL 60 s, module
// cache on globalThis so hot-reloads reuse it) and hard-capped (file count +
// wall-clock) so a pathological directory can never pin a request. The
// "refresh=1" query flag bypasses the cache for the manual re-measure action.
//
// Honesty rules: symlinks are NEVER followed (a link out of the managed tree
// is not counted as managed usage); directory metadata is excluded; on any
// error the measurement reports the error instead of a partial guess.
// ============================================================================

import { promises as fs, constants as fsConstants } from "node:fs";
import path from "node:path";
import { mediaUploadsRoot } from "./config";

export type DiskInfo = {
  totalBytes: number;
  freeBytes: number;
  availableBytes: number;
  usedBytes: number;
};

export type UploadsMeasurement = {
  root: string;
  accessible: boolean;
  accessError: string | null;
  files: number;
  bytes: number;
  truncated: boolean;
  measuredAt: string;
  walkError: string | null;
  statErrors: number;
  disk: DiskInfo | null;
  diskNote: string | null;
};

const TTL_MS = 60_000;
const MAX_FILES = 100_000;
const MAX_WALK_MS = 10_000;

type CacheShape = { at: number; measurement: UploadsMeasurement };

/** Module cache that survives Next hot reloads (same pattern as the public
 *  cache's globalThis flight guard). */
function statsCache(): { __mediaInfraStats?: CacheShape } {
  return globalThis as { __mediaInfraStats?: CacheShape };
}

/** statfs the filesystem hosting the uploads root (best effort; null when the
 *  platform cannot expose filesystem capacity — surfaced as "Unavailable"). */
async function measureDisk(root: string): Promise<{ disk: DiskInfo | null; note: string | null }> {
  try {
    const st = await fs.statfs(root);
    const total = Number(st.blocks) * Number(st.bsize);
    const free = Number(st.bfree) * Number(st.bsize);
    const available = Number(st.bavail) * Number(st.bsize);
    if (!Number.isFinite(total) || total <= 0) {
      return { disk: null, note: "Filesystem capacity could not be read (statfs returned no usable totals)" };
    }
    return { disk: { totalBytes: total, freeBytes: free, availableBytes: available, usedBytes: total - free }, note: null };
  } catch {
    return { disk: null, note: "Filesystem capacity unavailable in this environment" };
  }
}

/** Iterative, symlink-free walk of the managed uploads root. */
async function walkUploads(root: string): Promise<Pick<UploadsMeasurement, "files" | "bytes" | "truncated" | "walkError" | "statErrors">> {
  let files = 0;
  let bytes = 0;
  let truncated = false;
  let statErrors = 0;
  let walkError: string | null = null;
  const started = Date.now();
  const stack: string[] = [root];
  try {
    while (stack.length > 0) {
      if (files >= MAX_FILES || Date.now() - started > MAX_WALK_MS) {
        truncated = true;
        break;
      }
      const dir = stack.pop() as string;
      const entries = await fs.readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        // Symlinks are never followed or counted — only real files inside the
        // managed root are "managed usage".
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          stack.push(path.join(dir, entry.name));
          continue;
        }
        if (!entry.isFile()) continue;
        try {
          const st = await fs.stat(path.join(dir, entry.name));
          files += 1;
          bytes += Number(st.size) || 0;
        } catch {
          statErrors += 1;
        }
      }
    }
  } catch (e) {
    walkError = e instanceof Error ? `Walk stopped: ${e.name} — ${e.message}` : "Walk stopped for an unknown reason";
  }
  return { files, bytes, truncated, walkError, statErrors };
}

/**
 * Measure the managed uploads directory (cached 60 s unless `refresh`).
 * Never scans anything outside the storage seam's root.
 */
export async function measureUploads(opts: { refresh?: boolean } = {}): Promise<UploadsMeasurement> {
  const cache = statsCache();
  if (!opts.refresh && cache.__mediaInfraStats && Date.now() - cache.__mediaInfraStats.at < TTL_MS) {
    return cache.__mediaInfraStats.measurement;
  }

  const root = mediaUploadsRoot();
  let accessible = false;
  let accessError: string | null = null;
  try {
    await fs.access(root, fsConstants.R_OK | fsConstants.W_OK);
    accessible = true;
  } catch (e) {
    accessible = false;
    accessError =
      e && typeof e === "object" && "code" in e && e.code === "ENOENT"
        ? "Directory does not exist yet (no uploads have been made)"
        : `Not readable/writable at the configured path (${e instanceof Error ? e.name : "access error"})`;
  }

  let walked = { files: 0, bytes: 0, truncated: false, walkError: accessible ? "Directory is not walkable" : null, statErrors: 0 };
  if (accessible) {
    walked = await walkUploads(root);
  }
  const { disk, note } = await measureDisk(root);

  const measurement: UploadsMeasurement = {
    root,
    accessible,
    accessError,
    ...walked,
    measuredAt: new Date().toISOString(),
    disk,
    diskNote: note,
  };
  cache.__mediaInfraStats = { at: Date.now(), measurement };
  return measurement;
}
