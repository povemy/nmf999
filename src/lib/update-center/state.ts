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
} from "../types/api-contract";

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
  /** CONNECTION SNAPSHOT (GitHub Connection Manager, 2026-12-15): the
   *  repository/branch the job was approved against, frozen at creation —
   *  future connection changes never rewrite a historical deployment record
   *  (feature spec §8.4/5). */
  repoOwner?: string | null;
  repoName?: string | null;
  branch?: string | null;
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
    repoOwner: s.repoOwner ?? undefined,
    repoName: s.repoName ?? undefined,
    branch: s.branch ?? undefined,
  };
}

/* ------------------------------------------------- durable DB history row */
// 2026-12-13 fix ("Deployment history always empty after server re-run"):
// the history FILE lives outside the project tree and is wiped by every
// platform reboot, so terminal outcomes are ALSO upserted into the remote
// UpdateDeployment table (survives reboots). The pure mapping below is
// shared by the app (lib/update-center/durable-history.ts) AND the detached
// runner (scripts/update-deploy-runner.ts), which cannot import @/lib/db —
// keeping both writers byte-identical.

export interface UpdateDeploymentRow {
  jobId: string;
  status: string;
  targetSha: string;
  previousSha: string | null;
  installedSha: string | null;
  startedAt: Date | null;
  completedAt: Date | null;
  durationMs: number | null;
  failureStage: string | null;
  failureReason: string | null;
  rollbackStatus: string;
  restoredSha: string | null;
  commitCount: number;
  safeMode: boolean;
  acknowledgedAt: Date | null;
  entryJson: string;
  source: string;
}

