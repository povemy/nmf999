/**
 * update-center/log-gate.ts — MFA re-verification gate for the Deployment Log
 * (Admin Update Center §9, "Admin MFA Required").
 *
 * SECURITY MODEL
 * --------------
 * The sanitized deployment log (/api/admin/updates/logs) is MORE sensitive
 * than the rest of the Update Center: it contains the full runner output of
 * production deployments (build timings, restart sequencing, verification
 * results). Reading it therefore requires a FRESH multi-factor assertion —
 * not just the 7-day session cookie.
 *
 * A successful POST /api/admin/updates/logs/unlock (current password + live
 * TOTP code, replay-protected via consumeTotpCounter) writes a short-lived
 * grant for THAT admin into the deployment root:
 *
 *   <deployment-root>/state/log-unlock-grants.json   { adminId → expiresAt }
 *
 * Grants live OUTSIDE the app process (survive dev reloads, die with the
 * deployment root), are pruned on every read/write, and NEVER outlive their
 * TTL (default 15 minutes). The logs route refuses to serve any admin
 * without a live grant — enforced server-side, not just hidden in the UI.
 */
import { join } from "node:path";
import { deploymentPaths, ensureDeploymentRoot, updateCenterConfig } from "./config";
import { atomicWriteJson, readJsonFile } from "./state";

/** How long one unlock lasts before the log re-locks (15 minutes). */
export const LOG_UNLOCK_TTL_MS = 15 * 60 * 1000;

/** Grants are file-backed (shared with the runner's root, atomic writes). */
function grantsFile(): string {
  const cfg = updateCenterConfig();
  ensureDeploymentRoot(cfg);
  return join(deploymentPaths(cfg).state, "log-unlock-grants.json");
}

type GrantMap = Record<string, string>;

/** Read the grant map with expired entries pruned (never throws). */
function readGrants(path: string): GrantMap {
  const raw = readJsonFile<GrantMap>(path);
  if (!raw || typeof raw !== "object") return {};
  const now = Date.now();
  const live: GrantMap = {};
  for (const [adminId, exp] of Object.entries(raw)) {
    if (typeof exp === "string" && new Date(exp).getTime() > now) live[adminId] = exp;
  }
  return live;
}

/**
 * Record (or extend) an unlock grant for an admin.
 * Returns the absolute instant the grant expires.
 */
export function grantLogUnlock(adminId: string, ttlMs = LOG_UNLOCK_TTL_MS): string {
  const path = grantsFile();
  const grants = readGrants(path);
  const expiresAt = new Date(Date.now() + ttlMs).toISOString();
  grants[adminId] = expiresAt;
  atomicWriteJson(path, grants);
  return expiresAt;
}

/**
 * Remaining milliseconds of the admin's live grant, or null when locked
 * (no grant / expired / never unlocked). Pure read — no mutation.
 */
export function logUnlockRemainingMs(adminId: string): number | null {
  const path = grantsFile();
  const grants = readGrants(path);
  const exp = grants[adminId];
  if (!exp) return null;
  const remaining = new Date(exp).getTime() - Date.now();
  return remaining > 0 ? remaining : null;
}

/** Absolute expiry ISO of the admin's live grant (null when locked). */
export function logUnlockExpiry(adminId: string): string | null {
  const path = grantsFile();
  const grants = readGrants(path);
  const exp = grants[adminId];
  if (!exp) return null;
  return new Date(exp).getTime() > Date.now() ? exp : null;
}

/** Drop an admin's grant (lock again immediately — used by "Lock" button). */
export function revokeLogUnlock(adminId: string): void {
  const path = grantsFile();
  const grants = readGrants(path);
  if (adminId in grants) {
    delete grants[adminId];
    atomicWriteJson(path, grants);
  }
}
