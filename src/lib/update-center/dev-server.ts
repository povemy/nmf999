/**
 * update-center/dev-server.ts — dev-server (:3002) hold with an operator
 * REASON, plus the forcible (but scoped) stop of the dev pipeline.
 *
 * WHY: release builds (Turbopack + tsc) peak at ~2.5–3 GB. On the 4 GB
 * sandbox with the whole stack resident, a deployment build is OOM-killed
 * (exit 137, observed 2026-12-08 job-mxe2zign). Stopping the dev server
 * frees ~1 GB of headroom — but the dev supervisor
 * (scripts/dev-supervisor.sh) probes :3002 every 10 s and respawns it after
 * two failures, so a naive kill is undone in ≤ 20 s. The HOLD is the
 * contract between the Update Center and the supervisor:
 *
 *   • stop  — record { reason, requestedBy, requestedAt } in
 *             <deployment-root>/state/dev-server-hold.json FIRST, then kill
 *             the dev pipeline. The supervisor reads the file every cycle
 *             and refuses to respawn while `"active": true` (it also KILLS a
 *             dev server that starts during a hold — self-healing).
 *   • hold  — stays active across supervisor/watchdog restarts and platform
 *             reboots (the deployment root lives outside the project tree).
 *   • release — EITHER the deployment runner notes its terminal outcome
 *             (success or failure — "the deployment success/failed noted")
 *             on the hold, OR an admin resumes manually. The supervisor
 *             then brings :3002 back on its next cycle (fast: it respawns
 *             immediately on the active→released transition).
 *
 * KILL SAFETY (verified 2026-12-08 process topology):
 *   dev pipeline   — bash -c "…next dev -H 127.0.0.1 -p …" / node …/next
 *                    dev / next-server, ALL with cwd == PROJECT_ROOT.
 *   preview :3000  — next-server with cwd == PROJECT_ROOT/.next-preview/
 *                    standalone (Next's standalone server.js chdirs to its
 *                    own directory) — NEVER matched by the cwd-scoped
 *                    patterns below. The API route itself runs inside that
 *                    preview process and is excluded by pid + cwd.
 */
import { existsSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import { homedir } from "node:os";
import { kill } from "node:process";
import { deploymentPaths, PROJECT_ROOT, updateCenterConfig } from "./config";
import { atomicWriteJson, readJsonFile } from "./state";
import type { DevServerHoldStatus } from "../types/api-contract";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Cmdline fragments that identify the dev pipeline. Deliberately NARROW:
 *  killing the `bash -c "… && next dev …"` wrapper cancels the remaining
 *  boot-chain steps (ensure-env etc. are `&&`-chained), so the transient
 *  ensure-* members never need to match — and can never collide with a
 *  concurrently running `bun run preview:start` chain. Every match is
 *  additionally cwd-scoped to PROJECT_ROOT. */
const DEV_PIPELINE_MARKERS = [
  "next dev -H 127.0.0.1 -p", // the bash -c boot wrapper AND the node process
  "next-server", // dev next-server child (preview's cwd differs — see header)
  "bun run dev", // bun parent of the wrapper, when it still waits
  // Turbopack transform pool workers (postcss etc.) — children of the dev
  // next-server, cwd PROJECT_ROOT, path is DEV-ONLY (.next-preview can never
  // match). Without this marker they escaped both the kill sweep (orphaned
  // until their IPC watch noticed the dead parent) and the RSS accounting.
  ".next/dev/build/chunks/pool_entry",
];

/** The dev tier's port — SM_DEV_PORT (exported by package.json dev:local as
 *  3000 where the dev tier IS the app; the sandbox chain keeps the 3002
 *  default beside the :3000 production preview). */
const DEV_PORT = Number(process.env.SM_DEV_PORT ?? 3002);

/** Pids LISTENING on `port` (lsof; present on Linux and macOS). Never
 *  includes self. Returns [] when lsof is absent/slow — callers must treat
 *  that as "unknown", never as "nothing running". */
export function pidsListeningOn(port: number): number[] {
  try {
    const out = execFileSync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"], {
      encoding: "utf8",
      timeout: 5000,
    });
    return out
      .split(/\s+/)
      .map((s) => Number(s))
      .filter((n) => Number.isInteger(n) && n > 0 && n !== process.pid);
  } catch {
    return [];
  }
}

