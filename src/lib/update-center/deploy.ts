/**
 * update-center/deploy.ts — deployment job creation (the ONLY mutating piece
 * that runs inside the Next.js process) + sanitized log access.
 *
 * Division of responsibility (task §4-C):
 *   • The API route validates auth/RBAC/shape, pins the approved SHA, takes
 *     the single-flight lock, persists initial state, and spawns the
 *     DETACHED runner (scripts/system-update.sh → bun
 *     scripts/update-deploy-runner.ts) via setsid — the runner survives the
 *     app process and owns every subsequent mutation.
 *   • The HTTP request returns 202 immediately with the job id.
 *
 * The log reader exposes ONLY the authorized job's own log file (job ids are
 * server-generated `[a-z0-9-]`; no client-controlled paths ever reach the
 * filesystem) and sanitizes lines before they leave the server (secret-ish
 * patterns + absolute paths redacted).
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { deploymentPaths, PROJECT_ROOT, updateCenterConfig } from "./config";
import {
  acquireDeploymentLock,
  DeploymentState,
  freshStages,
  isTerminal,
  readDeploymentState,
  readLock,
  releaseDeploymentLock,
  writeDeploymentState,
} from "./state";
import { changelogSnapshot, UpdateValidationError, validateTargetSha } from "./github";
import { effectiveSafeMode } from "./mode";
import { linkHoldToJob } from "./dev-server";
import { linkServiceHoldsToJob } from "./service-holds";

const JOB_ID_RE = /^job-[a-z0-9-]+$/;

export function newJobId(): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `job-${Date.now().toString(36)}-${rand}`;
}

export class DeployError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export interface CreatedJob {
  jobId: string;
  targetSha: string;
}

/**
 * Validate + create + launch a deployment job for the EXACT reviewed SHA.
 * Throws DeployError on every refusal path (never spawns anything then).
 */
export function createDeploymentJob(inputSha: string, approvedBy: string): CreatedJob {

  // 1. Shape + repo + branch validation (fetches on demand — read-only).
  let resolved: { fullSha: string; latestSha: string; runningSha: string | null };
  try {
    resolved = validateTargetSha(inputSha);
  } catch (e) {
    if (e instanceof UpdateValidationError) {
      throw new DeployError(e.code === "ALREADY_UP_TO_DATE" ? 400 : e.code === "SHA_NOT_FOUND" || e.code === "INVALID_SHA" ? 400 : 409, e.code, e.message);
    }
    throw new DeployError(502, "GITHUB_UNAVAILABLE", e instanceof Error ? e.message.slice(0, 300) : "git fetch failed");
  }

  // 2. No concurrent deployments — lock + state check (double-click safe).
  const activeState = readDeploymentState();
  if (activeState && !isTerminal(activeState.status)) {
    throw new DeployError(409, "DEPLOYMENT_ACTIVE", `Deployment ${activeState.jobId} is already running (stage: ${currentStageLabel(activeState)})`);
  }
  const lock = readLock();
  if (lock) {
    throw new DeployError(409, "DEPLOYMENT_LOCK_HELD", `A deployment lock is held by job ${lock.jobId}`);
  }

  const jobId = newJobId();
  const acquired = acquireDeploymentLock(jobId, resolved.fullSha);
  if (!acquired) {
    throw new DeployError(409, "DEPLOYMENT_LOCK_HELD", "Could not acquire the deployment lock — another deployment may have just started");
  }

  // The pipeline mode is FROZEN per job at creation time: recorded in the
  // job state AND injected into the runner's spawn env (UPDATE_CENTER_SAFE_MODE)
  // so a UI toggle mid-flight can never change what this job does. The runner
  // reads its own config from the injected env — no runtime re-read.
  const safeMode = effectiveSafeMode();

  // CONNECTION SNAPSHOT (GitHub Connection Manager, 2026-12-15 — spec §8.3/4):
  // the repository/branch/credential this job was approved against, frozen at
  // creation. The runner's spawn env carries the GITHUB_* keys so its own
  // updateCenterConfig() resolves EXACTLY this connection (a connection change
  // mid-flight can never retarget a running deployment), and the job state +
  // history entry record it so future connection changes never rewrite what a
  // historical deployment was.
  const cfg = updateCenterConfig();
  const connectionSnapshot = { repoOwner: cfg.repoOwner, repoName: cfg.repoName, branch: cfg.branch };

  // 3. Persist initial state with the FROZEN changelog snapshot.
  const commits = changelogSnapshot(resolved.runningSha, resolved.fullSha);
  const state: DeploymentState = {
    jobId,
    status: "preparing",
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    completedAt: null,
    targetSha: resolved.fullSha,
    previousSha: resolved.runningSha,
    installedSha: null,
    commits,
    stages: freshStages(),
    failureStage: null,
    failureReason: null,
    rollback: { status: "none", startedAt: null, completedAt: null, restoredSha: null, lastStep: null },
    verification: null,
    safeMode,
    acknowledgedAt: null,
    releaseDir: null,
    previousReleaseDir: null,
    approvedBy,
    repoOwner: connectionSnapshot.repoOwner,
    repoName: connectionSnapshot.repoName,
    branch: connectionSnapshot.branch,
  };
  try {
    writeDeploymentState(state);
  } catch (e) {
    releaseDeploymentLock();
    throw new DeployError(500, "STATE_WRITE_FAILED", e instanceof Error ? e.message.slice(0, 200) : "could not persist deployment state");
  }

  // Link this job onto ACTIVE holds (dev server + pausable aux services) so
  // the UI can show "held for job-…" and the runner's terminal outcome
  // releases them.
  try {
    linkHoldToJob(jobId);
  } catch {
    /* best-effort — the runner re-links at outcome time */
  }
  try {
    linkServiceHoldsToJob(jobId);
  } catch {
    /* best-effort — the runner re-links at outcome time */
  }

  // 4. Detached runner (setsid + ignore stdio + unref): survives app restart.
  const runnerScript = join(PROJECT_ROOT, "scripts", "system-update.sh");
  if (!existsSync(runnerScript)) {
    releaseDeploymentLock();
    throw new DeployError(500, "RUNNER_MISSING", "scripts/system-update.sh not found in the project checkout");
  }
  try {
    const child = spawn("bash", [runnerScript, jobId], {
      cwd: PROJECT_ROOT,
      detached: true,
      stdio: "ignore",
      env: {
        ...process.env,
        NMF_PROJECT_ROOT: PROJECT_ROOT,
        // Frozen-at-approval pipeline posture (explicit "0"/"1" — beats any
        // value the Next server process happened to inherit from .env).
        UPDATE_CENTER_SAFE_MODE: safeMode ? "1" : "0",
        // FROZEN connection snapshot (GitHub Connection Manager §8): the
        // runner fetches from the SAME repository/branch/credential approved
        // here — even if an admin activates a different connection while
        // this job runs. GITHUB_REMOTE_URL embeds the credential (never
        // logged; the runner redacts URLs before any log line).
        GITHUB_REPO_OWNER: connectionSnapshot.repoOwner,
        GITHUB_REPO_NAME: connectionSnapshot.repoName,
        GITHUB_BRANCH: connectionSnapshot.branch,
        ...(cfg.githubToken ? { GITHUB_TOKEN: cfg.githubToken } : {}),
        GITHUB_REMOTE_URL: cfg.remoteUrl,
      },
    });
    child.unref();
  } catch (e) {
    releaseDeploymentLock();
    throw new DeployError(500, "RUNNER_SPAWN_FAILED", e instanceof Error ? e.message.slice(0, 200) : "failed to spawn the deployment runner");
  }

  return { jobId, targetSha: resolved.fullSha };
}

