/**
 * update-center/state.ts — persistent deployment state (outside the app
 * process AND outside any release directory), with atomic writes.
 *
 * Files under <deployment-root>/state/:
 *   update-state.json    — the ACTIVE (or most recent) job's full state.
 *   update-history.json  — bounded list (newest first) of terminal jobs.
 *   active-release.json  — pointer metadata: which release `current` targets
 *                          (written by the runner at activation; the source
 *                          of "runningSha" when BUILD_GIT_SHA is absent).
 *   deployment.lock/     — single-flight deployment lock (atomic mkdir).
 *
 * Every write is tmp-file + rename (atomic on POSIX) so a process kill can
 * never leave a half-written state file. The runner is a SEPARATE process
 * from Next.js — the API only reads state (plus creating jobs); the runner
 * owns all mutations while a job is in flight.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, statSync, rmSync } from "node:fs";
import { join } from "node:path";
import { deploymentPaths, ensureDeploymentRoot, updateCenterConfig } from "./config";
// NOTE: relative import (not the "@/…" alias) — this module is shared by the
// Next.js app AND the detached deployment runner (plain `bun scripts/…`),
// which must not depend on tsconfig path resolution.
import type {
  UpdateCommitInfo,
  UpdateHistoryEntry,
  UpdateJobState,
  UpdateJobStatus,
  UpdateStageId,
  UpdateStageState,
} from "../../types/api-contract";

/** Stage labels (single source; the UI mirrors ids only). */
export const STAGE_LABELS: Record<UpdateStageId, string> = {
  fetching: "Fetching reviewed commit",
  preparing: "Preparing release directory",
  dependencies: "Installing dependencies",
  building: "Building new production release",
  backup: "Creating pre-deployment backup",
  activating: "Activating new release",
  restarting: "Restarting services",
  verifying: "Verifying system health",
  completing: "Completing deployment",
};

export const STAGE_ORDER: UpdateStageId[] = [
  "fetching",
  "preparing",
  "dependencies",
  "building",
  "backup",
  "activating",
  "restarting",
  "verifying",
  "completing",
];

export const TERMINAL_STATUSES: UpdateJobStatus[] = [
  "succeeded",
  "failed",
  "failed_rolled_back",
  "rollback_failed",
  "cancelled",
];

export function isTerminal(status: UpdateJobStatus): boolean {
  return TERMINAL_STATUSES.includes(status);
}

/** Internal state shape — superset of the API contract (adds bookkeeping
 *  fields the runner needs but the API never returns verbatim). */
export interface DeploymentState {
  jobId: string;
  status: UpdateJobStatus;
  /** ISO timestamps. */
  startedAt: string | null;
  updatedAt: string | null;
  completedAt: string | null;
  targetSha: string;
  previousSha: string | null;
  installedSha: string | null;
  /** Changelog snapshot frozen at install time (never re-derived). */
  commits: UpdateCommitInfo[];
  stages: UpdateStageState[];
  failureStage: UpdateStageId | null;
  failureReason: string | null;
  rollback: {
    status: "none" | "in_progress" | "succeeded" | "failed";
    startedAt: string | null;
    completedAt: string | null;
    restoredSha: string | null;
    lastStep: string | null;
  };
  verification: UpdateJobState["verification"];
  safeMode: boolean;
  acknowledgedAt: string | null;
  /** Runner bookkeeping (never exposed raw). */
  releaseDir?: string | null;
  previousReleaseDir?: string | null;
  approvedBy?: string | null;
}

export function freshStages(): UpdateStageState[] {
  return STAGE_ORDER.map((id) => ({
    id,
    label: STAGE_LABELS[id],
    status: "pending" as const,
    startedAt: null,
    completedAt: null,
    message: null,
  }));
}

/** Atomic JSON write (tmp + rename, 0600). */
export function atomicWriteJson(path: string, value: unknown): void {
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
  renameSync(tmp, path);
}

/** Read + parse a state JSON file; null when absent/corrupt (never throws). */
export function readJsonFile<T>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------- job state */

export function readDeploymentState(): DeploymentState | null {
  const p = deploymentPaths(updateCenterConfig());
  return readJsonFile<DeploymentState>(p.stateFile);
}

export function writeDeploymentState(state: DeploymentState): void {
  const p = deploymentPaths(updateCenterConfig());
  ensureDeploymentRoot(updateCenterConfig());
  state.updatedAt = new Date().toISOString();
  atomicWriteJson(p.stateFile, state);
}

export function readActiveRelease(): { sha: string; activatedAt: string; releaseDir: string } | null {
  const p = deploymentPaths(updateCenterConfig());
  return readJsonFile<{ sha: string; activatedAt: string; releaseDir: string }>(p.activeReleaseFile);
}

export function writeActiveRelease(sha: string, releaseDir: string): void {
  const p = deploymentPaths(updateCenterConfig());
  atomicWriteJson(p.activeReleaseFile, { sha, activatedAt: new Date().toISOString(), releaseDir });
}

/* ---------------------------------------------------------------- history */

const HISTORY_LIMIT = 50;

