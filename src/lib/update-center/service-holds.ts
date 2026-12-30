/**
 * update-center/service-holds.ts — pausable auxiliary services (chat hub
 * :3003, scheduler :3005) with an operator REASON, plus the scoped stop of
 * their processes — the chat/scheduler extension of the dev-server hold
 * (dev-server.ts, 2026-12-08).
 *
 * WHY: release builds (Turbopack + tsc) peak at ~2.5–3 GB on the 4 GB
 * sandbox. Stopping the dev server frees ~0.8–1 GB (the main lever); pausing
 * the chat hub and the scheduler frees another ~60–100 MB and removes their
 * 30 s cron/DB activity from the build window. Every megabyte counts near
 * the OOM edge (exit-137 kills observed), so the Update Center exposes a
 * single "pause everything pausable" action in addition to per-service ones.
 *
 * THE HOLD CONTRACT (mirrors dev-server-hold.json):
 *   • stop  — record { reason, requestedBy, … } in
 *             <deployment-root>/state/service-holds.json FIRST, then kill
 *             the service's processes. Every heal path refuses to restart a
 *             held service:
 *               - scripts/ensure-mini-services.ts (boot chain + heals)
 *               - the scheduler's built-in chat-hub supervisor
 *               (superviseChatHub → ensure-mini-services heal)
 *   • order — when pausing BOTH aux services the holds are written in ONE
 *             atomic write BEFORE any kill, and the SCHEDULER is killed
 *             first (it is the chat hub's supervisor — killing it first
 *             closes the respawn race entirely).
 *   • release — the deployment runner releases holds at its restart stage
 *             (releaseKind "deployment-restart", services revived for
 *             verification) or on its terminal outcome
 *             ("deployment-outcome"); an admin can resume manually
 *             ("manual-resume"). Every release spawns the idempotent
 *             ensure-mini-services healer to revive what is down and unheld.
 *
 * KILL SAFETY (verified process topology): the mini services run as
 *   bun --hot index.ts / node chat-hub.cjs / their bash boot wrappers, ALL
 *   with cwd == PROJECT_ROOT/mini-services/<dir> (or cwd == PROJECT_ROOT for
 *   the outer wrapper whose cmdline contains "mini-services/<dir>"). Matches
 *   are cwd-scoped — the preview server (:3000, cwd .next-preview), the dev
 *   pipeline (cwd PROJECT_ROOT, but cmdline has no mini-services marker),
 *   supervisors, and this API process can never match. The app on :3000 is
 *   NEVER pausable — it is the product and hosts this very admin UI.
 *
 * NOTE: relative imports only (no "@/…" alias) — this module is shared by
 * the Next.js app AND the detached deployment runner (plain `bun scripts/…`).
 */