function currentStageLabel(s: DeploymentState): string {
  const active = s.stages.find((st) => st.status === "in_progress") ?? s.stages.find((st) => st.status === "pending");
  return active?.label ?? "starting";
}

/* ----------------------------------------------------------------- logs */

/** Patterns scrubbed from deployment logs before they reach the API. */
function sanitizeLogLine(line: string): string {
  return line
    // credential-bearing URLs
    .replace(/x-access-token:[^@\s]+/gi, "x-access-token:***")
    .replace(/https:\/\/[^@\s\/]+@github\.com[^\s]*/gi, "https://***@github.com/…")
    .replace(/ghp_[A-Za-z0-9]{20,}/g, "ghp_***")
    .replace(/github_pat_[A-Za-z0-9_]{20,}/g, "github_pat_***")
    // generic KEY=VALUE secrets for common env names
    .replace(/\b((?:PASSWORD|SECRET|TOKEN|KEY|URL)_?[A-Z0-9_]*)\s*=\s*\S+/g, "$1=***")
    // absolute home paths → ~ (no filesystem layout disclosure)
    .replace(/\/home\/[a-z-]+\/[^\s]*/g, (m) => m.replace(/^\/home\/[a-z-]+/, "~"));
}

/** Read a job's sanitized log. Only server-generated job ids are accepted —
 *  there is NO client-controlled path anywhere in this read. */
export function readJobLog(jobId: string, maxLines: number, byteCap = 256 * 1024): { lines: string[]; truncated: boolean } | null {
  if (!JOB_ID_RE.test(jobId)) return null;
  const p = deploymentPaths(updateCenterConfig());
  const file = p.logFile(jobId);
  if (!existsSync(file)) return null;
  try {
    let raw = readFileSync(file, "utf8");
    let truncated = false;
    if (Buffer.byteLength(raw) > byteCap) {
      raw = raw.slice(-byteCap);
      truncated = true;
    }
    const lines = raw.split("\n").filter((l) => l.trim() !== "");
    if (lines.length > maxLines) {
      truncated = true;
      return { lines: lines.slice(-maxLines).map(sanitizeLogLine), truncated };
    }
    return { lines: lines.map(sanitizeLogLine), truncated };
  } catch {
    return null;
  }
}