/** Command line of a pid via ps — works without /proc (macOS). */
export function psCommand(pid: number): string {
  try {
    return execFileSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8", timeout: 5000 });
  } catch {
    return "";
  }
}

export interface DevServerHoldRecord extends DevServerHoldStatus {
  /** Bounded audit trail of superseded holds (newest first, max 10). */
  history: DevServerHoldStatus[];
}

const HISTORY_LIMIT = 10;

function holdFile(): string {
  return deploymentPaths(updateCenterConfig()).devServerHoldFile;
}

export function readDevServerHold(): DevServerHoldRecord | null {
  return readJsonFile<DevServerHoldRecord>(holdFile());
}

function writeDevServerHold(rec: DevServerHoldRecord): void {
  atomicWriteJson(holdFile(), rec);
}

/** Record → API shape (audit history stays server-side). */
export function toApiHold(rec: DevServerHoldRecord | null): DevServerHoldStatus | null {
  if (!rec) return null;
  const { history: _history, ...api } = rec;
  return api;
}

function archiveCurrent(current: DevServerHoldRecord | null): DevServerHoldStatus[] {
  if (!current) return [];
  const { history: _h, ...prev } = current;
  return [prev, ...(_h ?? [])].slice(0, HISTORY_LIMIT);
}

/* --------------------------------------------------------- process control */

interface ProcInfo {
  pid: number;
  cmdline: string;
}

/** List dev-pipeline processes: cwd MUST be exactly PROJECT_ROOT and the
 *  cmdline must contain one of the markers. The preview server (:3000, cwd
 *  = .next-preview/standalone), the preview supervisor, chat/scheduler
 *  mini-services (different cwd) and this API process itself can never
 *  match. */
