/**
 * update-deploy-runner.ts — Admin Update Center deployment ORCHESTRATOR.
 * ----------------------------------------------------------------------------
 * Executed DETACHED by scripts/system-update.sh (own session via setsid —
 * survives the Next.js application restarting). Owns every mutation after
 * the API's 202: the nine deployment stages, pre-deployment backup, atomic
 * release activation, service restarts (adapter-based), health verification
 * with configurable thresholds, AUTOMATIC ROLLBACK (with rollback-failure
 * detection), retention cleanup, history + audit.
 *
 * Stage machine (task §4-D / §5):
 *   1 fetching      — mirror fetch + target SHA + branch-history re-verify
 *   2 preparing     — isolated release dir via `git archive` (never touches
 *                     the live checkout; no destructive git ops)
 *   3 dependencies  — lockfile-detected frozen install (bun/npm/pnpm/yarn)
 *   4 building      — the project's real production build, in the release
 *                     dir; failure here NEVER touches live services
 *   5 backup        — recovery-point metadata + previous release retained
 *   6 activating    — atomic `current` symlink flip (or SAFE-MODE simulation)
 *   7 restarting    — restart adapter (simulate | preview-supervisor |
 *                     systemd | pm2); never the whole machine, never :3002
 *   8 verifying     — app/chat/scheduler health + dev-offline + pointer
 *                     match + SERVED-BUNDLE fingerprint (the document on
 *                     :3000 must reference the release's static assets);
 *                     failure → rollback
 *   9 completing    — success bookkeeping only AFTER all checks pass
 *
 * Failure policy: any pre-activation failure → job failed, live untouched.
 * Any post-activation failure → automatic rollback to the previous release,
 * re-verified; rollback failure → rollback_failed (critical, manual).
 *
 * TEST HOOK: UPDATE_SIMULATE_FAILURE=<stage|rollback> injects a failure at
 * the named stage (selftest ONLY — never set in production). "rollback"
 * forces BOTH the deploy health verification AND the rollback verification
 * to fail — the only way to drill the rollback_failed path with a single
 * injection value (a healthy box otherwise verifies fine).
 */
import { spawn, execFileSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  cpSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { deploymentPaths, redactUrl, updateCenterConfig, type UpdateCenterConfig } from "../src/lib/update-center/config";
import {
  appendHistory,
  DeploymentState,
  historyEntryToDbRow,
  historyFromState,
  historyRowUpsertPayload,
  isTerminal,
  readActiveRelease,
  readDeploymentState,
  releaseDeploymentLock,
  STAGE_LABELS,
  writeActiveRelease,
  writeDeploymentState,
} from "../src/lib/update-center/state";
import type { UpdateHistoryEntry, UpdateStageId } from "../src/lib/types/api-contract";
import { branchTip, fetchMirror } from "../src/lib/update-center/github";
import { verificationSnapshot } from "../src/lib/update-center/health";
import { noteDeploymentOutcomeOnHold, stopDevServer, devPortListening } from "../src/lib/update-center/dev-server";
import {
  noteDeploymentOutcomeOnServiceHolds,
  releaseServiceHoldsForRestart,
} from "../src/lib/update-center/service-holds";

/* ------------------------------------------------------------------ utils */

const JOB_ID = process.argv[2] ?? "";
const CFG: UpdateCenterConfig = updateCenterConfig();
const PATHS = deploymentPaths(CFG);
const LOG_FILE = PATHS.logFile(JOB_ID);
const SIM_FAIL = CFG.simulateFailure;

function log(line: string): void {
  const ts = new Date().toISOString().replace("T", " ").slice(0, 19);
  appendFileSync(LOG_FILE, `[${ts} UTC] ${line}\n`);
}

function die(reason: string): never {
  log(`FATAL: ${reason}`);
  process.exit(1);
}

if (!/^job-[a-z0-9-]+$/.test(JOB_ID)) die("malformed job id (runner-side re-validation)");
try {
  mkdirSync(PATHS.logs, { recursive: true, mode: 0o700 });
} catch {
  /* best-effort */
}
log(`=== deployment runner start — job ${JOB_ID} ===`);
log(`mode: ${CFG.safeMode ? "SAFE MODE (activation/restart simulated)" : "LIVE MODE"} | adapter: ${CFG.restartAdapter} | root: ${PATHS.root}`);
try {
  chmodSync(LOG_FILE, 0o600);
} catch {
  /* best-effort */
}

/* ---------------------------------------------------- child environment */

/** PASS-THROUGH set for sanitized release-build children. Everything else
 *  the runner process inherited from the app server is dropped — a release
 *  build must NEVER depend on the web application's ambient environment
 *  (2026-12-08 drill: the build child inherited the preview server's full
 *  env and Turbopack panicked with "distDirRoot must stay inside the project
 *  root", while every reconstruction with a narrower env compiled the same
 *  commit in the same release dir — the leaked key set was the only delta).
 *  Dropped key NAMES are logged (never values) for postmortems. */
const BUILD_ENV_PASS_THROUGH = new Set([
  "PATH", "HOME", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "TERM", "TMPDIR",
  "SHELL", "USER", "LOGNAME",
  "http_proxy", "https_proxy", "no_proxy", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "CURL_CA_BUNDLE", "NODE_EXTRA_CA_CERTS",
  "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_CONFIG_HOME", "BUN_INSTALL",
]);

/** Deterministic env for a command running INSIDE a release directory
 *  (dependency install, production build): pass-through basics only, the
 *  release's own node_modules/.bin FIRST on PATH (foreign checkout .bin
 *  entries from the server's `bun run` chains are stripped so the release's
 *  toolchain always wins), PWD aligned with cwd, and bun auto-loads the
 *  release's .env for application config. */
function cleanBuildEnv(cwd: string): { env: Record<string, string>; dropped: string[] } {
  const env: Record<string, string> = {};
  const dropped: string[] = [];
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (BUILD_ENV_PASS_THROUGH.has(k)) env[k] = v;
    else dropped.push(k);
  }
  const cleanedPath = (env.PATH ?? "")
    .split(":")
    .filter((p) => p !== "" && !/node_modules\/\.bin$/.test(p))
    .join(":");
  env.PATH = [join(cwd, "node_modules", ".bin"), cleanedPath].filter(Boolean).join(":");
  env.PWD = cwd;
  return { env, dropped };
}