function toDbDate(iso: string | null | undefined): Date | null {
  if (!iso || typeof iso !== "string") return null;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** History entry → UpdateDeployment DB row (pure; no DB imports). */
export function historyEntryToDbRow(entry: UpdateHistoryEntry, source: string): UpdateDeploymentRow {
  return {
    jobId: entry.jobId,
    status: entry.status,
    targetSha: entry.targetSha,
    previousSha: entry.previousSha ?? null,
    installedSha: entry.installedSha ?? null,
    startedAt: toDbDate(entry.startedAt),
    completedAt: toDbDate(entry.completedAt),
    durationMs:
      typeof entry.durationMs === "number" && Number.isFinite(entry.durationMs)
        ? Math.max(0, Math.floor(entry.durationMs))
        : null,
    failureStage: entry.failureStage ?? null,
    failureReason: entry.failureReason ?? null,
    rollbackStatus: entry.rollbackStatus ?? "none",
    restoredSha: entry.restoredSha ?? null,
    commitCount: Number.isFinite(entry.commitCount) ? Math.max(0, Math.floor(entry.commitCount)) : 0,
    safeMode: entry.safeMode === true,
    acknowledgedAt: toDbDate(entry.acknowledgedAt),
    entryJson: JSON.stringify(entry),
    source,
  };
}

/** Upsert payload for a history row (create = full row; update = everything
 *  except the immutable jobId/createdAt). Shared shape for both writers. */
export function historyRowUpsertPayload(row: UpdateDeploymentRow): {
  where: { jobId: string };
  create: UpdateDeploymentRow;
  update: Record<string, unknown>;
} {
  return {
    where: { jobId: row.jobId },
    create: row,
    update: {
      status: row.status,
      installedSha: row.installedSha ?? undefined,
      startedAt: row.startedAt ?? undefined,
      completedAt: row.completedAt ?? undefined,
      durationMs: row.durationMs ?? undefined,
      failureStage: row.failureStage ?? undefined,
      failureReason: row.failureReason ?? undefined,
      rollbackStatus: row.rollbackStatus,
      restoredSha: row.restoredSha ?? undefined,
      commitCount: row.commitCount,
      safeMode: row.safeMode,
      acknowledgedAt: row.acknowledgedAt ?? undefined,
      entryJson: row.entryJson,
      source: row.source,
    },
  };
}

/* ----------------------------------------------- stalled-deployment reaper */
// 2026-12-30 fix ("Deployment in progress — preparing" banner wedged forever
// on a Mac): the install API spawns scripts/system-update.sh, which detaches
// the runner. If the wrapper dies BEFORE the runner starts (the observed
// case: `exec: setsid: not found` — a util-linux-only binary absent on
// macOS, fixed in the same pass), the job state stays non-terminal forever,
// every new install is refused with 409 DEPLOYMENT_ACTIVE, and the UI's
// progress banner has no exit. The reaper closes that hole: no runner
// progress for long enough → the job is force-failed, the lock released,
// the banner converts to the normal failure flow.

/** A non-terminal job whose state has not advanced in this long is surfaced
 *  to the UI as "appears stalled" (warning + manual reset button). */
export const DEPLOYMENT_STALLED_FLAG_MS = 5 * 60_000;

/** A non-terminal job whose state has not advanced in this long is force-
 *  failed automatically. The runner writes state at EVERY stage transition
 *  (9 stages; the longest silent one is the release build — minutes, not
 *  quarters of an hour), so a healthy deployment can never look this quiet. */
export const DEPLOYMENT_STALE_MS = 15 * 60_000;

/** Milliseconds a non-terminal state has shown no progress (0 = fresh). */
export function deploymentStalledFor(state: DeploymentState, now = Date.now()): number {
  if (isTerminal(state.status)) return 0;
  const last = state.updatedAt ?? state.startedAt;
  if (!last) return Number.POSITIVE_INFINITY;
  const t = new Date(last).getTime();
  return Number.isFinite(t) ? now - t : Number.POSITIVE_INFINITY;
}

/** First stage still in progress (null when none). */
function runningStageId(s: DeploymentState): UpdateStageId | null {
  return s.stages.find((st) => st.status === "in_progress")?.id ?? null;
}

/** Force-fail a non-terminal deployment (auto-reap or manual reset): flips
 *  the state to failed with an explicit reason, records it in history, and
 *  releases the deployment lock when it belongs to this job. DB persistence
 *  is the caller's concern (persistDeploymentEntry). Returns the failed
 *  state; never throws on write problems (the state file is the UI
 *  authority — a history-append failure must not skip the status flip). */
export function forceFailDeployment(state: DeploymentState, reason: string): DeploymentState {
  const failed: DeploymentState = {
    ...state,
    status: "failed",
    completedAt: new Date().toISOString(),
    failureStage: state.failureStage ?? runningStageId(state) ?? "preparing",
    failureReason: reason.slice(0, 500),
  };
  try {
    writeDeploymentState(failed);
  } catch {
    /* the write failing is itself terminal-shaped — still return the state */
  }
  try {
    appendHistory(historyFromState(failed));
  } catch {
    /* history is best-effort here; the state file un-sticks the UI */
  }
  try {
    const lock = readLock();
    if (lock && lock.jobId === failed.jobId) releaseDeploymentLock();
  } catch {
    /* lock release is best-effort — it is also age-reclaimable */
  }
  return failed;
}

/** Auto-reap: a non-terminal job with no runner progress for
 *  DEPLOYMENT_STALE_MS is force-failed ("stalled"). Safe to call from any
 *  status poll — terminal states and fresh jobs are untouched. Returns the
 *  reaped state, or null when there was nothing to reap. */
export function reapStalledDeployment(): DeploymentState | null {
  let state: DeploymentState | null;
  try {
    state = readDeploymentState();
  } catch {
    return null;
  }
  if (!state || isTerminal(state.status)) return null;
  if (deploymentStalledFor(state) < DEPLOYMENT_STALE_MS) return null;
  const since = state.updatedAt ?? state.startedAt ?? "unknown";
  return forceFailDeployment(
    state,
    `stalled — no runner progress since ${since} (auto-reaped after ${Math.round(DEPLOYMENT_STALE_MS / 60_000)} min of silence; the runner never started or died — see the job log)`,
  );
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
