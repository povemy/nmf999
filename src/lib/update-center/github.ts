/**
 * update-center/github.ts — update CHECKER (read-only; never touches the
 * live application checkout).
 *
 * Architecture: a mirror clone under <deployment-root>/repository is the
 * single git source. `checkForUpdates()`:
 *   1. ensures/fetches the mirror from the configured remote (git fetch —
 *      explicitly NOT `git pull`, and never inside the project checkout),
 *   2. resolves the RUNNING commit (BUILD_GIT_SHA of the live process →
 *      active-release pointer → project git HEAD — in that order),
 *   3. compares running..origin/<branch> with rev-list (exact SHAs, counts),
 *   4. builds the pending-commit changelog with per-commit file stats via
 *      `git log --name-status` (no GitHub API — no rate limits, works with
 *      any credential type the remote uses).
 *
 * Degradation contract: ANY failure (network, auth, missing commit, bad
 * config) returns { degraded: true, updateAvailable: false } — an update is
 * never reported as available unless the comparison completed reliably.
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { deploymentPaths, ensureDeploymentRoot, PROJECT_ROOT, redactUrl, updateCenterConfig } from "./config";
import { isTerminal, readActiveRelease, readDeploymentState } from "./state";
import { effectiveSafeMode, readDeployModeOverride } from "./mode";
import type { UpdateCheckData, UpdateCommitInfo } from "../types/api-contract";

const MAX_COMMITS = 50;
const MAX_SAMPLE_FILES = 12;

/** Run git in a directory; throws with a REDACTED message on failure. */
function git(args: string[], cwd: string, timeoutMs = 60_000): string {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
      // LOG HYGIENE (2026-12-10 — "fatal: Needed a single revision" in a
      // deployment log): execFileSync's DEFAULT forwards the child's stderr
      // into THIS process's stderr. The deployment runner's stderr is the
      // operator-facing job log (system-update.sh appends 2>&1), so a
      // HANDLED probe failure — branchTip resolving refs/remotes/origin/*
      // before refs/heads/* in a --mirror clone, where the first probe
      // ALWAYS misses — leaked git's "fatal:" noise into the log while the
      // fallback silently succeeded and nothing was wrong. Explicitly
      // piping stderr keeps the message on err.stderr (consumed by the
      // redacted rethrow below) and OUT of the job log. stdin → /dev/null
      // so a credential prompt can never hang the probe.
      stdio: ["ignore", "pipe", "pipe"],
      // CREDENTIAL PROMPTS (2026-12-15 — "could not read Username for
      // 'https://github.com': No such device or address" degraded check):
      // under a server process there is no controlling TTY, so git's
      // credential prompt cannot even open /dev/tty and dies with that
      // cryptic ENXIO message the operator cannot act on. Forcing the
      // prompt OFF (plus a no-op askpass so no helper UI can ever spawn)
      // fails the fetch IMMEDIATELY with a recognizable signature, which
      // fetchMirror's auth-hint below turns into an actionable instruction.
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "/bin/true" },
    });
  } catch (e) {
    const err = e as { stderr?: string; message?: string };
    const raw = `${err.stderr?.toString() ?? ""} ${err.message ?? ""}`;
    throw new Error(`git ${args[0]} failed: ${redactUrl(raw).slice(0, 400)}`);
  }
}

/** Auth-required failure signatures (matched on the REDACTED, lowercased
 *  message — never contains credential material). GitHub deliberately
 *  answers a private-repo-you-may-not-see and a nonexistent repo with the
 *  SAME "Repository not found", so one hint covers both. Returns null for
 *  non-auth failures (network, disk, timeout…). */
const AUTH_FETCH_HINT =
  "GitHub requires authentication for this repository (it is private, or the credential was rejected). Configure or refresh the Personal Access Token in System Update Center → GitHub Connection. If a connection is already active there, the server's GITHUB_CONNECTION_ENC_KEY may be missing or rotated (the stored token cannot be decrypted) — re-saving the connection re-seals it under the current key.";

function authFailureHint(message: string): string | null {
  const m = message.toLowerCase();
  if (
    m.includes("could not read username") ||
    m.includes("terminal prompts disabled") ||
    m.includes("authentication failed") ||
    m.includes("requested url returned error: 401") ||
    m.includes("requested url returned error: 403") ||
    m.includes("http 401") ||
    m.includes("http 403") ||
    m.includes("repository not found") ||
    m.includes("not authorized")
  ) {
    return AUTH_FETCH_HINT;
  }
  return null;
}

/** Rethrow a git error with the auth hint appended when its (redacted)
 *  message carries an auth-required signature. */