import { readdirSync, readFileSync, readlinkSync, rmSync } from "node:fs";
import { kill } from "node:process";
import { execFileSync, spawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { deploymentPaths, ensureDeploymentRoot, PROJECT_ROOT, updateCenterConfig } from "./config";
import { atomicWriteJson, readJsonFile } from "./state";
import { devPortListening, listDevPipelinePids, pidsListeningOn, psCommand, readDevServerHold, resumeDevServer, stopDevServer } from "./dev-server";
import type { PausableServiceSnapshot, ServiceHoldStatus } from "../types/api-contract";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export type PausableId = "dev" | "chat" | "scheduler";
export type AuxId = "chat" | "scheduler";

/** The auxiliary pausable services (the dev server has its own module). */
const AUX_SERVICES: Record<AuxId, { dir: string; port: number; name: string }> = {
  chat: { dir: "chat-service", port: 3003, name: "Chat Hub" },
  scheduler: { dir: "expiry-scheduler", port: 3005, name: "Scheduler / Cron Rail" },
};

/** Kill order for "pause all": the scheduler FIRST (it supervises the chat
 *  hub), then the chat hub, then the dev server (independent hold file). */
const PAUSE_ORDER: PausableId[] = ["scheduler", "chat", "dev"];

export function isPausableId(v: string): v is PausableId {
  return v === "dev" || v === "chat" || v === "scheduler";
}

/* ------------------------------------------------------------- hold store */

export interface ServiceHoldEntry extends ServiceHoldStatus {
  /** Bounded audit trail of superseded holds (newest first, max 10). */
  history: ServiceHoldStatus[];
}

interface ServiceHoldsFileShape {
  chat: ServiceHoldEntry | null;
  scheduler: ServiceHoldEntry | null;
}

const HISTORY_LIMIT = 10;

function holdsFile(): string {
  return deploymentPaths(updateCenterConfig()).serviceHoldsFile;
}

export function readServiceHolds(): ServiceHoldsFileShape {
  const rec = readJsonFile<ServiceHoldsFileShape>(holdsFile());
  return { chat: rec?.chat ?? null, scheduler: rec?.scheduler ?? null };
}

function writeServiceHolds(shape: ServiceHoldsFileShape): void {
  ensureDeploymentRoot(updateCenterConfig());
  atomicWriteJson(holdsFile(), shape);
}

/** Full record → API shape (audit history stays server-side). */
export function toApiServiceHolds(): { chat: ServiceHoldStatus | null; scheduler: ServiceHoldStatus | null } {
  const rec = readServiceHolds();
  const strip = (e: ServiceHoldEntry | null): ServiceHoldStatus | null => {
    if (!e) return null;
    const { history: _h, ...api } = e;
    return api;
  };
  return { chat: strip(rec.chat), scheduler: strip(rec.scheduler) };
}

function archiveEntry(current: ServiceHoldEntry | null): ServiceHoldStatus[] {
  if (!current) return [];
  const { history: _h, ...prev } = current;
  return [prev, ...(_h ?? [])].slice(0, HISTORY_LIMIT);
}

/** The in-flight deployment job id (holds auto-link to it), if any. */
function activeJobId(): string | null {
  try {
    const state = readJsonFile<{ jobId: string; status: string }>(
      deploymentPaths(updateCenterConfig()).stateFile
    );
    const TERMINAL = ["succeeded", "failed", "failed_rolled_back", "rollback_failed", "cancelled"];
    if (state && !TERMINAL.includes(state.status)) return state.jobId;
  } catch {
    /* no active job */
  }
  return null;
}

/* ------------------------------------------------------- process control */

interface ProcInfo {
  pid: number;
  cmdline: string;
}

/** List a mini service's processes: cwd == its own directory OR (cwd ==
 *  PROJECT_ROOT AND cmdline mentions "mini-services/<dir>" — the outer boot
 *  wrapper). Never matches the preview server, the dev pipeline, supervisors
 *  or this API process (see the KILL SAFETY note in the header). */
export function listAuxPids(id: AuxId): ProcInfo[] {
  const found: ProcInfo[] = [];
  const dir = join(PROJECT_ROOT, "mini-services", AUX_SERVICES[id].dir);
  const marker = `mini-services/${AUX_SERVICES[id].dir}`;
  let entries: string[];
  let procAvailable = true;
  try {
    entries = readdirSync("/proc");
  } catch {
    // PORTABILITY (2026-12-30, live Mac deploy incident): no /proc (macOS) —
    // pause/resume of the chat hub and scheduler previously matched NOTHING
    // there (wasRunning always false). Fallback: whoever LISTENS on the
    // service's fixed port IS the service (chat :3003 / scheduler :3005 are
    // loopback-bound, single-occupancy by design) — confirmed with a ps
    // command check mentioning the service or bun, never killed blind.
    procAvailable = false;
    entries = [];
  }
  if (!procAvailable) {
    for (const pid of pidsListeningOn(AUX_SERVICES[id].port)) {
      const cmdline = psCommand(pid);
      if (cmdline && (/mini-services|bun/.test(cmdline))) {
        found.push({ pid, cmdline });
      }
    }
    return found;
  }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    if (pid === process.pid) continue; // never self
    let cwd: string | null = null;
    let cmdline = "";
    try {
      cwd = readlinkSync(`/proc/${pid}/cwd`);
      cmdline = readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ").trim();
    } catch {
      continue; // process exited between readdir and read — ignore
    }
    if (cmdline === "") continue;
    if (cwd === dir || (cwd === PROJECT_ROOT && cmdline.includes(marker))) {
      found.push({ pid, cmdline });
    }
  }
  return found;
}

