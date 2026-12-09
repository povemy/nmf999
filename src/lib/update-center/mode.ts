/**
 * update-center/mode.ts — runtime Drill ⇄ LIVE pipeline mode (UI toggle).
 *
 * The pipeline's default posture comes from UPDATE_CENTER_SAFE_MODE (env,
 * default ON = drill). This module adds a RUNTIME override that the Update
 * Center UI toggles — persisted as a small JSON file under the deployment
 * root's state/ directory so EVERY process that needs the effective mode
 * (Next server routes for status/check/install, and the deploy runner via
 * the env injected at spawn) agrees without restarting anything.
 *
 * Precedence (single source of truth, read per call — deliberately NOT
 * cached, the file is ~100 bytes):
 *   1. the override file (written by POST /api/admin/updates/mode — LIVE
 *      requires password + live TOTP re-auth, enforced server-side)
 *   2. the env/default posture (updateCenterConfig().safeMode)
 *
 * The mode is FROZEN per deployment at job creation: createDeploymentJob
 * records it in the job state and injects UPDATE_CENTER_SAFE_MODE into the
 * runner's spawn env, so a toggle mid-flight can never change what a
 * running job does.
 *
 * Audit: every change appends a line to state/deploy-mode-audit.jsonl
 * (who/when/from/to) and is mirrored to the admin activity log by the API
 * route. File perms 0600 — same sensitivity class as the deployment state.
 */
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { deploymentPaths, ensureDeploymentRoot, updateCenterConfig } from "./config";
import { atomicWriteJson, readJsonFile } from "./state";

export type DeployMode = "live" | "drill";

export interface DeployModeOverride {
  mode: DeployMode;
  /** ISO timestamp of the last switch. */
  changedAt: string;
  /** Email of the admin who flipped the switch (LIVE re-auth actor). */
  changedBy: string;
}

export interface DeployModeAuditEntry {
  at: string;
  by: string;
  from: DeployMode;
  to: DeployMode;
}

function modeFile(): string {
  return deploymentPaths(updateCenterConfig()).stateFile.replace(/update-state\.json$/, "deploy-mode.json");
}

function auditFile(): string {
  return join(deploymentPaths(updateCenterConfig()).state, "deploy-mode-audit.jsonl");
}

/** Current runtime override, or null when never toggled (env/default posture). */
export function readDeployModeOverride(): DeployModeOverride | null {
  const raw = readJsonFile<DeployModeOverride>(modeFile());
  if (!raw || (raw.mode !== "live" && raw.mode !== "drill")) return null;
  return raw;
}

/** The EFFECTIVE safe-mode flag for every request-time decision: override
 *  file first, then the env-derived default. Never throws. */
export function effectiveSafeMode(): boolean {
  const o = readDeployModeOverride();
  if (o) return o.mode !== "live";
  return updateCenterConfig().safeMode;
}

/** Persist a mode switch + append the audit trail. Returns the stored record. */
export function writeDeployModeOverride(mode: DeployMode, changedBy: string, from: DeployMode): DeployModeOverride {
  const cfg = updateCenterConfig();
  ensureDeploymentRoot(cfg);
  const record: DeployModeOverride = { mode, changedAt: new Date().toISOString(), changedBy };
  atomicWriteJson(modeFile(), record);
  try {
    const entry: DeployModeAuditEntry = { at: record.changedAt, by: changedBy, from, to: mode };
    appendFileSync(auditFile(), JSON.stringify(entry) + "\n", { mode: 0o600 });
  } catch {
    /* audit append is best-effort — the override itself is already durable */
  }
  return record;
}

/** Tail of the mode-change audit trail (newest first, capped). */
export function readModeAudit(limit = 20): DeployModeAuditEntry[] {
  try {
    const p = auditFile();
    if (!existsSync(p)) return [];
    const lines = readFileSync(p, "utf8").split("\n");
    return lines
      .filter((l) => l.trim() !== "")
      .slice(-limit)
      .reverse()
      .flatMap((l) => {
        try {
          return [JSON.parse(l) as DeployModeAuditEntry];
        } catch {
          return [];
        }
      });
  } catch {
    return [];
  }
}