function withAuthHint(e: unknown): unknown {
  if (e instanceof Error && authFailureHint(e.message)) {
    return new Error(`${e.message} — ${AUTH_FETCH_HINT}`);
  }
  return e;
}

/** Ensure the mirror clone exists (first use) — clone --mirror keeps ALL
 *  refs without a working tree (small, fetch-friendly, no checkout risk). */
function ensureMirror(): string {
  const cfg = updateCenterConfig();
  const p = deploymentPaths(cfg);
  ensureDeploymentRoot(cfg);
  if (!existsSync(join(p.repository, "config"))) {
    try {
      git(["clone", "--mirror", cfg.remoteUrl, p.repository], p.root, 300_000);
    } catch (e) {
      throw withAuthHint(e);
    }
  }
  return p.repository;
}

/** Fetch the mirror from the configured remote (origin only). */
export function fetchMirror(): void {
  const mirror = ensureMirror();
  git(["remote", "set-url", "origin", updateCenterConfig().remoteUrl], mirror, 10_000);
  try {
    git(["fetch", "--prune", "origin"], mirror, 300_000);
  } catch (e) {
    throw withAuthHint(e);
  }
}

/** Resolve a ref inside the mirror to a full 40-hex SHA, or null. */
function revParse(ref: string): string | null {
  try {
    const out = git(["rev-parse", "--verify", `${ref}^{commit}`], ensureMirror(), 15_000).trim();
    return /^[0-9a-f]{40}$/.test(out) ? out : null;
  } catch {
    return null;
  }
}

/** Resolve the configured branch's TIP inside the mirror to a full SHA.
 *
 *  REF LAYOUT NOTE (verified empirically 2026-12-07): a `--mirror` clone
 *  stores the remote's refs under their ORIGINAL names. GitHub only serves
 *  refs/heads/* + refs/tags/* — it has NO refs/remotes/origin/*. So a mirror
 *  cloned from GitHub resolves the branch ONLY as refs/heads/<branch>, and
 *  `git fetch --prune origin` DELETES a refs/remotes/origin/<branch> that a
 *  locally-seeded mirror happened to carry. Trying the tracking ref first
 *  and falling back to refs/heads/<branch> keeps BOTH layouts (and a future
 *  switch to a non-mirror clone) working. */
export function branchTip(branch: string): string | null {
  return revParse(`refs/remotes/origin/${branch}`) ?? revParse(`refs/heads/${branch}`);
}

/** True when the sha resolves to a commit inside the mirror (cheap cat-file;
 *  never throws — a missing mirror reads as "not present"). */
function shaInMirror(sha: string): boolean {
  try {
    git(["cat-file", "-e", `${sha}^{commit}`], ensureMirror(), 10_000);
    return true;
  } catch {
    return false;
  }
}

/** The commit SHA of what is ACTUALLY running in production.
 *
 *  AUDIT FIX (2026-12-09, found live): a rebase/history-rewrite orphans the
 *  SHA the build was stamped with — BUILD_GIT_SHA then points at a commit
 *  that no longer exists upstream, and every check degraded FOREVER with
 *  "running commit is not present in the configured repository history".
 *  Each source is now only trusted when the mirror actually HAS the commit;
 *  otherwise the resolution falls through to the next source (the final
 *  git-head fallback is still vetted by checkForUpdates' own cat-file gate,
 *  which keeps the "built from a foreign repository" protection intact). */
export function runningCommit(): { sha: string | null; source: UpdateCheckData["runningShaSource"] } {
  // 1. BUILD_GIT_SHA — injected by start-preview.ts / the deployment runner
  //    into the app process env at boot. Most truthful (the build itself).
  const envSha = process.env.BUILD_GIT_SHA;
  if (envSha && /^[0-9a-f]{7,40}$/i.test(envSha) && shaInMirror(envSha.toLowerCase())) {
    return { sha: envSha.toLowerCase(), source: "build-env" };
  }
  // 2. Active-release pointer (release-symlink deployments).
  //    HONESTY GUARD (2026-12-30, observed live on a Mac first-deploy): the
  //    runner writes the pointer during ACTIVATION — a deployment that then
  //    FAILS verification (and has no previous release to roll back to) leaves
  //    the pointer claiming the never-verified release, so every subsequent
  //    check reported "Production is running <failed target> — up to date".
  //    The pointer is only trusted when the most recent deployment of that
  //    exact sha SUCCEEDED (or no job state exists — a pre-pipeline pointer).
  //    A failed deploy falls through to the git-HEAD source, which on a
  //    dev-tier host is the truth (the app runs from the checkout).
  try {
    const active = readActiveRelease();
    if (active && /^[0-9a-f]{40}$/.test(active.sha) && shaInMirror(active.sha)) {
      const failedForThisSha = (() => {
        try {
          const state = readDeploymentState();
          return (
            state != null &&
            state.targetSha === active.sha &&
            // terminal non-success only — an in-flight job keeps its claim
            // (the runner is still working toward succeeded).
            isTerminal(state.status) &&
            state.status !== "succeeded"
          );
        } catch {
          return false; // unreadable state — trust the pointer as before
        }
      })();
      if (!failedForThisSha) return { sha: active.sha, source: "active-release" };
    }
  } catch {
    /* fall through */
  }
  // 3. Project checkout HEAD (dev sandbox: preview is built from the tree).
  try {
    const out = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: PROJECT_ROOT,
      encoding: "utf8",
      timeout: 10_000,
      // Same log-hygiene rationale as git() above: a caught-and-handled
      // probe failure must not print "fatal: not a git repository…" into
      // the deployment job log via inherited stderr.
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    if (/^[0-9a-f]{40}$/.test(out)) return { sha: out, source: "git-head" };
  } catch {
    /* no checkout */
  }
  return { sha: null, source: "unknown" };
}

