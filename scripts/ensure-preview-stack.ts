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
 *   • Build missing (.next-preview/standalone/server.js) → loud one-line
 *     warning, exit 0 (dev continues; preview will 502 until
 *     `bun run build:preview` has been run once).
 *   • :3000 already answering → supervisor liveness check, exit 0.
 *   • :3000 dark → start the preview server via start-preview.ts (detached,
 *     logs to preview.log), then start preview-supervisor.sh (detached,
 *     single-flight pidfile).
 *
 * NEVER prints secret values.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { standaloneIntact, rebuildPreview, STANDALONE_SERVER_JS } from "./lib/preview-build";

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

/** pid alive AND its cmdline mentions the marker (pid-reuse-safe). */
function pidAliveAs(pid: string, marker: string): boolean {
  try {
    process.kill(Number(pid), 0);
    const cmdline = readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ");
    return cmdline.includes(marker);
  } catch {
    return false;
  }
}

/** Durable detached launcher: `bash -c 'cd <dir> && nohup <cmd> >> log 2>&1 &'`. */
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

  if (!existsSync(SERVER_JS)) {
    log("production preview build MISSING (.next-preview/standalone/server.js) — IDE preview will show the gateway error page until `bun run build:preview` runs once. Dev server continues on :3002.");
    return 0; // non-fatal by design — dev must still boot
  }

  // Post-incident hardening (marketplace-warmingup.md): the 2026-11-19 reboot
  // stripped .next-preview/standalone/node_modules (Turbopack's traced server
  // externals live there, e.g. @prisma/client) while leaving server.js intact —
  // the old "server.js exists" check booted that gutted build and every DB
  // route 500'd at module load. Validate the traced store too.
  const portUp = await portAnswering();
  if (!standaloneIntact()) {
    if (portUp) {
      // Something is already serving :3000 from a gutted build (it can only be
      // 500ing DB routes). Do NOT rebuild under it — replacing .next-preview
      // under a live server can crash it mid-chunk-read. Loud, actionable:
      log("WARN: standalone traced store MISSING but :3000 is answering — the running preview server is almost certainly 500ing every DB route (\"Marketplace is warming up\" in the panel). Recover with: bun run preview:stop && bun run build:preview && bun run preview:start (the supervisor will also self-heal via start-preview's rebuild). Dev continues on :3002.");
    } else {
      log(":3000 dark AND standalone traced store missing — rebuilding the production preview before starting it (platform reboot stripped it)…");
      const rebuilt = rebuildPreview(log);
      if (!rebuilt) {
        log("WARN: rebuild failed — the preview server will start from the existing (broken) build; the supervisor will keep retrying. See preview.log.");
      }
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
