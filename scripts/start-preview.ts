/**
 * start-preview.ts — PHASE 3/6.3-6.4 (master preview-stability task):
 * start the PRODUCTION PREVIEW server on 127.0.0.1:3000.
 *
 * What it does (idempotent, single-flight via port probe):
 *   1. Loads `.env` into the child's environment (the standalone Next server
 *      does NOT auto-load .env — unlike `next dev`, `node standalone/server.js`
 *      has no env-file support; missing keys crash Prisma at first query).
 *   2. Spawns `node .next-preview/standalone/server.js` with:
 *        NODE_ENV=production, PORT=3000, HOSTNAME=127.0.0.1,
 *        PREVIEW_OPAQUE_COMPAT=1  (the narrowly-scoped opaque-origin CORS
 *        exception for the sandboxed IDE preview iframe — see src/proxy.ts
 *        PHASE-5 comment; a real deployment never sets this flag).
 *      NO development NODE_OPTIONS --require patch is inherited — the dev
 *      cross-site guard is dev-only and prod does not need (or want) it.
 *   3. Writes the child pid to /tmp/sm-preview.pid for stop/respawn targeting.
 *   4. Refuses to double-start: if 127.0.0.1:3000 already answers HTTP, logs
 *      and exits 0.
 *
 * The child runs detached (unref'd) and is owned/supervised by
 * scripts/preview-supervisor.sh (probe every 10 s, respawn after 2 failures,
 * rapid-fail backoff with loud FATAL logging — never an infinite silent loop).
 *
 * PORT NOTE (deliberate deviation from the task's suggested 3001, documented
 * in PREVIEW_MODE_DOCUMENTATION.md): the platform gateway (:81, root-owned,
 * unmodifiable) routes ALL default traffic to 127.0.0.1:3000 — so the
 * PRODUCTION PREVIEW server takes port 3000 (what the IDE preview sees), and
 * `next dev` moves to loopback port 3002 (SM_DEV_PORT overrides). The repo's
 * own Caddyfile F-06 comment already designated :3002 as the internal dev
 * port, so this is the layout the repo's ops model anticipated.
 *
 * Security: NEVER prints secret values — logs key names and status only.
 */
import { spawn, execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { standaloneIntact, rebuildPreview, STANDALONE_SERVER_JS } from "./lib/preview-build";

const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SERVER_JS = STANDALONE_SERVER_JS;
const PID_FILE = "/tmp/sm-preview.pid";
const PREVIEW_PORT = Number(process.env.SM_PREVIEW_PORT || 3000);

function log(msg: string): void {
  console.log(`[start-preview] ${msg}`);
}

/** Parse .env into env vars WITHOUT printing values; existing env wins. */
function loadDotEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  const p = join(PROJECT_ROOT, ".env");
  if (!existsSync(p)) return out;
  for (const line of readFileSync(p, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z][A-Z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    const key = m[1];
    let val = m[2];
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

/** Cheap TCP liveness probe for the preview port. */
function portAnswering(): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = createConnection({ host: "127.0.0.1", port: PREVIEW_PORT, timeout: 600 });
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

async function main(): Promise<number> {
  if (!existsSync(SERVER_JS)) {
    // 2026-12-07 reboot fix: the platform reboot can wipe .next-preview
    // ENTIRELY (not just gut the traced store). Rebuild instead of FATAL —
    // this is the respawn/self-heal path, so nothing is serving from
    // .next-preview while we rebuild. Single-flight via the rebuildPreview
    // build lock (a concurrent healer WAITS rather than double-building).
    log("production preview build MISSING ENTIRELY (.next-preview wiped by a platform reboot) — rebuilding before spawning…");
    const rebuilt = rebuildPreview(log);
    if (!rebuilt) {
      log("FATAL: could not rebuild the production preview — not spawning a server that will 500 every DB route. The supervisor will retry with its rapid-fail pacing.");
      return 1;
    }
  }

  // Post-incident hardening (marketplace-warmingup.md): a gutted build
  // (server.js present, traced node_modules STRIPPED by a platform reboot)
  // boots fine and then 500s every DB route at module load — the exact
  // 2026-11-19 "Marketplace is warming up" incident. This is the respawn
  // path (the supervisor invokes us when the port is dead or the wedged
  // server was killed), so rebuilding here is safe: nothing is serving from
  // .next-preview while we rebuild.
  if (!standaloneIntact()) {
    log("standalone traced store missing — the build was gutted (platform reboot) — rebuilding before spawning the server…");
    const rebuilt = rebuildPreview(log);
    if (!rebuilt) {
      log("FATAL: could not restore the standalone build — not spawning a server that will 500 every DB route. The supervisor will retry with its rapid-fail pacing.");
      return 1;
    }
  }

  if (await portAnswering()) {
    log(`port ${PREVIEW_PORT} already answering — preview server already running; no double start.`);
    return 0;
  }

  const env = {
    ...process.env, // PATH etc.
    ...loadDotEnv(), // .env keys (SUPABASE_*, CRON_SECRET, …)
    NODE_ENV: "production",
    PORT: String(PREVIEW_PORT),
    HOSTNAME: "127.0.0.1",
    PREVIEW_OPAQUE_COMPAT: "1",
  };
  delete env.NODE_OPTIONS; // NEVER inherit the dev-only --require preload patch

  // ADMIN UPDATE CENTER: stamp the RUNNING build's git commit into the child
  // env — /api/admin/updates/check reports it as the truthful "currently
  // running" version (falls back to the active-release pointer / git HEAD
  // when absent). Never secret-bearing; 40-hex or empty.
  try {
    env.BUILD_GIT_SHA = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: PROJECT_ROOT,
      encoding: "utf8",
      timeout: 5000,
      // Piped stderr: without an explicit stdio, execFileSync forwards the
      // child's stderr into OUR stderr — which the deployment runner tees
      // into the job log. This probe is EXPECTED to fail silently in a
      // release-dir deployment (no .git there); it must not print
      // "fatal: not a git repository…" into the operator's log.
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch {
    /* no git checkout (release-dir deployment) — the deployment runner
       passes its own BUILD_GIT_SHA via env, which the spread above keeps */
  }

  const child = spawn("node", [SERVER_JS], {
    cwd: join(PROJECT_ROOT, ".next-preview", "standalone"),
    env,
    stdio: ["ignore", "inherit", "inherit"],
    detached: true,
  });
  child.unref();

  try {
    writeFileSync(PID_FILE, String(child.pid));
  } catch {
    /* pidfile best-effort — supervisor falls back to port probes */
  }
  log(`production preview server spawned (pid ${child.pid}) on 127.0.0.1:${PREVIEW_PORT} — NODE_ENV=production, PREVIEW_OPAQUE_COMPAT=1, env keys from .env loaded.`);

  // Wait briefly so callers (ensure-preview-stack) can confirm it came up.
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 500));
    if (await portAnswering()) {
      log(`preview server answering on :${PREVIEW_PORT} after ${((i + 1) * 0.5) | 0}s`);
      return 0;
    }
    try {
      process.kill(child.pid, 0); // throws once the child has died
    } catch {
      log("FATAL: preview server process died during startup — see preview.log for the crash trace.");
      return 1;
    }
  }
  log("WARN: preview server not answering yet after 10 s — supervisor will keep probing.");
  return 0;
}

process.exit(await main());