/** Log a sanitized-env decision once per stage (key NAMES only — values are
 *  never written). */
function logSanitizedEnv(cwd: string, stage: string): Record<string, string> {
  const { env, dropped } = cleanBuildEnv(cwd);
  log(`[${stage}] sanitized build env: kept ${Object.keys(env).length} pass-through keys, dropped ${dropped.length} inherited (${dropped.slice(0, 20).join(",")}${dropped.length > 20 ? ",…" : ""})`);
  return env;
}

/** Stream a child process; stdout+stderr append to the job log. Resolves
 *  {code} — never throws except on spawn failure. Timeout kills the child.
 *  opts.env REPLACES the inherited environment entirely (the deps/build
 *  stages pass a sanitized env; other stages keep the ambient one). */
function run(cmd: string, args: string[], opts: { cwd: string; timeoutMs: number; env?: Record<string, string> }): Promise<{ code: number | null; timedOut: boolean }> {
  return new Promise((resolve, reject) => {
    log(`$ ${redactUrl(cmd)} ${redactUrl(args.join(" "))}`);
    const out = createWriteStream(LOG_FILE, { flags: "a" });
    const child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env ?? { ...process.env }, stdio: ["ignore", "pipe", "pipe"] });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, opts.timeoutMs);
    child.stdout.pipe(out, { end: false });
    child.stderr.pipe(out, { end: false });
    child.on("error", (e) => {
      clearTimeout(timer);
      out.end();
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      out.end();
      resolve({ code, timedOut });
    });
  });
}

/* ------------------------------------------------------------- state ops */

let STATE: DeploymentState | null = null;

function loadState(): DeploymentState {
  const s = readDeploymentState();
  if (!s || s.jobId !== JOB_ID) die("job state file missing or belongs to another job");
  if (isTerminal(s.status)) die(`job already terminal (${s.status}) — refusing to re-run`);
  return s;
}

function stage(id: UpdateStageId) {
  return STATE!.stages.find((st) => st.id === id)!;
}

function stageStart(id: UpdateStageId, message: string, simulated = false): void {
  const st = stage(id);
  st.status = "in_progress";
  st.startedAt = new Date().toISOString();
  st.message = message;
  if (simulated) st.simulated = true;
  STATE!.status = "running";
  writeDeploymentState(STATE!);
  log(`--- stage ${id}: ${message}${simulated ? " [SIMULATED]" : ""}`);
}

function stageDone(id: UpdateStageId, message: string): void {
  const st = stage(id);
  st.status = "completed";
  st.completedAt = new Date().toISOString();
  st.message = message;
  writeDeploymentState(STATE!);
  log(`--- stage ${id}: completed — ${message}`);
}

async function audit(action: string, meta: Record<string, unknown>): Promise<void> {
  try {
    // Direct Prisma write (lib/api.ts pulls Next.js server imports — not
    // available in a plain bun process). Actor "system": the runner.
    const { PrismaClient } = await import("@prisma/client");
    const db = new PrismaClient();
    await db.activityLog.create({
      data: {
        actorType: "system",
        actorId: null,
        actorLabel: `update-runner:${JOB_ID}`,
        action,
        entityType: "deployment",
        entityId: JOB_ID,
        metaJson: JSON.stringify(meta),
      },
    });
    await db.$disconnect();
  } catch {
    /* audit is best-effort; the state + history files are primary */
  }
}

/** Durable deployment-history write (2026-12-13 fix): the history FILE at
 *  <deployment-root>/state/update-history.json lives outside the project
 *  tree and is WIPED by every platform reboot — which left the Admin Update
 *  Center's "Deployment History" permanently empty. The remote
 *  UpdateDeployment table survives reboots and is now the source of truth;
 *  the file remains a fast local copy. Same upsert shape as the app's
 *  lib/update-center/durable-history.ts (shared mapping in state.ts). */
async function persistHistoryToDb(entry: UpdateHistoryEntry, source: string): Promise<void> {
  try {
    const { PrismaClient } = await import("@prisma/client");
    const db = new PrismaClient();
    const payload = historyRowUpsertPayload(historyEntryToDbRow(entry, source));
    await db.updateDeployment.upsert(payload);
    await db.$disconnect();
  } catch {
    /* best-effort — file + ActivityLog remain as fallbacks */
  }
}

/** Terminal transition + history + lock release. */
async function finish(status: DeploymentState["status"], reason: string | null): Promise<never> {
  const s = STATE!;
  s.status = status;
  s.completedAt = new Date().toISOString();
  if (reason) s.failureReason = reason.slice(0, 500);
  writeDeploymentState(s);
  const terminalEntry = historyFromState(s);
  appendHistory(terminalEntry);
  // Durable copy — survives platform reboots (2026-12-13 fix).
  await persistHistoryToDb(terminalEntry, "runner");
  // Dev-server hold contract (task: "will not restart until the deployment
  // success/failed noted"): release the hold with this job's terminal
  // OUTCOME — the supervisor then restarts :3002 on its next cycle. The
  // outcome is what releases the hold, success or failure alike.
  try {
    if (noteDeploymentOutcomeOnHold(JOB_ID, status, s.targetSha.slice(0, 7))) {
      log(`dev-server hold released — deployment outcome noted (${status})`);
    }
  } catch {
    /* best-effort: a failed release just means the supervisor keeps :3002 down until a manual resume */
  }
  // Pausable aux services (chat/scheduler) hold contract: same outcome-based
  // release + immediate revival via ensure-mini-services. Covers failure
  // paths that never reach the restart stage (e.g. a build OOM) — paused
  // services must not stay down just because the deployment died early.
  try {
    const released = noteDeploymentOutcomeOnServiceHolds(JOB_ID, status, s.targetSha.slice(0, 7));
    if (released.length > 0) {
      log(`service holds released (${released.join(", ")}) — revival triggered (deployment outcome ${status})`);
    }
  } catch {
    /* best-effort — the scheduler/dev boot chain remain independent revival paths */
  }
  await audit(`system.update.${status}`, {
    jobId: JOB_ID,
    targetSha: s.targetSha,
    previousSha: s.previousSha,
    failureStage: s.failureStage,
    reason,
    rollback: s.rollback.status,
    safeMode: s.safeMode,
  });
  releaseDeploymentLock();
  log(`=== deployment ${status}${reason ? ` — ${reason}` : ""} ===`);
  process.exit(0);
}

