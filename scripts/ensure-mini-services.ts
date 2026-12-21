/**
 * ensure-mini-services.ts — reboot-resilience for the sandbox mini services
 * (2026-12-07 reboot fix).
 *
 * WHY: the platform's periodic sandbox reboot (~06:21 maintenance window —
 * observed 2026-11-19 and 2026-12-07) restores the project from a git
 * snapshot, so every gitignored artifact is wiped: the production preview
 * build (.next-preview — handled by ensure-preview-stack/start-preview) AND
 * the mini services' node_modules + state. Nothing in the old boot path
 * restarted the mini services at all — after every reboot the chat hub
 * (:3003) and the expiry scheduler (:3005, which also runs the mock-courier
 * tracking ticks and the order auto-receipt/auto-complete sweeps) stayed
 * dead until manually relaunched.
 *
 * WHAT (idempotent, NON-BLOCKING — wired into the `dev` script chain so the
 * sandbox boot's `bun run dev` brings them up):
 *   • For each known mini service: TCP-probe its fixed port; if answering,
 *     it is already running → skip (single-flight by port).
 *   • If dark → launch ONE detached healer per service (atomic mkdir
 *     lockfile, 3-minute freshness — a second concurrent ensure run, e.g.
 *     the scheduler's own dev-supervisor, never double-spawns):
 *       cd mini-services/<name> && bun install --silent && exec bun run dev
 *     output appended to /tmp/<name>-service.log.
 *   • Always exits 0 — mini-service health must never block the dev server.
 *
 * Ports are FIXED BY DESIGN (gateway XTransformPort routing + service
 * READMEs): chat-service 3003 (socket.io public listener; the scheduler's
 * dev-supervisor also watches it), expiry-scheduler 3005 (30 s cron rail).
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { createConnection } from "node:net";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const MINI_ROOT = join(PROJECT_ROOT, "mini-services");

/** dir name → { fixed public port, headroom-hold id }. Add future services here. */
const SERVICES: { dir: string; port: number; holdId: string }[] = [
  { dir: "chat-service", port: 3003, holdId: "chat" },
  { dir: "expiry-scheduler", port: 3005, holdId: "scheduler" },
  { dir: "image-worker", port: 3006, holdId: "imageworker" },
];

/** A healer window this long suppresses duplicate launches (install + boot
 *  takes seconds; 3 min is a generous ceiling, after which a retry is OK). */
const HEAL_FRESH_MS = 3 * 60_000;

function log(msg: string): void {
  console.log(`[ensure-mini-services] ${msg}`);
}

function portAnswering(port: number): Promise<boolean> {
  // 3-stage audit fix (W1-1): a single 600 ms probe false-negatived under load
  // and re-fired a healer BESIDE the live instance (the duplicate-scheduler
  // incident's ignition). Probe up to 3 times with short gaps before a verdict
  // — a dark verdict must only follow a CONSISTENTLY unanswering port.
  return probeOnce(port).then(async (up) => {
    if (up) return true;
    await sleep(500);
    if (await probeOnce(port)) return true;
    await sleep(700);
    return probeOnce(port);
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function probeOnce(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = createConnection({ host: "127.0.0.1", port, timeout: 600 });
    sock.once("connect", () => {
      sock.destroy();
      resolve(true);
    });
    sock.once("error", () => resolve(false));
    sock.once("timeout", () => {
      sock.destroy();
      resolve(false);
    });
  });
}

/** Atomic-heal lock: a fresh /tmp/sm-svc-<name>.heal dir means a healer is
 *  (recently) in flight. Stale locks (> HEAL_FRESH_MS) are removed — a
 *  crashed healer must not wedge revival forever (same pattern as the
 *  preview build lock, including the recursive-rm-on-a-directory rule). */
function tryAcquireHealLock(name: string): boolean {
  const lock = `/tmp/sm-svc-${name}.heal`;
  try {
    mkdirSync(lock);
    return true;
  } catch {
    try {
      const st = statSync(lock);
      if (Date.now() - st.mtimeMs > HEAL_FRESH_MS) {
        rmSync(lock, { force: true, recursive: true });
        try {
          mkdirSync(lock);
          return true;
        } catch {
          return false;
        }
      }
    } catch {
      /* lock vanished between mkdir and stat — retry below */
    }
    try {
      mkdirSync(lock);
      return true;
    } catch {
      return false;
    }
  }
}

/** True while the Update Center holds this service down for deployment
 *  headroom (active pause — "Pause for deployment", 2026-12-09). A release
 *  build needs ~2.6 GB free and an admin may pause the chat hub / scheduler
 *  to get it; reviving them here would silently undo that. Read errors →
 *  false: a missing/unreadable hold file must never wedge revival. The
 *  deployment root lives OUTSIDE the project tree (same default as
 *  src/lib/update-center/config.ts — platform reboots git-restore the
 *  checkout, not runtime state). */
function holdActive(holdId: string): boolean {
  try {
    const root = resolve(
      process.env.DEPLOYMENT_ROOT ?? join(PROJECT_ROOT, "..", ".nomofee-deployments")
    );
    const raw = readFileSync(join(root, "state", "service-holds.json"), "utf8");
    const holds = JSON.parse(raw) as Record<string, { active?: unknown }>;
    return holds?.[holdId]?.active === true;
  } catch {
    return false;
  }
}

/** Durable detached healer: bun install (node_modules was wiped by the
 *  reboot) then `bun run dev` (bun --hot index.ts) in the service dir. */
function launchHealer(dir: string): void {
  const absDir = join(MINI_ROOT, dir);
  const logFile = `/tmp/${dir}-service.log`;
  const cmd = `cd ${absDir} && nohup bash -c 'bun install --silent && exec bun run dev' >> ${logFile} 2>&1 &`;
  const child = spawn("bash", ["-c", cmd], { stdio: "ignore", detached: true });
  child.unref();
}

async function main(): Promise<number> {
  for (const svc of SERVICES) {
    const absDir = join(MINI_ROOT, svc.dir);
    if (!existsSync(join(absDir, "package.json"))) {
      log(`WARN: mini-services/${svc.dir} has no package.json — skipping (checked port :${svc.port}).`);
      continue;
    }
    if (await portAnswering(svc.port)) {
      log(`:${svc.port} (${svc.dir}) answering — already running.`);
      continue;
    }
    if (holdActive(svc.holdId)) {
      log(`:${svc.port} (${svc.dir}) dark but HELD by the Update Center (deployment headroom) — standing down.`);
      continue;
    }
    if (!tryAcquireHealLock(svc.dir)) {
      log(`:${svc.port} (${svc.dir}) dark but a healer is already in flight — standing down.`);
      continue;
    }
    log(`:${svc.port} (${svc.dir}) dark — launching detached healer (bun install + bun run dev; log /tmp/${svc.dir}-service.log).`);
    launchHealer(svc.dir);
  }
  log("mini-service ensure pass complete.");
  return 0;
}

process.exit(await main());