/** Resident memory of a process in MB (VmRSS from /proc/<pid>/status). */
function procRssMb(pid: number): number {
  try {
    const status = readFileSync(`/proc/${pid}/status`, "utf8");
    const kb = Number(/VmRSS:\s+(\d+) kB/.exec(status)?.[1] ?? NaN);
    return Number.isFinite(kb) ? kb / 1024 : 0;
  } catch {
    /* no /proc (macOS) — ps -o rss= below (also in kB) */
  }
  try {
    const out = execFileSync("ps", ["-p", String(pid), "-o", "rss="], { encoding: "utf8", timeout: 5000 });
    const kb = Number(out.trim());
    return Number.isFinite(kb) && kb > 0 ? kb / 1024 : 0;
  } catch {
    return 0;
  }
}

function sumRssMb(pids: ProcInfo[]): number {
  return Math.round(pids.reduce((acc, p) => acc + procRssMb(p.pid), 0));
}

/** True when something listens on the service's port (127.0.0.1). */
async function portListening(port: number): Promise<boolean> {
  const { connect } = await import("node:net");
  return new Promise((resolve) => {
    const sock = connect({ host: "127.0.0.1", port });
    const done = (v: boolean) => {
      sock.destroy();
      resolve(v);
    };
    sock.setTimeout(1200, () => done(false));
    sock.on("connect", () => done(true));
    sock.on("error", () => done(false));
  });
}

/* ----------------------------------------------------------- stop / pause */

export interface PausableStopResult {
  id: PausableId;
  wasRunning: boolean;
  killedPids: number[];
  /** Measured resident memory of the killed processes (MB) — the realistic
   *  "what this freed" number, reported to the admin. */
  freedMb: number;
}

/** Write holds for the given aux services (single atomic write) BEFORE any
 *  kill so no heal path can race a respawn in the kill window. */
function writeAuxHolds(ids: AuxId[], actorEmail: string, reason: string): void {
  const current = readServiceHolds();
  const jobId = activeJobId();
  const now = new Date().toISOString();
  const next: ServiceHoldsFileShape = { ...current };
  for (const id of ids) {
    next[id] = {
      active: true,
      reason,
      requestedBy: actorEmail,
      requestedAt: now,
      jobId,
      deploymentOutcome: null,
      releaseKind: null,
      releasedAt: null,
      releasedBy: null,
      history: archiveEntry(current[id]),
    };
  }
  writeServiceHolds(next);
}

/** Kill one aux service (hold already written). SIGTERM, then SIGKILL. */
async function killAuxService(id: AuxId): Promise<PausableStopResult> {
  const svc = AUX_SERVICES[id];
  const procs = listAuxPids(id);
  const wasRunning = (await portListening(svc.port)) || procs.length > 0;
  const freedMb = sumRssMb(procs);
  const killedPids: number[] = [];
  if (procs.length > 0) {
    for (const round of ["SIGTERM", "SIGKILL"] as const) {
      for (const proc of listAuxPids(id)) {
        try {
          kill(proc.pid, round);
          if (!killedPids.includes(proc.pid)) killedPids.push(proc.pid);
        } catch {
          /* already gone */
        }
      }
      await sleep(round === "SIGTERM" ? 1500 : 400);
    }
  }
  return { id, wasRunning, killedPids, freedMb };
}

/**
 * Pause the requested pausable services. Order is fixed: scheduler → chat →
 * dev. Aux holds are all written BEFORE the first kill (one atomic write);
 * the dev server's own hold is written by stopDevServer before its kill.
 */
export async function stopPausableServices(
  requested: PausableId[],
  actorEmail: string,
  reason: string
): Promise<PausableStopResult[]> {
  const ids = PAUSE_ORDER.filter((id) => requested.includes(id));
  const auxIds = ids.filter((id): id is AuxId => id !== "dev");
  if (auxIds.length > 0) {
    writeAuxHolds(auxIds, actorEmail, reason);
  }
  const results: PausableStopResult[] = [];
  for (const id of ids) {
    if (id === "dev") {
      const procs = listDevPipelinePids();
      const freedMb = sumRssMb(procs);
      const r = await stopDevServer(actorEmail, reason);
      results.push({ id: "dev", wasRunning: r.wasRunning, killedPids: r.killedPids, freedMb });
    } else {
      results.push(await killAuxService(id));
    }
  }
  return results;
}