/** Mark the CURRENT stage failed + record failure metadata. */
function failStage(id: UpdateStageId, reason: string): void {
  const st = stage(id);
  st.status = "failed";
  st.completedAt = new Date().toISOString();
  st.message = reason.slice(0, 300);
  STATE!.failureStage = id;
  STATE!.failureReason = reason.slice(0, 500);
  writeDeploymentState(STATE!);
  log(`!!! stage ${id} FAILED: ${reason}`);
}

/* ---------------------------------------------------- restart adapter */

/** Restart production services via the configured adapter. NEVER restarts
 *  the machine; NEVER starts the dev server (:3002). */
async function restartServices(simulated: boolean, phase: "deploy" | "rollback"): Promise<void> {
  // HEADROOM HOLDS (audit fix 2026-12-09): the restart moment is the
  // "deployment outcome" for paused aux services in BOTH modes — a DRILL
  // (simulated restart) must exercise the same release+revival semantics as
  // the live path. Before this fix, the recommended pause-all → drill
  // sequence could never pass verification: the simulated branch returned
  // before the hold release, so chat/scheduler stayed held while STAGE 8
  // required them healthy (guaranteed 180 s timeout → rollback). The DEV
  // hold is deliberately NOT released here in any mode — verification
  // requires :3002 OFFLINE; finish() notes the terminal outcome on it (the
  // supervisor then revives it after verification).
  try {
    const released = releaseServiceHoldsForRestart();
    if (released.length > 0) {
      log(`[restart:${phase}] service holds released (${released.join(", ")}) — reviving chat/scheduler via ensure-mini-services`);
    }
  } catch (e) {
    log(`[restart:${phase}] WARN: service-hold release failed (${e instanceof Error ? e.message : e}) — continuing`);
  }
  if (simulated || CFG.restartAdapter === "simulate") {
    const what = ["application (:3000)", "chat hub (:3003)", "scheduler (:3005)"];
    log(`[restart:${phase}] SIMULATED — would restart: ${what.join(", ")} (adapter '${CFG.restartAdapter}' configured, safe mode active)`);
    await new Promise((r) => setTimeout(r, 1200)); // let the UI see the step
    return;
  }
  if (CFG.restartAdapter === "preview-supervisor") {
    // SANDBOX real stack: preview supervisor owns :3000. The chat hub and
    // scheduler execute from the shared checkout in this environment — a
    // real VPS runs them from the release via systemd/pm2 instead. (Aux
    // holds were already released above — both modes.)
    const projectRoot = process.env.NMF_PROJECT_ROOT ?? process.cwd();
    log(`[restart:${phase}] preview stack restart (scripts/preview-supervisor.sh + preview:start)`);
    const stop = await run("bash", ["scripts/preview-supervisor.sh", "stop"], { cwd: projectRoot, timeoutMs: 60_000 });
    if (stop.code !== 0) log(`[restart:${phase}] WARN: preview:stop exited ${stop.code} — continuing with start`);
    // AUDIT FIX 2026-12-10 ("stale bundle" false-positive deploy): the
    // preview server serves PROJECT_ROOT/.next-preview — NOT the activated
    // release dir. Without this sync, a live deploy flipped `current`,
    // restarted… straight back into the previous checkout build while every
    // pointer claimed the new commit was live. Sync the ACTIVE release's
    // build in while the server is stopped; the verifying stage's
    // served-bundle fingerprint then confirms the bytes actually changed.
    const sync = syncActiveReleaseBuildToPreview();
    log(`[restart:${phase}] release-build sync: ${sync.ok ? "OK" : "WARN"} — ${sync.detail}`);
    const start = await run("bun", ["run", "preview:start"], { cwd: projectRoot, timeoutMs: 300_000 });
    if (start.code !== 0) throw new Error(`preview stack restart exited ${start.code}`);
    return;
  }
  if (CFG.restartAdapter === "systemd") {
    if (CFG.systemdUnits.length === 0) throw new Error("UPDATE_SYSTEMD_UNITS is not configured for the systemd adapter");
    for (const unit of CFG.systemdUnits) {
      if (!/^[a-zA-Z0-9@._-]+(\.service)?$/.test(unit)) throw new Error(`refusing invalid systemd unit name: ${unit}`);
      const r = await run("sudo", ["systemctl", "restart", unit], { cwd: "/", timeoutMs: 120_000 });
      if (r.code !== 0) throw new Error(`systemctl restart ${unit} exited ${r.code}`);
    }
    return;
  }
  if (CFG.restartAdapter === "pm2") {
    if (CFG.pm2Processes.length === 0) throw new Error("UPDATE_PM2_PROCESSES is not configured for the pm2 adapter");
    for (const name of CFG.pm2Processes) {
      if (!/^[a-zA-Z0-9._-]+$/.test(name)) throw new Error(`refusing invalid pm2 process name: ${name}`);
      const r = await run("pm2", ["restart", name, "--update-env"], { cwd: "/", timeoutMs: 120_000 });
      if (r.code !== 0) throw new Error(`pm2 restart ${name} exited ${r.code}`);
    }
    return;
  }
  throw new Error(`unknown restart adapter: ${CFG.restartAdapter}`);
}

/* --------------------------------------- sandbox preview-bundle sync */

/** SANDBOX ADAPTER FIX (2026-12-10 audit): copy the ACTIVE release's
 *  `.next-preview` build into PROJECT_ROOT/.next-preview (staging dir +
 *  atomic rename; the preview server is already STOPPED at this point) so
 *  the restart serves the release this deployment (or rollback) activated.
 *  Rollbacks get it for free — they flip `current` back before restarting.
 *  Failure is logged, not thrown: the verifying stage's served-bundle
 *  fingerprint is the authority that fails the job honestly. */