export function listDevPipelinePids(): ProcInfo[] {
  const found: ProcInfo[] = [];
  let entries: string[];
  let procAvailable = true;
  try {
    entries = readdirSync("/proc");
  } catch {
    // PORTABILITY (2026-12-30, live Mac deploy incident): no /proc (macOS) —
    // the previous early-return meant stopDevServer() could NEVER stop the
    // dev tier there, so a deploy's pre-verify dev hold found nothing, the
    // old dev server kept :3000, and the operator's next `bun run dev` died
    // with EADDRINUSE. Fall back to lsof: whoever LISTENS on the dev port
    // (SM_DEV_PORT, exported by dev:local for the Mac layout) is the dev
    // tier by construction — but a pid is only reported when its ps command
    // line matches a dev marker, so a stray listener is never killed blind.
    procAvailable = false;
    entries = [];
  }
  if (!procAvailable) {
    for (const pid of pidsListeningOn(DEV_PORT)) {
      const cmdline = psCommand(pid);
      if (cmdline && DEV_PIPELINE_MARKERS.some((m) => cmdline.includes(m))) {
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
    if (cwd !== PROJECT_ROOT || cmdline === "") continue;
    if (DEV_PIPELINE_MARKERS.some((m) => cmdline.includes(m))) {
      found.push({ pid, cmdline });
    }
  }
  return found;
}

/** True when something is listening on the dev port. PORTABILITY
 *  (2026-12-30): SM_DEV_PORT drives the port (sandbox chain: 3002 beside
 *  the :3000 production preview; dev:local hosts: 3000, where the dev tier
 *  IS the app — package.json exports the variable so this stays in sync). */
export async function devPortListening(): Promise<boolean> {
  const { connect } = await import("node:net");
  const devPort = Number(process.env.SM_DEV_PORT ?? 3002);
  return new Promise((resolve) => {
    const sock = connect({ host: "127.0.0.1", port: devPort });
    const done = (v: boolean) => {
      sock.destroy();
      resolve(v);
    };
    sock.setTimeout(1200, () => done(false));
    sock.on("connect", () => done(true));
    sock.on("error", () => done(false));
  });
}

/**
 * Record the hold (reason + actor) and forcibly stop the dev pipeline.
 * The hold is written BEFORE any signal so the supervisor can never race a
 * respawn in the kill window. Returns what happened for the audit log.
 */
export async function stopDevServer(
  actorEmail: string,
  reason: string
): Promise<{ wasRunning: boolean; killedPids: number[]; hold: DevServerHoldRecord }> {
  const current = readDevServerHold();
  const now = new Date().toISOString();

  // Link an in-flight deployment job (the hold is released by ITS outcome).
  let jobId: string | null = null;
  try {
    const state = readJsonFile<{ jobId: string; status: string }>(
      deploymentPaths(updateCenterConfig()).stateFile
    );
    const TERMINAL = ["succeeded", "failed", "failed_rolled_back", "rollback_failed", "cancelled"];
    if (state && !TERMINAL.includes(state.status)) jobId = state.jobId;
  } catch {
    /* no active job */
  }

  const hold: DevServerHoldRecord = {
    active: true,
    reason,
    requestedBy: actorEmail,
    requestedAt: now,
    jobId,
    deploymentOutcome: null,
    releaseKind: null,
    releasedAt: null,
    releasedBy: null,
    history: archiveCurrent(current),
  };
  writeDevServerHold(hold);

  // Forcible stop (SIGTERM, then SIGKILL for survivors).
  const killedPids: number[] = [];
  const wasRunning = (await devPortListening()) || listDevPipelinePids().length > 0;
  if (wasRunning) {
    for (const round of ["SIGTERM", "SIGKILL"] as const) {
      for (const proc of listDevPipelinePids()) {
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
  return { wasRunning, killedPids, hold };
}

/** Ensure the dev supervisor (scripts/dev-supervisor.sh — the designed
 *  keeper of :3002: probes every 10 s, respawns `bun run dev` after two
 *  failures, revives its watchdog partner, HOLD-AWARE) is alive, spawning it
 *  detached when missing.
 *
 *  AUDIT FIX (2026-12-09, found live): the hold-RELEASE paths previously
 *  just wrote the hold file and ASSUMED the supervisor pair was running —
 *  but it is started by an OUT-OF-MACHINE keepalive cron that does not exist
 *  in every sandbox boot, so a pause→resume cycle left :3002 dark forever
 *  with the UI promising "back in ~10–30 s". Every release of the dev hold
 *  now also ensures its keeper exists. The script is single-flight (pidfile
 *  + liveness check → a live instance is untouched) and hold-aware (refuses
 *  to respawn :3002 while a hold is active), so spawning it is always safe.
 *  Sanitized env (env -i) for the same leak reason as the mini-service
 *  healer: this can run inside the preview process whose environment
 *  carries PORT=3000 — the supervisor chain must never inherit it. */
export function ensureDevSupervisor(): void {
  const script = `${PROJECT_ROOT}/scripts/dev-supervisor.sh`;
  if (!existsSync(script)) return; // production layouts have no dev supervisor
  try {
    // PORTABLE (2026-12-29): homedir() instead of the sandbox literal, and a
    // PATH fallback that includes the common Homebrew/bun locations so the
    // spawned supervisor can find `bun` on a Mac as well as on Linux.
    const path = process.env.PATH ?? `/usr/local/bin:/usr/bin:/bin:/opt/homebrew/bin:${homedir()}/.bun/bin`;
    const home = process.env.HOME ?? homedir();
    const deployRoot = process.env.DEPLOYMENT_ROOT ?? "";
    const cmd =
      `cd ${PROJECT_ROOT} && nohup env -i ${deployRoot ? `DEPLOYMENT_ROOT="${deployRoot}" ` : ""}` +
      `PATH="${path}" HOME="${home}" bash scripts/dev-supervisor.sh >> supervisor.log 2>&1 &`;
    const child = spawn("bash", ["-c", cmd], { stdio: "ignore", detached: true });
    child.unref();
  } catch {
    /* best-effort: a failed spawn just means :3002 relies on the platform's
     * own boot chain (or a manual resume) — same as the pre-fix behaviour */
  }
}

/** Manual release: the supervisor may restart :3002 immediately after. */
export function resumeDevServer(actorEmail: string, reason: string | null): DevServerHoldRecord {
  const current = readDevServerHold();
  const now = new Date().toISOString();
  const rec: DevServerHoldRecord = current
    ? {
        ...current,
        active: false,
        releaseKind: "manual-resume",
        releasedAt: now,
        releasedBy: actorEmail,
        reason: reason ?? current.reason,
        history: current.history ?? [],
      }
    : {
        active: false,
        reason,
        requestedBy: null,
        requestedAt: null,
        jobId: null,
        deploymentOutcome: null,
        releaseKind: "manual-resume",
        releasedAt: now,
        releasedBy: actorEmail,
        history: [],
      };
  writeDevServerHold(rec);
  // Release must also ensure the KEEPER exists — otherwise the revival
  // promise ("back in ~10–30 s") silently depends on an out-of-band cron.
  ensureDevSupervisor();
  return rec;
}

/** Stamp the active job onto a live hold (called at deployment creation so
 *  the UI can show "held for job-…"). No-op when no hold is active. */
export function linkHoldToJob(jobId: string): void {
  const current = readDevServerHold();
  if (!current || !current.active || current.deploymentOutcome) return;
  if (current.jobId === jobId) return;
  writeDevServerHold({ ...current, jobId });
}

/**
 * The deployment runner's terminal hook: note the job's OUTCOME on the
 * active hold and release it — the supervisor then restarts :3002. This is
 * the "will not restart until the deployment success/failed noted"
 * contract. Returns true when a hold was released.
 */
export function noteDeploymentOutcomeOnHold(
  jobId: string,
  status: string,
  targetShortSha: string
): boolean {
  const current = readDevServerHold();
  if (!current || !current.active || current.deploymentOutcome) return false;
  writeDevServerHold({
    ...current,
    active: false,
    jobId: current.jobId ?? jobId,
    deploymentOutcome: { jobId, status, targetShortSha, notedAt: new Date().toISOString() },
    releaseKind: "deployment-outcome",
    releasedAt: new Date().toISOString(),
    releasedBy: null,
  });
  // Same audit fix as resumeDevServer: the outcome-noted release must ensure
  // the dev supervisor exists to actually revive :3002 (the runner's finish()
  // path fires on every terminal status — success, failure and rollback).
  ensureDevSupervisor();
  return true;
}

/* ------------------------------------------------------------------ memory */

/** Host memory snapshot (release builds need ~2.6 GB free at peak).
 *  PORTABLE (2026-12-29): Linux reads /proc/meminfo; macOS falls back to
 *  sysctl hw.memsize + vm_stat (both ship with the OS — no dependencies).
 *  The macOS "available" figure (free + inactive pages) is the standard
 *  approximation, fine for this advisory gauge. Null on neither → the UI
 *  keeps its placeholder. */
export function memorySnapshot(): { availableMb: number; totalMb: number } | null {
  try {
    const meminfo = readFileSync("/proc/meminfo", "utf8");
    const avail = Number(/MemAvailable:\s+(\d+) kB/.exec(meminfo)?.[1] ?? NaN);
    const total = Number(/MemTotal:\s+(\d+) kB/.exec(meminfo)?.[1] ?? NaN);
    if (Number.isFinite(avail) && Number.isFinite(total)) {
      return { availableMb: Math.round(avail / 1024), totalMb: Math.round(total / 1024) };
    }
  } catch {
    /* no /proc — macOS branch below */
  }
  try {
    const totalBytes = Number(execFileSync("sysctl", ["-n", "hw.memsize"], { encoding: "utf8" }).trim());
    if (!Number.isFinite(totalBytes) || totalBytes <= 0) return null;
    const vm = execFileSync("vm_stat", [], { encoding: "utf8" });
    const pageSize = Number(/page size of (\d+) bytes/.exec(vm)?.[1] ?? 16384);
    const free = Number(/Pages free:\s+(\d+)/.exec(vm)?.[1] ?? NaN);
    const inactive = Number(/Pages inactive:\s+(\d+)/.exec(vm)?.[1] ?? NaN);
    if (Number.isFinite(free) && Number.isFinite(inactive)) {
      const availableMb = Math.round(((free + inactive) * pageSize) / (1024 * 1024));
      const totalMb = Math.round(totalBytes / (1024 * 1024));
      if (availableMb > 0 && totalMb > 0) return { availableMb, totalMb };
    }
  } catch {
    /* not macOS either — unsupported platform */
  }
  return null;
}

/** Guard used by the stop route: a well-formed reason. */
export function validHoldReason(reason: string): string | null {
  const trimmed = (reason ?? "").trim();
  if (trimmed.length < 8) return "Provide a reason of at least 8 characters — the system records why the dev server was stopped.";
  if (trimmed.length > 500) return "Keep the reason under 500 characters.";
  return null;
}

/** File-existence probe (used by smoke checks; harmless otherwise). */
export function holdFileExists(): boolean {
  return existsSync(holdFile());
}