/** Changelog rows for runningSha..targetSha (newest first), with file stats.
 *  Field separator %x00 (NUL), record separator %x1e (RS) — multi-line
 *  commit bodies parse correctly. */
function changelogBetween(mirror: string, fromSha: string, toSha: string): UpdateCommitInfo[] {
  const cfg = updateCenterConfig();
  const FIELD = "\x00";
  const REC = "\x1e";
  const log = git(
    [
      "log", "--no-color", "--no-decorate",
      `--format=%H%x00%an%x00%aI%x00%s%x00%b%x1e`,
      `${fromSha}..${toSha}`,
    ],
    mirror,
    60_000
  );

  const commits: UpdateCommitInfo[] = [];
  for (const rawEntry of log.split(REC)) {
    const entry = rawEntry.replace(/^\n+/, "");
    if (!entry.trim()) continue;
    const parts = entry.split(FIELD);
    const [sha, author, committedAt, subject, body] = parts;
    if (!sha || !/^[0-9a-f]{40}$/.test(sha.trim())) continue;
    // File stats per commit (name-status): A/M/D per path.
    let added = 0, modified = 0, deleted = 0;
    const sampleFiles: string[] = [];
    try {
      const files = git(
        ["diff-tree", "--no-commit-id", "--name-status", "-r", "--root", sha.trim()],
        mirror,
        15_000
      ).trim();
      for (const line of files.split("\n")) {
        if (!line) continue;
        const [status, ...pathParts] = line.split("\t");
        const path = pathParts.join("\t");
        if (status.startsWith("A")) added += 1;
        else if (status.startsWith("M")) modified += 1;
        else if (status.startsWith("D")) deleted += 1;
        if (sampleFiles.length < MAX_SAMPLE_FILES) sampleFiles.push(path);
      }
    } catch {
      /* stats are best-effort */
    }
    const message = body?.trim() ? `${subject}\n\n${body.trim()}` : (subject ?? "");
    commits.push({
      sha: sha.trim(),
      shortSha: sha.trim().slice(0, 7),
      message,
      author: author ?? "unknown",
      committedAt: committedAt ?? "",
      files: { added, modified, deleted },
      sampleFiles,
      url: `https://github.com/${cfg.repoOwner}/${cfg.repoName}/commit/${sha.trim()}`,
    });
    if (commits.length >= MAX_COMMITS) break;
  }
  return commits;
}