function syncActiveReleaseBuildToPreview(): { ok: boolean; detail: string } {
  const projectRoot = process.env.NMF_PROJECT_ROOT ?? process.cwd();
  const current = readCurrentTarget();
  if (!current) return { ok: false, detail: "no active release pointer — serving the checkout build (pre-deploy fallback)" };
  const relServer = join(current, ".next-preview", "standalone", "server.js");
  if (!existsSync(relServer)) return { ok: false, detail: `active release ${current} has no standalone build` };
  const previewDir = join(projectRoot, ".next-preview");
  const staging = join(projectRoot, `.next-preview.staging-${JOB_ID}`);
  const previous = join(projectRoot, ".next-preview.pre-sync");
  try {
    rmSync(staging, { recursive: true, force: true });
    rmSync(previous, { recursive: true, force: true });
    cpSync(join(current, ".next-preview"), staging, { recursive: true });
    if (existsSync(previewDir)) renameSync(previewDir, previous);
    try {
      renameSync(staging, previewDir);
    } catch (e) {
      // swap failed midway — restore the old build rather than leave none
      if (existsSync(previous) && !existsSync(previewDir)) renameSync(previous, previewDir);
      throw e;
    }
    rmSync(previous, { recursive: true, force: true });
    return { ok: true, detail: `synced ${current}/.next-preview → project root (atomic swap)` };
  } catch (e) {
    rmSync(staging, { recursive: true, force: true });
    return { ok: false, detail: `sync failed: ${e instanceof Error ? e.message : String(e)}` };
  }
}

/** Served-bundle fingerprint (2026-12-10 audit): GET the app document and
 *  require EVERY /_next/static/… asset it references to exist inside the
 *  release's standalone static tree. A stale server references hashed
 *  chunks from the PREVIOUS build — the changed ones are absent from the
 *  new release — so a stale serve can no longer verify as a success.
 *  PORTABLE (2026-12-29): the app origin comes from UPDATE_APP_HEALTH_URL
 *  (default loopback :3000 — the app's port on every standard layout). */
const APP_HEALTH_URL = process.env.UPDATE_APP_HEALTH_URL ?? "http://127.0.0.1:3000/";

async function servedBuildIsRelease(releaseDir: string): Promise<{ ok: boolean; detail: string }> {
  const relStaticRoot = join(releaseDir, ".next-preview", "standalone", ".next-preview", "static");
  if (!existsSync(relStaticRoot)) return { ok: false, detail: "release static tree missing — cannot fingerprint" };
  let html: string;
  try {
    const res = await fetch(APP_HEALTH_URL, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) return { ok: false, detail: `GET / → HTTP ${res.status}` };
    html = await res.text();
  } catch (e) {
    return { ok: false, detail: `GET / failed: ${e instanceof Error ? e.message : String(e)}` };
  }
  const refs = [...new Set([...html.matchAll(/\/_next\/static\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*/g)].map((m) => m[0]))];
  if (refs.length === 0) return { ok: false, detail: "served HTML references no /_next/static assets" };
  const missing = refs.filter((ref) => !existsSync(join(relStaticRoot, ref.slice("/_next/static/".length))));
  if (missing.length > 0) {
    return {
      ok: false,
      detail: `served HTML references ${missing.length}/${refs.length} asset(s) missing from the release (stale bundle?) — e.g. ${missing[0]}`,
    };
  }
  return { ok: true, detail: `served bundle matches the release (${refs.length} static refs verified)` };
}

/* --------------------------------------------------- activation helpers */

/** Atomic `current` symlink flip: ln -sfn → tmp, then rename over. */
function activateReleaseSymlink(releaseDir: string): void {
  const tmp = join(PATHS.root, "current.tmp-" + JOB_ID);
  try {
    unlinkSync(tmp);
  } catch { /* absent */ }
  symlinkSync(releaseDir, tmp);
  renameSync(tmp, PATHS.current); // atomic on POSIX
}