/* ---------------------------------------------------------- resume / heal */

/** Durable detached healer: runs scripts/ensure-mini-services.ts (port-
 *  probed, single-flight, hold-aware) which revives every service that is
 *  down and NOT held. Same nohup pattern as the boot chain.
 *
 *  The healer's own 3-minute single-flight lock (/tmp/sm-svc-<dir>.heal —
 *  guards against ACCIDENTAL double-launches) is cleared first: this spawn
 *  only ever happens on an explicit operator/deployment REVIVAL (resume,
 *  restart-stage release, outcome-noted release) that must not wait out a
 *  lock left by a recent heal. Worst case a genuinely in-flight healer races
 *  us — the chat hub's SPLIT-BRAIN guard and the scheduler's EADDRINUSE exit
 *  resolve a double launch loudly, and ensure-mini-services port-probes
 *  before launching anyway. */
export function spawnMiniServiceHealer(): void {
  try {
    for (const id of ["chat", "scheduler"] as AuxId[]) {
      try {
        rmSync(`/tmp/sm-svc-${AUX_SERVICES[id].dir}.heal`, { force: true, recursive: true });
      } catch {
        /* lock removal is best-effort */
      }
    }
    // SANITIZED ENV (bug found 2026-12-08, live): this spawn runs inside the
    // PREVIEW server process whose environment carries PORT=3000 (and
    // HOSTNAME/NODE_ENV). The healer chain inherits it → the chat hub's
    // env-driven PORT default binds :3000 → EADDRINUSE → FATAL exit loop.
    // The boot chain (dev-supervisor → bun run dev) has no such vars; only
    // API/runner-triggered revivals were affected. `env -i` builds the
    // healer's environment from scratch — PATH + HOME (bun install) and an
    // explicit DEPLOYMENT_ROOT override when set — so no parent variable can
    // ever leak in, regardless of which process triggers the revival.
    // PORTABLE (2026-12-29): homedir() instead of the sandbox literal, and a
    // PATH fallback that includes the common Homebrew/bun locations so the
    // healer can find `bun` on a Mac as well as on Linux.
    const path = process.env.PATH ?? `/usr/local/bin:/usr/bin:/bin:/opt/homebrew/bin:${homedir()}/.bun/bin`;
    const home = process.env.HOME ?? homedir();
    const deployRoot = process.env.DEPLOYMENT_ROOT ?? "";
    const cmd =
      `cd ${PROJECT_ROOT} && nohup env -i ${deployRoot ? `DEPLOYMENT_ROOT="${deployRoot}" ` : ""}` +
      `PATH="${path}" HOME="${home}" bun run scripts/ensure-mini-services.ts >> /tmp/ensure-mini-services-holds.log 2>&1 &`;
    const child = spawn("bash", ["-c", cmd], { stdio: "ignore", detached: true });
    child.unref();
  } catch {
    /* best-effort — the scheduler's own supervisor + the dev boot chain are
     * independent revival paths */
  }
}

function releaseAuxHolds(
  ids: AuxId[],
  release: (current: ServiceHoldEntry) => ServiceHoldEntry
): AuxId[] {
  const current = readServiceHolds();
  const released: AuxId[] = [];
  const next: ServiceHoldsFileShape = { ...current };
  for (const id of ids) {
    const entry = current[id];
    if (entry?.active) {
      next[id] = release(entry);
      released.push(id);
    }
  }
  if (released.length > 0) writeServiceHolds(next);
  return released;
}

/** Manual resume: release the hold(s) and revive immediately. Accepts ids
 *  with no active hold too (e.g. "start a crashed service" — the healer is
 *  idempotent), which keeps the UI's Start/Resume buttons honest. */