export function readHistory(): UpdateHistoryEntry[] {
  const p = deploymentPaths(updateCenterConfig());
  return readJsonFile<UpdateHistoryEntry[]>(p.historyFile) ?? [];
}

export function writeHistory(entries: UpdateHistoryEntry[]): void {
  const p = deploymentPaths(updateCenterConfig());
  ensureDeploymentRoot(updateCenterConfig());
  atomicWriteJson(p.historyFile, entries.slice(0, HISTORY_LIMIT));
}

export function appendHistory(entry: UpdateHistoryEntry): void {
  const list = readHistory();
  list.unshift(entry);
  writeHistory(list);
}

/** State → history row (used when a job reaches a terminal status). */
export function historyFromState(s: DeploymentState): UpdateHistoryEntry {
  return {
    jobId: s.jobId,
    status: s.status,
    targetSha: s.targetSha,
    targetShortSha: s.targetSha.slice(0, 7),
    previousSha: s.previousSha,
    installedSha: s.installedSha,
    startedAt: s.startedAt,
    completedAt: s.completedAt,
    durationMs: durationOf(s),
    failureStage: s.failureStage,
    failureReason: s.failureReason,
    rollbackStatus: s.rollback.status,
    restoredSha: s.rollback.restoredSha,
    commitCount: s.commits.length,
    safeMode: s.safeMode,
    acknowledgedAt: s.acknowledgedAt,
  };
}

export function durationOf(s: DeploymentState): number | null {
  if (!s.startedAt || !s.completedAt) return null;
  return Math.max(0, new Date(s.completedAt).getTime() - new Date(s.startedAt).getTime());
}

/* -------------------------------------------------------------------- lock */

export interface LockInfo {
  jobId: string;
  targetSha: string;
  acquiredAt: string;
  pid: number | null;
}

/** Acquire the single-flight deployment lock (atomic mkdir). Returns null
 *  when a LIVE lock is held. Stale locks (dead pid + older than
 *  staleMs, default 30 min) are reclaimed automatically. */
export function acquireDeploymentLock(jobId: string, targetSha: string, staleMs = 30 * 60_000): LockInfo | null {
  const p = deploymentPaths(updateCenterConfig());
  ensureDeploymentRoot(updateCenterConfig());
  const lockInfo: LockInfo = { jobId, targetSha, acquiredAt: new Date().toISOString(), pid: process.pid };
  try {
    mkdirSync(p.lockDir, { mode: 0o700 });
  } catch {
    // Exists — live or stale?
    const existing = readJsonFile<LockInfo>(join(p.lockDir, "info.json"));
    if (existing) {
      const age = Date.now() - new Date(existing.acquiredAt).getTime();
      const pidAlive =
        existing.pid != null &&
        existing.pid > 0 &&
        (() => {
          try {
            process.kill(existing.pid, 0);
            return true;
          } catch {
            return false;
          }
        })();
      if (pidAlive && age < staleMs) return null; // live lock — refuse
      // Stale (dead holder or ancient) — reclaim.
      try {
        rmSync(p.lockDir, { recursive: true, force: true });
        mkdirSync(p.lockDir, { mode: 0o700 });
      } catch {
        return null; // cannot reclaim — refuse (fail-closed)
      }
    } else {
      // No info.json — a crashed creator or manual artifact. Age-check the dir.
      try {
        const st = statSync(p.lockDir);
        if (Date.now() - st.mtimeMs < staleMs) return null;
        rmSync(p.lockDir, { recursive: true, force: true });
        mkdirSync(p.lockDir, { mode: 0o700 });
      } catch {
        return null;
      }
    }
  }
  try {
    writeFileSync(join(p.lockDir, "info.json"), JSON.stringify(lockInfo, null, 2), { mode: 0o600 });
    return lockInfo;
  } catch {
    return null;
  }
}

export function releaseDeploymentLock(): void {
  const p = deploymentPaths(updateCenterConfig());
  try {
    rmSync(p.lockDir, { recursive: true, force: true });
  } catch {
    /* already gone */
  }
}

export function readLock(): LockInfo | null {
  const p = deploymentPaths(updateCenterConfig());
  if (!existsSync(p.lockDir)) return null;
  return readJsonFile<LockInfo>(join(p.lockDir, "info.json"));
}

/* ------------------------------------------------------- state → API DTO */

/** Internal state → public API shape (adds the sanitized log tail). */
export function toApiJobState(s: DeploymentState, logTail: string[]): UpdateJobState {
  return {
    jobId: s.jobId,
    status: s.status,
    stages: s.stages,
    targetSha: s.targetSha,
    targetShortSha: s.targetSha.slice(0, 7),
    previousSha: s.previousSha,
    installedSha: s.installedSha,
    commits: s.commits,
    startedAt: s.startedAt,
    updatedAt: s.updatedAt,
    completedAt: s.completedAt,
    durationMs: durationOf(s),
    failureStage: s.failureStage,
    failureReason: s.failureReason,
    rollback: s.rollback,
    verification: s.verification,
    safeMode: s.safeMode,
    acknowledgedAt: s.acknowledgedAt,
    logTail,
  };
}
