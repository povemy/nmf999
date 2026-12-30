/**
 * update-center/config.ts — environment + path configuration for the Admin
 * Update Center (production update pipeline).
 *
 * EVERY value has a safe default so the module works in the dev sandbox
 * WITHOUT any new .env entries (the task forbids silently adding env vars).
 * A real VPS deployment overrides via env — see
 * docs/ADMIN_UPDATE_CENTER_SERVER_GITHUB_SETUP.md §E.
 *
 * Security invariants:
 *   • NEVER log remote URLs or tokens (the origin remote embeds a PAT in
 *     this sandbox; the mirror clone carries it inside .git/config with
 *     0600 perms and is never printed).
 *   • The deployment root lives OUTSIDE the project tree. NOTE (2026-12-13):
 *     this does NOT make it survive platform reboots — the sandbox restore
 *     wipes everything outside the project checkout, INCLUDING this root
 *     (observed 07:40 UTC reboot → empty root at 07:43). Anything that must
 *     outlive a reboot (deployment HISTORY, audit rows) therefore lives in
 *     the remote database — see durable-history.ts + UpdateDeployment.
 *     The root only holds reboot-tolerant working state (mirror, releases,
 *     logs) that the pipeline can rebuild on demand.
 */
import { existsSync, mkdirSync } from "node:fs";
import { execSync } from "node:child_process";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

/**
 * Nearest ancestor of `start` (inclusive) that is a git checkout — a `.git`
 * entry (directory, or a file for worktrees/submodules). The standalone
 * production build copies `prisma/` and `package.json` but never `.git`, so
 * `.git` is the one marker that distinguishes the real checkout from the
 * build output. Returns null when no ancestor qualifies.
 */