/** Full read-only update check. NEVER throws — degraded result on failure. */
export function checkForUpdates(): UpdateCheckData {
  const cfg = updateCenterConfig();
  const modeOverride = readDeployModeOverride();
  const now = new Date().toISOString();
  const base: UpdateCheckData = {
    repo: { owner: cfg.repoOwner, name: cfg.repoName, branch: cfg.branch },
    runningSha: null,
    runningShortSha: null,
    runningShaSource: "unknown",
    latestSha: null,
    latestShortSha: null,
    commitsAhead: 0,
    commitsBehind: 0,
    updateAvailable: false,
    commits: [],
    lastCheckAt: now,
    // Effective pipeline posture: UI toggle override first, then env default.
    safeMode: effectiveSafeMode(),
    modeChangedAt: modeOverride?.changedAt ?? null,
    modeChangedBy: modeOverride?.changedBy ?? null,
    degraded: false,
  };

  try {
    fetchMirror();
  } catch (e) {
    return {
      ...base,
      degraded: true,
      // 600 (not 300): the auth-failure hint appended by withAuthHint() is
      // what makes the degraded panel actionable — truncating mid-hint would
      // reproduce the cryptic-prompt problem it exists to fix.
      degradedReason: e instanceof Error ? e.message.slice(0, 600) : "git fetch failed",
    };
  }

  const running = runningCommit();
  base.runningSha = running.sha;
  base.runningShaSource = running.source;
  base.runningShortSha = running.sha ? running.sha.slice(0, 7) : null;

  const latestSha = branchTip(cfg.branch);
  if (!latestSha) {
    return { ...base, degraded: true, degradedReason: `Branch ${cfg.branch} not found after fetch` };
  }
  base.latestSha = latestSha;
  base.latestShortSha = latestSha.slice(0, 7);

  if (!running.sha) {
    // Cannot compare — but the branch head is known; report it WITHOUT
    // claiming an update is available (comparison unreliable).
    return { ...base, degraded: true, degradedReason: "Running commit could not be determined" };
  }

  try {
    const mirror = ensureMirror();
    // Is the running commit present in the mirror at all? (e.g. built from a
    // fork/legacy remote → comparison across repositories is meaningless.)
    try {
      git(["cat-file", "-e", `${running.sha}^{commit}`], mirror, 10_000);
    } catch {
      return { ...base, degraded: true, degradedReason: "Running commit is not present in the configured repository history" };
    }
    const ahead = Number(git(["rev-list", "--count", `${running.sha}..${latestSha}`], mirror, 30_000).trim());
    const behind = Number(git(["rev-list", "--count", `${latestSha}..${running.sha}`], mirror, 30_000).trim());
    base.commitsAhead = Number.isFinite(ahead) ? ahead : 0;
    base.commitsBehind = Number.isFinite(behind) ? behind : 0;
    if (base.commitsAhead > 0) {
      base.commits = changelogBetween(mirror, running.sha, latestSha);
      base.updateAvailable = true;
    }
    return base;
  } catch (e) {
    return {
      ...base,
      degraded: true,
      degradedReason: e instanceof Error ? e.message.slice(0, 600) : "commit comparison failed",
    };
  }
}

/* ----------------------------------------------- install-time validation */

export class UpdateValidationError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/**
 * Validate a client-supplied target SHA for deployment:
 *   • full or short (≥7) hex, resolvable to a full 40-hex commit,
 *   • present in the mirror (fetches on demand when missing),
 *   • on the configured branch's history (ancestor of, or equal to, the
 *     branch head — a force-pushed-away commit is REJECTED),
 *   • different from the currently running commit.
 * Returns the resolved FULL sha. Throws UpdateValidationError otherwise.
 * NOTE: a branch that simply ADVANCED since review is fine — the reviewed
 * SHA is deployed, never a silently newer one (task §3).
 */
export function validateTargetSha(input: string): { fullSha: string; latestSha: string; runningSha: string | null } {
  const cfg = updateCenterConfig();
  const trimmed = (input ?? "").trim().toLowerCase();
  if (!/^[0-9a-f]{7,40}$/.test(trimmed)) {
    throw new UpdateValidationError("INVALID_SHA", "Commit SHA must be 7-40 hexadecimal characters");
  }
  fetchMirror();
  const mirror = ensureMirror();
  const fullSha = revParse(trimmed);
  if (!fullSha) {
    throw new UpdateValidationError("SHA_NOT_FOUND", "That commit was not found in the configured repository");
  }
  const latestSha = branchTip(cfg.branch);
  if (!latestSha) {
    throw new UpdateValidationError("BRANCH_MISSING", `Branch ${cfg.branch} not found`);
  }
  // Ancestry: target must be an ancestor of (or equal to) the branch tip
  // (resolved SHA — see branchTip's ref-layout note).
  try {
    git(["merge-base", "--is-ancestor", fullSha, latestSha], mirror, 15_000);
  } catch {
    throw new UpdateValidationError(
      "TARGET_NOT_ON_BRANCH",
      `That commit is not on branch ${cfg.branch} (it may have been removed by a force push) — re-review the branch and approve a current commit`
    );
  }
  const running = runningCommit();
  if (running.sha && fullSha === running.sha) {
    throw new UpdateValidationError("ALREADY_UP_TO_DATE", "That commit is already what production is running");
  }
  return { fullSha, latestSha, runningSha: running.sha };
}

/** Changelog snapshot for install: runningSha..targetSha frozen at approval. */
export function changelogSnapshot(fromSha: string | null, toSha: string): UpdateCommitInfo[] {
  const mirror = ensureMirror();
  if (!fromSha) return [];
  try {
    git(["cat-file", "-e", `${fromSha}^{commit}`], mirror, 10_000);
    return changelogBetween(mirror, fromSha, toSha);
  } catch {
    return [];
  }
}