function readCurrentTarget(): string | null {
  // PORTABLE (2026-12-29): `readlink -f` is GNU-only (macOS lacks it) — read
  // the symlink in JS and resolve it against its parent directory; PATHS.current
  // itself is absolute, so this equals the old behaviour everywhere.
  try {
    const target = readlinkSync(PATHS.current);
    if (!target) return null;
    return resolve(dirname(PATHS.current), target);
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------ main flow */

async function main(): Promise<void> {
  STATE = loadState();
  const targetSha = STATE.targetSha;
  const releaseDir = join(PATHS.releases, targetSha);
  STATE.releaseDir = releaseDir;
  STATE.status = "running";
  writeDeploymentState(STATE);

  // Re-stamp the deployment lock with THIS process: the runner is the live
  // worker for the job (the API acquired the lock in the app process). If
  // this process dies, a dead pid lets the next attempt reclaim instantly
  // instead of waiting out the 30-minute staleness window.
  try {
    writeFileSync(
      join(PATHS.lockDir, "info.json"),
      JSON.stringify({ jobId: JOB_ID, targetSha, acquiredAt: new Date().toISOString(), pid: process.pid }, null, 2),
      { mode: 0o600 }
    );
  } catch {
    /* best-effort — the API-acquired lock still guards single-flight */
  }

  /* ---- STAGE 1: fetching ------------------------------------------- */
  stageStart("fetching", `Fetching reviewed commit ${targetSha.slice(0, 7)} from ${CFG.repoOwner}/${CFG.repoName} (${CFG.branch})`);
  try {
    if (SIM_FAIL === "fetching") throw new Error("simulated fetch failure (UPDATE_SIMULATE_FAILURE)");
    fetchMirror();
    // Re-verify: SHA exists + is on the branch (branch may have moved — the
    // REVIEWED sha is still deployed, but a force-push that REMOVED it aborts).
    // branchTip resolves refs/remotes/origin/<branch> → refs/heads/<branch>
    // (a --mirror clone from GitHub has no refs/remotes/* — see its note).
    execFileSync("git", ["cat-file", "-e", `${targetSha}^{commit}`], { cwd: PATHS.repository, stdio: "ignore", timeout: 15_000 });
    const branchHead = branchTip(CFG.branch);
    if (!branchHead) throw new Error(`branch ${CFG.branch} could not be resolved in the mirror after fetch`);
    execFileSync("git", ["merge-base", "--is-ancestor", targetSha, branchHead], { cwd: PATHS.repository, stdio: "ignore", timeout: 15_000 });
    stageDone("fetching", "commit verified on branch history");
  } catch (e) {
    failStage("fetching", e instanceof Error ? e.message : String(e));
    await finish("failed", "The reviewed commit could not be fetched or verified from GitHub");
  }

  /* ---- STAGE 2: preparing release ---------------------------------- */
  stageStart("preparing", "Creating isolated release directory");
  try {
    if (SIM_FAIL === "preparing") throw new Error("simulated prepare failure (UPDATE_SIMULATE_FAILURE)");
    if (existsSync(releaseDir)) {
      log(`release dir exists from a previous attempt — removing incomplete artifacts first`);
      rmSync(releaseDir, { recursive: true, force: true });
    }
    mkdirSync(releaseDir, { recursive: true, mode: 0o700 });
    // git archive from the MIRROR into a TARBALL FILE, then tar -f extract:
    // exact approved SHA, no checkout of the live tree, no destructive git
    // operations, no .git directory in the release. Deliberately NOT a
    // `git archive | tar` pipe — bun's inter-child stream relay truncated
    // large archives intermittently (selftest S5, 2026-12-07); a file-based
    // hand-off is deterministic and keeps both exit codes observable.
    const tarFile = join(PATHS.root, `archive-${JOB_ID}.tar`);
    const arch = await run("git", ["archive", "--format=tar", `--output=${tarFile}`, targetSha], { cwd: PATHS.repository, timeoutMs: 120_000 });
    if (arch.code !== 0 || arch.timedOut) throw new Error(`git archive exited ${arch.code ?? "timeout"}`);
    const extract = await run("tar", ["-x", "-f", tarFile, "-C", releaseDir], { cwd: PATHS.root, timeoutMs: 180_000 });
    try {
      unlinkSync(tarFile);
    } catch {
      /* best-effort cleanup */
    }
    if (extract.code !== 0 || extract.timedOut) throw new Error(`tar extract exited ${extract.code ?? "timeout"}`);
    if (!existsSync(join(releaseDir, "package.json"))) throw new Error("release archive does not contain package.json — not a NOMOFEE application commit?");
    // Shared environment: single .env under shared/environment, symlinked
    // into every release (secrets never copied into git-tracked dirs).
    const sharedEnvFile = join(PATHS.sharedEnv, ".env");
    if (!existsSync(sharedEnvFile)) {
      const projectEnv = join(process.env.NMF_PROJECT_ROOT ?? "", ".env");
      if (existsSync(projectEnv)) {
        copyFileSync(projectEnv, sharedEnvFile);
        chmodSync(sharedEnvFile, 0o600);
        log("shared/environment/.env seeded from the project .env (first deployment — value never logged)");
      }
    }
    if (existsSync(sharedEnvFile) && !existsSync(join(releaseDir, ".env"))) {
      symlinkSync(sharedEnvFile, join(releaseDir, ".env"));
    }
    stageDone("preparing", `release prepared at releases/${targetSha.slice(0, 7)}`);
  } catch (e) {
    failStage("preparing", e instanceof Error ? e.message : String(e));
    await finish("failed", "Preparing the release directory failed — the live application was not touched");
  }

  /* ---- STAGE 3: dependencies --------------------------------------- */
  stageStart("dependencies", "Installing dependencies (frozen lockfile)");
  try {
    if (SIM_FAIL === "dependencies") throw new Error("simulated dependency failure (UPDATE_SIMULATE_FAILURE)");
    const depsEnv = logSanitizedEnv(releaseDir, "dependencies");
    let r: { code: number | null; timedOut: boolean };
    if (existsSync(join(releaseDir, "bun.lock"))) {
      r = await run("bun", ["install", "--frozen-lockfile"], { cwd: releaseDir, timeoutMs: 15 * 60_000, env: depsEnv });
    } else if (existsSync(join(releaseDir, "package-lock.json"))) {
      r = await run("npm", ["ci", "--no-audit", "--no-fund"], { cwd: releaseDir, timeoutMs: 20 * 60_000, env: depsEnv });
    } else if (existsSync(join(releaseDir, "pnpm-lock.yaml"))) {
      r = await run("pnpm", ["install", "--frozen-lockfile"], { cwd: releaseDir, timeoutMs: 20 * 60_000, env: depsEnv });
    } else if (existsSync(join(releaseDir, "yarn.lock"))) {
      r = await run("yarn", ["install", "--immutable"], { cwd: releaseDir, timeoutMs: 20 * 60_000, env: depsEnv });
    } else {
      throw new Error("no recognized lockfile in the release (bun.lock / package-lock.json / pnpm-lock.yaml / yarn.lock)");
    }
    if (r.timedOut) throw new Error("dependency installation timed out");
    if (r.code !== 0) throw new Error(`dependency installation exited with code ${r.code}`);
    stageDone("dependencies", "dependencies installed");
  } catch (e) {
    failStage("dependencies", e instanceof Error ? e.message : String(e));
    await finish("failed", "Installing dependencies failed — the live application was not touched");
  }

  /* ---- STAGE 4: building -------------------------------------------- */
  stageStart("building", "Building the new production release");
  try {
    if (SIM_FAIL === "building") throw new Error("simulated build failure (UPDATE_SIMULATE_FAILURE)");
    // NOMOFEE's production build (standalone preview bundle). A different
    // project shape would fall back to its "build" script. SANITIZED ENV:
    // the app server's ambient env must not leak into the release build
    // (2026-12-08 drill postmortem — see cleanBuildEnv).
    const buildEnv = logSanitizedEnv(releaseDir, "building");
    // MEMORY-SHAPED BUILD (2026-12-09 audit, after exit-137 OOM at ~2.87 GB
    // free): a COLD release build runs Turbopack compile + the in-build type
    // checker CONCURRENTLY in one process → ~3.2 GB peak. Shape it into two
    // SEQUENTIAL bounded peaks instead: (1) type-check the exact release
    // tree in its OWN tsc process (the same tsconfig.ci.json scope next
    // build uses — src/ + config files), which exits and returns its memory
    // before (2) `next build` runs with NMF_RELEASE_BUILD_NO_TSC=1 (the
    // release's next.config skips only the in-build RE-check — see its
    // comment). Type errors still hard-fail the stage here; nothing ships
    // unchecked.
    const tsc = await run("bunx", ["tsc", "-p", "tsconfig.ci.json", "--noEmit"], {
      cwd: releaseDir,
      timeoutMs: 10 * 60_000,
      env: buildEnv,
    });
    if (tsc.timedOut) throw new Error("release type check timed out");
    if (tsc.code !== 0) throw new Error(`release type check failed (tsc exited ${tsc.code})`);
    log("[building] release type check passed (isolated process) — building with in-build re-check skipped");
    const r = await run("bun", ["run", "build:preview"], {
      cwd: releaseDir,
      timeoutMs: 25 * 60_000,
      env: { ...buildEnv, NMF_RELEASE_BUILD_NO_TSC: "1" },
    });
    if (r.timedOut) throw new Error("build timed out");
    if (r.code !== 0) throw new Error(`build exited with code ${r.code}`);
    if (!existsSync(join(releaseDir, ".next-preview", "standalone", "server.js"))) {
      throw new Error("build finished but the standalone server bundle is missing");
    }
    stageDone("building", "production build completed (type check + standalone bundle verified)");
  } catch (e) {
    failStage("building", e instanceof Error ? e.message : String(e));
    await finish("failed", "The production build failed — the live application was not touched");
  }

  /* ---- STAGE 5: pre-deployment backup -------------------------------- */
  stageStart("backup", "Creating pre-deployment recovery point");
  const previousActive = readActiveRelease();
  const previousTarget = readCurrentTarget();
  try {
    const backup = {
      jobId: JOB_ID,
      createdAt: new Date().toISOString(),
      previousReleaseSha: previousActive?.sha ?? null,
      previousReleaseDir: previousActive?.releaseDir ?? null,
      previousCurrentSymlink: previousTarget,
      previousSha: STATE.previousSha,
      targetSha,
      changelogSnapshot: STATE.commits,
      note: "The previous release DIRECTORY is retained on disk (retention policy never deletes the active or immediately-previous release). Database: PostgreSQL/Supabase — NOT backed up here; migrations must be backward-compatible (see implementation report).",
    };
    writeFileSync(join(PATHS.backups, `${JOB_ID}.json`), JSON.stringify(backup, null, 2), { mode: 0o600 });
    if (previousActive) {
      STATE.previousReleaseDir = previousActive.releaseDir;
    }
    stageDone("backup", previousActive ? `recovery point saved (previous release ${previousActive.sha.slice(0, 7)} retained)` : "recovery point saved (no previous release — first deployment)");
  } catch (e) {
    failStage("backup", e instanceof Error ? e.message : String(e));
    await finish("failed", "Creating the pre-deployment backup failed — deployment aborted before activation");
  }

  /* ---- STAGE 6: activating ------------------------------------------- */
  const simulatedActivation = CFG.safeMode;
  stageStart(
    "activating",
    simulatedActivation ? "SAFE MODE — activation simulated, production pointer untouched" : "Activating the new release (atomic switch)",
    simulatedActivation
  );
  try {
    if (SIM_FAIL === "activating") throw new Error("simulated activation failure (UPDATE_SIMULATE_FAILURE)");
    if (!simulatedActivation) {
      activateReleaseSymlink(releaseDir);
      writeActiveRelease(targetSha, releaseDir);
      const flipped = readActiveRelease();
      if (!flipped || flipped.sha !== targetSha) throw new Error("activation pointer verification failed after switch");
    }
    stageDone(
      "activating",
      simulatedActivation ? "activation simulated (safe mode)" : `current → releases/${targetSha.slice(0, 7)}`
    );
  } catch (e) {
    failStage("activating", e instanceof Error ? e.message : String(e));
    // Activation failed AFTER a possible partial flip → roll back to be safe.
    await rollback("activating");
  }

  /* ---- STAGE 7: restarting ------------------------------------------- */
  const simulatedRestart = CFG.safeMode;
  stageStart(
    "restarting",
    simulatedRestart ? "SAFE MODE — service restarts simulated" : "Restarting production services",
    simulatedRestart
  );
  try {
    if (SIM_FAIL === "restarting") throw new Error("simulated restart failure (UPDATE_SIMULATE_FAILURE)");
    await restartServices(simulatedRestart, "deploy");
    stageDone("restarting", simulatedRestart ? "restarts simulated (safe mode)" : "services restarted");
  } catch (e) {
    failStage("restarting", e instanceof Error ? e.message : String(e));
    await rollback("restarting");
  }

  /* ---- STAGE 8: verifying -------------------------------------------- */
  stageStart("verifying", `Verifying system health (up to ${Math.round(CFG.healthTimeoutMs / 1000)}s, ${Math.round(CFG.healthIntervalMs / 1000)}s interval)`);
  const verificationDeadline = Date.now() + CFG.healthTimeoutMs;
  const forcedVerifyFail = SIM_FAIL === "rollback"; // drill: fail fast → rollback → rollback-failed
  const devRequired = CFG.verifyDevOffline;
  // DEV-TIER-IS-APP LAYOUT (2026-12-30, first Mac live deploy): on a
  // dev:local host the dev tier IS the application on :3000 (SM_DEV_PORT
  // exported as 3000 by package.json dev:local; the sandbox chain keeps the
  // 3002 default beside the :3000 production preview). Two verification
  // fixtures become meaningless in that layout and are N/A'd below: the
  // dev-offline requirement (it would demand the APP itself offline) and the
  // served-bundle fingerprint (the served document is dev-mode HTML — chunk
  // names carry "_development_" — which can never match the release's
  // production static tree; observed live as "bundle=STALE (37/40 assets
  // missing)" on a healthy dev host). The sandbox layout is unchanged.
  const devTierIsApp = Number(process.env.SM_DEV_PORT ?? 3002) === 3000;
  let verified = false;
  let lastDetail = "";
  // DEV-OFFLINE GUARANTEE (2026-12-13 fix, first live deployment a188699):
  // verification requires :3002 OFFLINE (verifyDevOffline, default on), but
  // NOTHING in the runner ever took the dev hold — the requirement could only
  // pass if an admin had manually stopped dev beforehand. Under healthy
  // memory the dev server stayed up through the whole deployment and the
  // verify loop timed out with dev=RUNNING (all real indicators green: app,
  // chat, scheduler, pointer, bundle). Take the hold HERE, unconditionally
  // when the policy requires it: stopDevServer links the hold to THIS
  // in-flight job, and finish() releases it with the terminal outcome — the
  // supervisor then revives :3002 for the dev loop (both on success and
  // failure). SKIPPED when the dev tier is the app (holding :3000 would
  // "stop" the application itself for no verification value).
  if (devRequired && !devTierIsApp) {
    try {
      if (await devPortListening()) {
        const stopped = await stopDevServer("update-center@deploy", `verification requires the dev server offline (job ${JOB_ID})`);
        log(`[verifying] dev server held for verification — wasRunning=${stopped.wasRunning} killedPids=${stopped.killedPids.join(",") || "none"}`);
      }
    } catch (e) {
      log(`[verifying] WARN: dev-server hold failed (${e instanceof Error ? e.message : e}) — verification may fail on dev=RUNNING`);
    }
  }
  while (!forcedVerifyFail && Date.now() < verificationDeadline) {
    const snap = await verificationSnapshot();
    const active = readActiveRelease();
    const pointerOk = simulatedActivation ? true : active?.sha === targetSha;
    // AUDIT FIX 2026-12-10: pointer match alone proved nothing — the stale
    // checkout bundle once verified green under a flipped pointer. Fingerprint
    // the SERVED document against the release build every retry.
    const bundle = simulatedActivation
      ? { ok: true as const, detail: "activation simulated (safe mode) — bundle fingerprint skipped" }
      : devTierIsApp
        ? { ok: true as const, detail: "dev tier is the app on :3000 (dev:local layout) — the served document is dev-mode, so the production-release bundle fingerprint does not apply" }
        : await servedBuildIsRelease(releaseDir);
    STATE.verification = { ...snap, activeShaMatches: pointerOk };
    writeDeploymentState(STATE!);
    const devOk = !devRequired || devTierIsApp || snap.devOffline;
    const allOk = snap.appHealthy && snap.chatHealthy && snap.schedulerHealthy && devOk && pointerOk && bundle.ok;
    if (allOk) {
      verified = true;
      lastDetail = `all production services healthy; dev ${devTierIsApp ? "n/a (dev tier is the app)" : devRequired ? "offline" : "not required"}; active release pointer matches the approved commit; ${bundle.detail}`;
      break;
    }
    lastDetail =
      `app=${snap.appHealthy ? "ok" : "DOWN"} chat=${snap.chatHealthy ? "ok" : "DOWN"} scheduler=${snap.schedulerHealthy ? "ok" : "DOWN"} dev=${snap.devOffline ? "offline" : "RUNNING"}${pointerOk ? "" : " pointer=MISMATCH"}${bundle.ok ? "" : ` bundle=STALE (${bundle.detail})`}`;
    log(`[verify] not healthy yet — ${lastDetail}; retrying in ${CFG.healthIntervalMs / 1000}s`);
    await new Promise((r) => setTimeout(r, CFG.healthIntervalMs));
  }
  if (!verified) {
    failStage("verifying", forcedVerifyFail ? "simulated verification failure (UPDATE_SIMULATE_FAILURE=rollback)" : `health verification failed: ${lastDetail}`);
    await rollback("verifying");
  }
  stageDone("verifying", lastDetail);

  /* ---- STAGE 9: completing -------------------------------------------- */
  stageStart("completing", "Recording deployment result");
  STATE.installedSha = targetSha;
  stageDone("completing", `deployment of ${targetSha.slice(0, 7)} complete`);
  await retentionCleanup();
  await finish("succeeded", null);
}

/* -------------------------------------------------------------- rollback */

/** Automatic rollback (task §5-B). Restores the previous release pointer,
 *  restarts services, re-verifies. Distinguishes failed_rolled_back from
 *  rollback_failed — and never reports success falsely. */
async function rollback(failedStage: UpdateStageId): Promise<never> {
  const s = STATE!;
  log(`>>> AUTOMATIC ROLLBACK triggered (failed stage: ${failedStage})`);
  s.rollback.status = "in_progress";
  s.rollback.startedAt = new Date().toISOString();
  s.rollback.lastStep = "rollback started";
  writeDeploymentState(s);

  const step = (label: string): void => {
    s.rollback.lastStep = label;
    writeDeploymentState(s);
    log(`[rollback] ${label}`);
  };

  try {
    const previous = readActiveRelease(); // NOTE: on activation failure this may already be the NEW pointer
    // Normalize to {sha, dir} — the first source is the job's bookkeeping
    // (previous release dir recorded at the backup stage), the fallback is
    // the active-release POINTER (its field is releaseDir, NOT dir — passing
    // the raw pointer here would hand activateReleaseSymlink `undefined`).
    const wantRestore: { sha: string; dir: string } | null =
      s.previousSha && s.previousReleaseDir && existsSync(s.previousReleaseDir)
        ? { sha: s.previousSha, dir: s.previousReleaseDir }
        : previous && previous.sha !== s.targetSha && previous.releaseDir
          ? { sha: previous.sha, dir: previous.releaseDir }
          : null;

    if (!wantRestore) {
      // No previous release to restore (first deployment) — fail honestly.
      step("no previous release exists to restore (first deployment)");
      // HONESTY (2026-12-30, observed live on a Mac first-deploy): this job
      // ACTIVATED the new release before verification failed, so the `current`
      // symlink and the active-release pointer currently claim a release that
      // was never verified — and the update check trusted the pointer into
      // reporting "Production is running <failed target> — up to date", while
      // the NEXT deployment's backup stage would treat the failed release as
      // its rollback target. Remove the unverified activation artifacts: no
      // verified release exists, so nothing may claim one. (Safe mode never
      // flipped anything — the cleanup is a no-op there.)
      if (!CFG.safeMode) {
        try {
          unlinkSync(PATHS.current);
          step("removed the unverified `current` activation (first deployment)");
        } catch {
          /* absent — fine */
        }
        try {
          unlinkSync(PATHS.activeReleaseFile);
          step("removed the unverified active-release pointer (first deployment)");
        } catch {
          /* absent — fine */
        }
      }
      s.rollback.status = "failed";
      s.rollback.completedAt = new Date().toISOString();
      return finish("failed", "Deployment failed and no previous release exists to roll back to — MANUAL INTERVENTION REQUIRED (see logs)");
    }

    step(`restoring previous release ${wantRestore.sha.slice(0, 7)}`);
    if (!CFG.safeMode) {
      activateReleaseSymlink(wantRestore.dir);
      writeActiveRelease(wantRestore.sha, wantRestore.dir);
      const check = readActiveRelease();
      if (!check || check.sha !== wantRestore.sha) throw new Error("rollback pointer flip could not be verified");
    } else {
      step("SAFE MODE — rollback pointer flip simulated");
    }

    step("restarting services on the previous release");
    await restartServices(CFG.safeMode, "rollback");

    step("verifying previous version health");
    const deadline = Date.now() + Math.min(CFG.healthTimeoutMs, 120_000);
    let restored = false;
    let detail = "";
    while (Date.now() < deadline) {
      const snap = await verificationSnapshot();
      // AUDIT FIX 2026-12-10: the restored bundle must be the one actually
      // served, not just a healthy (possibly stale) process.
      const bundle = CFG.safeMode
        ? { ok: true as const, detail: "safe mode — bundle fingerprint skipped" }
        : await servedBuildIsRelease(wantRestore.dir);
      const healthy = snap.appHealthy && snap.chatHealthy && snap.schedulerHealthy && bundle.ok;
      detail = `app=${snap.appHealthy ? "ok" : "DOWN"} chat=${snap.chatHealthy ? "ok" : "DOWN"} scheduler=${snap.schedulerHealthy ? "ok" : "DOWN"}${bundle.ok ? "" : ` bundle=STALE (${bundle.detail})`}`;
      if (healthy) {
        restored = true;
        break;
      }
      await new Promise((r) => setTimeout(r, CFG.healthIntervalMs));
    }
    if (SIM_FAIL === "rollback") {
      restored = false;
      detail = "simulated rollback verification failure (UPDATE_SIMULATE_FAILURE=rollback)";
    }
    if (!restored) {
      step(`previous version did NOT become healthy (${detail}) — MANUAL INTERVENTION REQUIRED`);
      s.rollback.status = "failed";
      s.rollback.completedAt = new Date().toISOString();
      return finish("rollback_failed", `Deployment failed AND the rollback to ${wantRestore.sha.slice(0, 7)} did not verify healthy (${detail}). The affected services need manual attention — see the deployment log.`);
    }

    step("previous version restored and verified healthy");
    s.rollback.status = "succeeded";
    s.rollback.completedAt = new Date().toISOString();
    s.rollback.restoredSha = wantRestore.sha;
    s.installedSha = wantRestore.sha;
    return finish(
      "failed_rolled_back",
      `Deployment of ${s.targetSha.slice(0, 7)} failed at stage "${STAGE_LABELS[failedStage]}" — the previous version (${wantRestore.sha.slice(0, 7)}) was restored automatically and verified healthy.`
    );
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    step(`rollback error: ${msg}`);
    s.rollback.status = "failed";
    s.rollback.completedAt = new Date().toISOString();
    return finish("rollback_failed", `Deployment failed and the automatic rollback itself errored: ${msg}. MANUAL INTERVENTION REQUIRED — see the deployment log.`);
  }
}

/* ------------------------------------------------------------- retention */

/** Keep the newest `retention` releases; NEVER delete the active release or
 *  the immediately-previous one (task §5-D: never delete the last known-good). */
async function retentionCleanup(): Promise<void> {
  try {
    const active = readActiveRelease();
    const entries = readdirSync(PATHS.releases)
      .map((name) => ({ name, dir: join(PATHS.releases, name), mtime: statMtime(join(PATHS.releases, name)) }))
      .filter((e) => /^[0-9a-f]{40}$/.test(e.name))
      .sort((a, b) => b.mtime - a.mtime);
    const keep = new Set<string>([active?.sha ?? "", STATE?.previousSha ?? "", STATE?.targetSha ?? ""]);
    let deletable = entries.filter((e) => !keep.has(e.name));
    const allowed = CFG.releaseRetention - keep.size;
    if (allowed > 0) deletable = deletable.slice(Math.max(0, allowed));
    for (const e of deletable) {
      log(`[retention] removing old release ${e.name.slice(0, 7)} (retention ${CFG.releaseRetention})`);
      rmSync(e.dir, { recursive: true, force: true });
    }
  } catch (e) {
    log(`[retention] cleanup skipped: ${e instanceof Error ? e.message : String(e)}`);
  }
}

function statMtime(p: string): number {
  try {
    return statSync(p).mtimeMs;
  } catch {
    return 0;
  }
}

/* ------------------------------------------------------------------ boot */

// Crash last-resort guard: a runner crash must never leave a job "running"
// forever or the single-flight lock held. SYNC writes only (no awaits — the
// process may be dying); the job is marked failed honestly and the lock is
// released, then we exit non-zero so wrappers (selftest) see the crash.
process.on("uncaughtException", (e) => {
  const msg = e instanceof Error ? (e.stack ?? e.message) : String(e);
  let crashEntry: UpdateHistoryEntry | null = null;
  try {
    log(`FATAL (uncaughtException): ${msg}`);
    const s = readDeploymentState();
    if (s && s.jobId === JOB_ID && !isTerminal(s.status)) {
      s.status = "failed";
      s.completedAt = new Date().toISOString();
      s.failureStage = s.failureStage ?? "fetching";
      s.failureReason = `Runner crashed: ${e instanceof Error ? e.message : String(e)}`.slice(0, 500);
      writeDeploymentState(s);
      crashEntry = historyFromState(s);
      appendHistory(crashEntry);
      // The crash IS a terminal outcome — release the dev-server hold too.
      noteDeploymentOutcomeOnHold(JOB_ID, s.status, s.targetSha.slice(0, 7));
    }
  } catch {
    /* nothing more we can do */
  }
  releaseDeploymentLock();
  // Durable DB copy of the crash outcome — best-effort with a BOUNDED wait
  // (3 s) so a slow database can never hang the crash exit path.
  const exitNow = () => process.exit(1);
  if (!crashEntry) exitNow();
  const guard = setTimeout(exitNow, 3000);
  void persistHistoryToDb(crashEntry, "runner").finally(() => {
    clearTimeout(guard);
    exitNow();
  });
});
process.on("unhandledRejection", (e) => {
  throw e instanceof Error ? e : new Error(String(e));
});

main().catch(async (e) => {
  const msg = e instanceof Error ? e.message : String(e);
  log(`FATAL (uncaught): ${msg}`);
  if (STATE) {
    STATE.failureReason = msg.slice(0, 500);
    await finish("failed", `Unexpected runner error: ${msg}`);
  } else {
    releaseDeploymentLock();
    process.exit(1);
  }
});