export async function resumePausableServices(requested: PausableId[], actorEmail: string): Promise<PausableId[]> {
  const resumed: PausableId[] = [];
  const auxIds = requested.filter((id): id is AuxId => id !== "dev");
  const released = releaseAuxHolds(auxIds, (entry) => ({
    ...entry,
    active: false,
    releaseKind: "manual-resume",
    releasedAt: new Date().toISOString(),
    releasedBy: actorEmail,
    history: entry.history ?? [],
  }));
  resumed.push(...released);
  if (auxIds.length > 0) spawnMiniServiceHealer(); // revive even with no prior hold
  if (requested.includes("dev")) {
    // Idempotent: releases the hold when one is active, and ALWAYS ensures
    // the dev supervisor exists (audit fix 2026-12-09: a resume/start of the
    // dev server must never depend on an out-of-band keeper being alive —
    // with the supervisor spawned, a dark :3002 returns in ~20–30 s).
    const holdWasActive = !!readDevServerHold()?.active;
    resumeDevServer(actorEmail, null);
    if (holdWasActive) resumed.push("dev");
  }
  return resumed;
}

/** Stamp the active job onto live aux holds (called at deployment creation
 *  so the UI can show "held for job-…"). No-op when none are active. */
export function linkServiceHoldsToJob(jobId: string): void {
  const current = readServiceHolds();
  const ids: AuxId[] = (["chat", "scheduler"] as AuxId[]).filter(
    (id) => current[id]?.active && !current[id]!.deploymentOutcome && current[id]!.jobId !== jobId
  );
  if (ids.length === 0) return;
  releaseAuxHolds(ids, (entry) => ({ ...entry, jobId, history: entry.history ?? [] }));
}

/**
 * The deployment runner's RESTART-stage hook (STAGE 7): release active aux
 * holds WITHOUT an outcome (the services are being revived as part of the
 * deployment itself — verification STAGE 8 requires them healthy) and spawn
 * the healer so chat/scheduler come back while the preview stack restarts.
 */
export function releaseServiceHoldsForRestart(): AuxId[] {
  const released = releaseAuxHolds(["chat", "scheduler"], (entry) => ({
    ...entry,
    active: false,
    releaseKind: "deployment-restart",
    releasedAt: new Date().toISOString(),
    releasedBy: null,
    history: entry.history ?? [],
  }));
  if (released.length > 0) spawnMiniServiceHealer();
  return released;
}

/**
 * The deployment runner's TERMINAL hook (finish()): note the job's OUTCOME on
 * active aux holds and release them — then revive. Covers failure paths that
 * never reach the restart stage (build OOM, fetch failure, …): the paused
 * services must not stay down just because the deployment died early.
 */
export function noteDeploymentOutcomeOnServiceHolds(
  jobId: string,
  status: string,
  targetShortSha: string
): AuxId[] {
  const released = releaseAuxHolds(["chat", "scheduler"], (entry) => ({
    ...entry,
    active: false,
    jobId: entry.jobId ?? jobId,
    deploymentOutcome: { jobId, status, targetShortSha, notedAt: new Date().toISOString() },
    releaseKind: "deployment-outcome",
    releasedAt: new Date().toISOString(),
    releasedBy: null,
    history: entry.history ?? [],
  }));
  if (released.length > 0) spawnMiniServiceHealer();
  return released;
}

/* -------------------------------------------------------------- snapshot */

/** Live snapshot of every pausable service (running + measured RSS + held)
 *  — powers the Update Center headroom strip. Never throws. */
export async function pausableSnapshot(): Promise<PausableServiceSnapshot[]> {
  const holds = readServiceHolds();
  const devHold = readDevServerHold();
  const out: PausableServiceSnapshot[] = [];

  const devProcs = listDevPipelinePids();
  out.push({
    id: "dev",
    name: "Development Server",
    running: (await devPortListening()) || devProcs.length > 0,
    rssMb: sumRssMb(devProcs),
    held: !!devHold?.active,
  });

  for (const id of ["chat", "scheduler"] as AuxId[]) {
    const svc = AUX_SERVICES[id];
    const procs = listAuxPids(id);
    out.push({
      id,
      name: svc.name,
      running: (await portListening(svc.port)) || procs.length > 0,
      rssMb: sumRssMb(procs),
      held: !!holds[id]?.active,
    });
  }
  return out;
}

/** Guard used by the stop route: a well-formed reason (same bar as the
 *  dev-server stop — the system records WHY services were paused). */
export { validHoldReason } from "./dev-server";