export function findGitCheckoutUp(start: string): string | null {
  let dir = resolve(start);
  for (;;) {
    if (existsSync(join(dir, ".git"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * Project root (the git checkout). Resolution order:
 *   1. NMF_PROJECT_ROOT env (explicit — set by the deployment runner on a
 *      VPS where the app process runs from a release directory, not the
 *      checkout)
 *   2. import.meta.dirname chain (works under `bun scripts/…` and Next dev;
 *      undefined under the standalone production build → falls through)
 *   3. nearest git checkout above process.cwd() — `node .next/standalone/
 *      server.js` runs with cwd INSIDE the checkout, so walking up finds it
 *   4. process.cwd() itself (unknown layout — never a machine-specific path)
 *
 * PORTABILITY (2026-12-29): steps 3–4 replace the former literal fallback
 * "/home/z/my-project", which only existed on the original dev sandbox. On a
 * Mac or VPS it made every derived path point at a non-existent directory
 * (update check: "ENOENT: mkdir '/home/z/.nomofee-deployments/repository'").
 */
function resolveProjectRoot(): string {
  const fromEnv = process.env.NMF_PROJECT_ROOT;
  if (fromEnv && fromEnv.trim() !== "") return resolve(fromEnv.trim());
  try {
    const dir = (import.meta as unknown as { dirname?: string }).dirname;
    if (dir) return join(dir, "..", "..", "..");
  } catch {
    /* standalone production build — no import.meta.dirname */
  }
  // TURBOPACK TRACE OPT-OUT (2026-12-30, Mac `bun run build:preview` failure
  // "TurbopackInternalError … Symlink venv/bin/python could not be resolved"):
  // a bare-root `resolve()` makes Turbopack treat the WHOLE checkout as a
  // build asset ("Dynamic filesystem access causes tracing of the whole
  // project"). That trace walks every entry in the checkout and fails the
  // build on any symlink it cannot resolve inside the project root — e.g. a
  // Python virtualenv created at <checkout>/venv, whose `bin/python` points at
  // the interpreter outside the repo. `/* turbopackIgnore: true */` is
  // Turbopack's documented opt-out for the highlighted call. Runtime
  // behaviour is unchanged (these are comments); the deployment root, the
  // runner scripts and the state files are all resolved at runtime, never
  // bundled. Keep `next build` free of the "tracing of the whole project"
  // warning: a stray directory in a local checkout must never break a build.
  return findGitCheckoutUp(process.cwd()) ?? resolve(/* turbopackIgnore: true */ process.cwd());
}

export const PROJECT_ROOT = resolve(/* turbopackIgnore: true */ resolveProjectRoot());

function envStr(key: string, fallback: string): string {
  const v = process.env[key];
  return v && v.trim() !== "" ? v.trim() : fallback;
}

function envInt(key: string, fallback: number, min: number, max: number): number {
  const n = Number(process.env[key]);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

/** Parse owner/name out of a git remote URL (https or ssh forms). Never throws. */
export function parseGitRemoteUrl(url: string): { owner: string; name: string } | null {
  const m = url.match(/github\.com[/:]([^/]+)\/([^/.#?]+?)(?:\.git)?(?:[?#].*)?$/i);
  if (!m) return null;
  return { owner: m[1], name: m[2] };
}

/** The first github.com remote URL of the project checkout (MUST be redacted
 *  before any logging — may embed a PAT in this sandbox). null when absent. */
function originGithubUrl(): string | null {
  try {
    const out = execSync("git remote get-url origin", { cwd: PROJECT_ROOT, encoding: "utf8", timeout: 5000 }).trim();
    return out.includes("github.com") ? out : null;
  } catch {
    return null;
  }
}

export interface UpdateCenterConfig {
  /** GitHub repository coordinates (env-overridable; derived from origin). */
  repoOwner: string;
  repoName: string;
  branch: string;
  /** Optional read-only token for HTTPS fetch (private repos / rate limits). */
  githubToken: string | null;
  /**
   * Clone URL for the deployment mirror. Priority:
   *   1. GITHUB_REMOTE_URL (explicit — e.g. git@github.com:owner/repo.git
   *      with a read-only deploy key on a real VPS)
   *   2. https://x-access-token:<GITHUB_TOKEN>@github.com/owner/repo.git
   *      (token path)
   *   3. the checkout's own origin URL (sandbox — works, never logged)
   *   4. https://github.com/owner/repo.git (public repo, no auth)
   */
  remoteUrl: string;
  /** Root holding repository/, releases/, current, shared/, state/, logs/. */
  deploymentRoot: string;
  /** Health verification loop. */
  healthTimeoutMs: number;
  healthIntervalMs: number;
  /** How many releases to retain on disk (never deletes current/previous). */
  releaseRetention: number;
  /**
   * SAFE MODE (default ON): the pipeline runs FOR REAL through the build
   * stage in an isolated release directory, but activation + service
   * restarts + rollback restarts are SIMULATED (recorded in state, marked
   * simulated, no live mutation). Designed for drills/staging; a real VPS
   * sets UPDATE_CENTER_SAFE_MODE=0 after configuring the restart adapter.
   */
  safeMode: boolean;
  /**
   * Restart adapter: "simulate" (safe mode), "preview-supervisor" (this
   * sandbox's real stack: scripts/preview-supervisor.sh + start-preview.ts),
   * "systemd" or "pm2" (VPS — unit/process names come from env lists).
   */
  restartAdapter: "simulate" | "preview-supervisor" | "systemd" | "pm2";
  /** systemd units / pm2 process names for the real adapters (comma lists). */
  systemdUnits: string[];
  pm2Processes: string[];
  /** TEST-ONLY failure injection (selftest): one of the stage ids or "rollback". */
  simulateFailure: string | null;
  /** Require the dev server (:3002) to be OFFLINE for health verification
   *  (production posture — default true). Set UPDATE_VERIFY_DEV_OFFLINE=0 on
   *  a box that legitimately runs a dev instance alongside production (the
   *  dev sandbox selftest does; production must keep the strict default). */
  verifyDevOffline: boolean;
}

let cached: UpdateCenterConfig | null = null;

/* ------------------------------------------------------------ GITHUB
 * CONNECTION MANAGER OVERRIDE (2026-12-15 — "GitHub Connection" tab).
 *
 * updateCenterConfig() stays SYNCHRONOUS (github.ts/deploy.ts/runner call
 * it deep inside sync code paths), but the Admin-managed connection lives
 * in the DATABASE. The reconciliation point: every operation boundary that
 * matters (update CHECK, INSTALL spawn, connection test/save) first awaits
 * syncActiveConnectionIntoConfig() (lib/update-center/github-connection)
 * which resolves the DB row and installs THIS override. Env/origin remain
 * the fallback — no row installed = the previous working connection keeps
 * serving, exactly the preservation contract the feature spec demands. */
export interface ConnectionOverride {
  repoOwner: string;
  repoName: string;
  branch: string;
  githubToken: string | null;
  remoteUrl: string;
}

let connectionOverride: ConnectionOverride | null = null;

/** Install (or clear) the DB-managed active connection as the config
 *  override and drop the memoized env config so the next updateCenterConfig()
 *  rebuilds from env + override. Called ONLY by github-connection.ts. */
export function setConnectionOverride(o: ConnectionOverride | null): void {
  connectionOverride = o;
  cached = null;
}

/** Read access for diagnostics (never the token). */
export function getConnectionOverride(): ConnectionOverride | null {
  return connectionOverride;
}

export function updateCenterConfig(): UpdateCenterConfig {
  if (cached) return cached;
  const origin = originGithubUrl();
  const parsed = origin ? parseGitRemoteUrl(origin) : null;

  let repoOwner = envStr("GITHUB_REPO_OWNER", parsed?.owner ?? "povemy");
  let repoName = envStr("GITHUB_REPO_NAME", parsed?.name ?? "nmf999");
  let branch = envStr("GITHUB_BRANCH", "main");
  let githubToken = envStr("GITHUB_TOKEN", "") || null;

  let remoteUrl = envStr("GITHUB_REMOTE_URL", "");
  if (!remoteUrl) {
    if (githubToken) {
      remoteUrl = `https://x-access-token:${githubToken}@github.com/${repoOwner}/${repoName}.git`;
    } else if (origin) {
      remoteUrl = origin;
    } else {
      remoteUrl = `https://github.com/${repoOwner}/${repoName}.git`;
    }
  }

  // DB-managed active connection OVERRIDES env/origin on every field it
  // carries (repo coordinates, branch, token, remote URL). The override is
  // installed only after a tested Save & Activate — env stays the fallback.
  if (connectionOverride) {
    repoOwner = connectionOverride.repoOwner;
    repoName = connectionOverride.repoName;
    branch = connectionOverride.branch;
    githubToken = connectionOverride.githubToken;
    remoteUrl = connectionOverride.remoteUrl;
  }

  // RESOLVE() IS LOAD-BEARING: the default join(project, "..", root) contains
  // a ".." segment, and every child path (release dirs → build cwd) inherits
  // it. Turbopack's "distDirRoot must stay inside the project root" check
  // compares normalized vs unnormalized prefixes and PANICS on ".." paths —
  // observed 2026-12-08: the first UI drill (default root) failed its release
  // build with exactly that panic while the identical code built cleanly in
  // the selftest's already-clean /tmp roots. Normalizing here (and in
  // scripts/system-update.sh) makes every derived path lexically clean.
  // Default root: NEXT TO the checkout (never inside it, so rebuilds and
  // release switches cannot wipe it). Readers that must agree on this default
  // (scripts/ensure-mini-services.ts, mini-services/expiry-scheduler service
  // holds) derive it the same way from their own project root. When the
  // project root could not be identified as a checkout, fall back to the
  // user's home directory — a real, writable location on macOS/Linux — instead
  // of deriving from an arbitrary cwd.
  const rootIsCheckout = existsSync(join(PROJECT_ROOT, ".git"));
  const defaultDeploymentRoot = rootIsCheckout
    ? join(PROJECT_ROOT, "..", ".nomofee-deployments")
    : join(homedir(), ".nomofee-deployments");
  const deploymentRoot = resolve(envStr("DEPLOYMENT_ROOT", defaultDeploymentRoot));

  const rawAdapter = envStr("UPDATE_RESTART_ADAPTER", "");
  const safeMode = envStr("UPDATE_CENTER_SAFE_MODE", "1") !== "0";
  // SANDBOX-AWARE ADAPTER DEFAULT (2026-12-30, live Mac deploy incident):
  // live mode (safe mode off) with no explicit adapter used to fall back to
  // "preview-supervisor" — the z.ai sandbox's preview-stack tooling
  // (preview:stop / preview:start, /proc pid checks). Run off-sandbox (a
  // local Mac) that "restart" spawned a stray production-mode server onto
  // :3000 beside the dev tier (the operator's next `bun run dev` then hit
  // EADDRINUSE), while stopping nothing that mattered. Off-sandbox the
  // fallback is now "simulate" with a loud one-time warning — a real server
  // must configure its own adapter (systemd / pm2); the sandbox keeps the
  // preview-supervisor default unchanged.
  const sandboxHost =
    process.env.SM_PREVIEW_STACK === "1"
      ? true
      : process.env.SM_PREVIEW_STACK === "0"
        ? false
        : ["ZCODE_SESSION_ID", "ZCODE_EXECPATH", "ZCODE_PROJECT_DIR", "ZAI_TASK", "ZAI_CHAT_KEY"].some((k) => !!process.env[k]);
  const restartAdapter: UpdateCenterConfig["restartAdapter"] =
    rawAdapter === "systemd" ? "systemd"
    : rawAdapter === "pm2" ? "pm2"
    : rawAdapter === "preview-supervisor" ? "preview-supervisor"
    : safeMode ? "simulate"
    : sandboxHost ? "preview-supervisor"
    : "simulate";
  if (restartAdapter === "simulate" && !safeMode && !rawAdapter) {
    console.warn(
      "[update-center] UPDATE_CENTER_SAFE_MODE=0 without UPDATE_RESTART_ADAPTER on a non-sandbox host — service restarts will be SIMULATED. Set UPDATE_RESTART_ADAPTER=systemd (+ UPDATE_SYSTEMD_UNITS) or pm2 (+ UPDATE_PM2_PROCESSES) for real restarts.",
    );
  }

  cached = {
    repoOwner,
    repoName,
    branch,
    githubToken,
    remoteUrl,
    deploymentRoot,
    healthTimeoutMs: envInt("UPDATE_HEALTH_TIMEOUT_MS", 180_000, 15_000, 900_000),
    healthIntervalMs: envInt("UPDATE_HEALTH_INTERVAL_MS", 5_000, 1_000, 60_000),
    releaseRetention: envInt("UPDATE_RELEASE_RETENTION", 5, 2, 20),
    safeMode,
    restartAdapter,
    systemdUnits: envStr("UPDATE_SYSTEMD_UNITS", "").split(",").map((s) => s.trim()).filter(Boolean),
    pm2Processes: envStr("UPDATE_PM2_PROCESSES", "").split(",").map((s) => s.trim()).filter(Boolean),
    simulateFailure: envStr("UPDATE_SIMULATE_FAILURE", "") || null,
    verifyDevOffline: envStr("UPDATE_VERIFY_DEV_OFFLINE", "1") !== "0",
  };
  return cached;
}

/** Layout helper — all deployment-root paths in one place. */
export function deploymentPaths(cfg: UpdateCenterConfig) {
  const root = cfg.deploymentRoot;
  return {
    root,
    repository: join(root, "repository"),
    releases: join(root, "releases"),
    current: join(root, "current"),
    shared: join(root, "shared"),
    sharedEnv: join(root, "shared", "environment"),
    state: join(root, "state"),
    stateFile: join(root, "state", "update-state.json"),
    historyFile: join(root, "state", "update-history.json"),
    /** Dev-server hold: WHY :3002 was deliberately stopped and when the
     *  deployment outcome released the hold (read by scripts/dev-supervisor.sh
     *  every probe cycle — keep the JSON flat and grep-friendly). */
    devServerHoldFile: join(root, "state", "dev-server-hold.json"),
    /** Pausable auxiliary-service holds (chat :3003 / scheduler :3005) — the
     *  same headroom contract, read by scripts/ensure-mini-services.ts and the
     *  scheduler's chat-hub supervisor before any heal/respawn. */
    serviceHoldsFile: join(root, "state", "service-holds.json"),
    activeReleaseFile: join(root, "state", "active-release.json"),
    lockDir: join(root, "state", "deployment.lock"),
    backups: join(root, "state", "deployment-backups"),
    logs: join(root, "logs"),
    logFile: (jobId: string) => join(root, "logs", `${jobId}.log`),
  };
}

/** Ensure the deployment-root skeleton exists (idempotent). */
export function ensureDeploymentRoot(cfg: UpdateCenterConfig): void {
  const p = deploymentPaths(cfg);
  for (const dir of [p.repository, p.releases, p.sharedEnv, p.state, p.backups, p.logs]) {
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
  }
}

/** Redact credential material from any URL before it may be logged. */
export function redactUrl(url: string): string {
  return url
    .replace(/x-access-token:[^@]+@/gi, "x-access-token:***@")
    .replace(/https:\/\/[^@/]+@github\.com/gi, "https://***@github.com")
    .replace(/(\/\/)[^@/]+@/g, "$1***@");
}

/** Extract ONLY the credential segment of a credential-bearing remote URL
 *  (https://user:token@github.com/… or https://x-access-token:token@…).
 *  Pure string plumbing for the connection manager's env/origin fallback —
 *  the returned value is never logged. Returns null for credential-free
 *  URLs (public https or ssh forms). */
export function credentialFromRemoteUrl(url: string): string | null {
  const m = url.match(/^https:\/\/([^:@/]+):([^@]+)@github\.com/i);
  if (!m) return null;
  // "x-access-token:<pat>" basic-auth carries the token in the password
  // slot; user:pass origins (e.g. povemy:<pat>) likewise.
  return m[2] ?? null;
}
