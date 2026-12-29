/**
 * ensure-preview-stack.ts — PHASE 6.3/6.4 (master preview-stability task).
 *
 * Idempotent, NON-FATAL gate wired into the `dev` npm script (so the sandbox
 * boot's `bun run dev` brings the whole stack up in the right order): it
 * guarantees the PRODUCTION PREVIEW server on 127.0.0.1:3000 and its
 * supervisor are running, WITHOUT rebuilding anything, and without ever
 * blocking or killing the dev server that follows it in the script chain.
 *
 * Why port 3000 (deviation from the task's suggested 3001, fully documented
 * in PREVIEW_MODE_DOCUMENTATION.md): the platform gateway (:81 — root-owned,
 * unmodifiable from this user) hardwires its default route to 127.0.0.1:3000.
 * The IDE preview therefore ALWAYS lands on whatever serves :3000 — so the
 * production preview server takes that port, and `next dev` moves to
 * loopback :3002 (SM_DEV_PORT overrides). The repo Caddyfile's F-06 comment
 * already designates :3002 as the internal dev port.
 *
 * Cases:
 *   • Build wiped/gutted AND :3000 dark (platform reboot) → launch the
 *     DETACHED self-heal chain (start-preview.ts, which REBUILDS first, then
 *     the supervisor) and exit 0 — boot stays fast, preview restores itself
 *     in ~1-2 min (logs to preview.log). This is the 2026-12-07 reboot fix:
 *     the old code only warned on a missing build, so every platform reboot
 *     left the preview dark until someone ran build:preview by hand.
 *   • :3000 already answering → supervisor liveness check, exit 0.
 *   • Build gutted while :3000 answers → loud warn (cannot rebuild under a
 *     live server), exit 0.
 *
 * NEVER prints secret values.
 */
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { standaloneIntact, STANDALONE_SERVER_JS } from "./lib/preview-build";

const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SERVER_JS = STANDALONE_SERVER_JS;
const SUP_PID_FILE = "/tmp/sm-preview-supervisor.pid";

function log(msg: string): void {
  console.log(`[ensure-preview-stack] ${msg}`);
}

function portAnswering(): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = createConnection({ host: "127.0.0.1", port: 3000, timeout: 600 });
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

/** pid alive AND its command line mentions the marker (pid-reuse-safe).
 *  Portable: /proc on Linux; `ps -p <pid> -o command=` on macOS and other
 *  Unices without /proc. */
function pidAliveAs(pid: string, marker: string): boolean {
  try {
    process.kill(Number(pid), 0);
  } catch {
    return false;
  }
  try {
    const cmdline = readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ");
    if (cmdline.includes(marker)) return true;
  } catch {
    /* no /proc (macOS) — fall through to ps */
  }
  try {
    const out = execFileSync("ps", ["-p", pid, "-o", "command="], { encoding: "utf8" });
    return out.includes(marker);
  } catch {
    return false;
  }
}

/** Durable detached launcher: `bash -c 'cd <dir> && nohup <cmd> >> log 2>&1 &'`.
 *  NOTE: for COMPOUND commands pass a quoted `bash -c '…'` string — otherwise
 *  the `>> log` redirect binds only to the LAST pipeline segment (shell
 *  precedence) and the earlier segments' output is lost. */
function launchDetached(command: string, logFile: string): void {
  const child = spawn("bash", ["-c", `cd ${PROJECT_ROOT} && nohup ${command} >> ${logFile} 2>&1 &`], {
    stdio: "ignore",
    detached: true,
  });
  child.unref();
}

async function main(): Promise<number> {
  // PHASE 3/5: provision production-mandatory secrets FIRST (idempotent,
  // sandbox values) — the standalone server's boot guard is fatal without
  // them and this keeps the stack self-healing after a sandbox .env reset.
  try {
    const rc = spawnSync("bun", ["run", "scripts/ensure-preview-secrets.ts"], { cwd: PROJECT_ROOT, encoding: "utf8" });
    if (rc.stdout) process.stdout.write(rc.stdout);
    if (rc.status !== 0) log("WARN: ensure-preview-secrets reported a problem — preview boot may fail; see its output above.");
  } catch {
    log("WARN: ensure-preview-secrets could not run — preview boot may fail.");
  }

  const portUp = await portAnswering();

  if (!existsSync(SERVER_JS) && !portUp) {
    // Wiped-entirely case (the 2026-12-07 reboot signature). Delegated to the
    // detached self-heal chain below — never block the dev-server boot on a
    // ~1-2 min production build.
    log(
      ":3000 dark AND production preview build WIPED ENTIRELY (.next-preview removed by a platform reboot) — launching detached self-heal (rebuild → start → supervisor; see preview.log). Dev continues on :3002.",
    );
    launchDetached("bash -c 'bun run scripts/start-preview.ts && bash scripts/preview-supervisor.sh'", "preview.log");
    return 0;
  }

  if (!standaloneIntact()) {
    if (portUp) {
      // Something is already serving :3000 from a gutted/missing build (it can
      // only be 500ing DB routes). Do NOT rebuild under it — replacing
      // .next-preview under a live server can crash it mid-chunk-read. Loud,
      // actionable:
      log("WARN: standalone build MISSING/GUTTED but :3000 is answering — the running preview server is almost certainly 500ing every DB route (\"Marketplace is warming up\" in the panel). Recover with: bun run preview:stop && bun run build:preview && bun run preview:start (the supervisor will also self-heal via start-preview's rebuild). Dev continues on :3002.");
    } else {
      // Gutted-but-present build (the 2026-11-19 incident shape): rebuild via
      // the same detached self-heal chain — non-blocking for the boot path.
      log(":3000 dark AND standalone traced store gutted (platform reboot) — launching detached self-heal (rebuild → start → supervisor; see preview.log).");
      launchDetached("bash -c 'bun run scripts/start-preview.ts && bash scripts/preview-supervisor.sh'", "preview.log");
      return 0;
    }
  }

  if (await portAnswering()) {
    log(":3000 answering — production preview already serving; dev will bind :3002.");
  } else {
    log(":3000 dark — starting production preview server (reuses .next-preview; start-preview itself rebuilds first if the traced store was stripped)…");
    launchDetached("bun run scripts/start-preview.ts", "preview.log");
    for (let i = 0; i < 24; i++) {
      await new Promise((r) => setTimeout(r, 500));
      if (await portAnswering()) break;
    }
    if (await portAnswering()) {
      log(":3000 answering — production preview is live.");
    } else {
      log("WARN: :3000 not answering after 12 s — check preview.log; the supervisor will keep retrying.");
    }
  }

  // Supervisor liveness (single-flight by its own pidfile; revive if dead).
  let supAlive = false;
  try {
    if (existsSync(SUP_PID_FILE)) {
      supAlive = pidAliveAs(readFileSync(SUP_PID_FILE, "utf8").trim(), "preview-supervisor");
    }
  } catch {
    supAlive = false;
  }
  if (!supAlive) {
    launchDetached("bash scripts/preview-supervisor.sh", "preview.log");
    log("preview-supervisor launched (10 s probes, 2-failure respawn, rapid-fail backoff).");
  } else {
    log("preview-supervisor already running.");
  }
  return 0;
}

process.exit(await main());
