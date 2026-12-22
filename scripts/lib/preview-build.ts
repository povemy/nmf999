/**
 * scripts/lib/preview-build.ts — post-incident hardening (2026-11-19
 * "marketplace-warming-up" issue; see marketplace-warmingup.md).
 *
 * Background: the sandbox platform's reboot reprovisions the root
 * node_modules and, in the observed incident, also removed the standalone
 * build's traced dependency store (.next-preview/standalone/node_modules —
 * Turbopack emits server externals there, e.g. @prisma/client). The 03:28
 * build was created when that store existed, so it served DB routes fine;
 * after the 06:21 reboot the store was gone and every DB-backed API route
 * 500'd at module load ("Cannot find module '@prisma/client-<hash>'"),
 * which the shopper app renders as the "Marketplace is warming up" error
 * screen. This module lets the boot/respawn paths detect a gutted
 * standalone build and rebuild it BEFORE serving traffic.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

export const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const STANDALONE_SERVER_JS = join(PROJECT_ROOT, ".next-preview", "standalone", "server.js");
export const STANDALONE_NODE_MODULES = join(PROJECT_ROOT, ".next-preview", "standalone", "node_modules");

const BUILD_LOCK = "/tmp/sm-preview-build.lock";
const BUILD_LOCK_STALE_MS = 15 * 60 * 1000; // a crashed builder's lock must not wedge forever

/**
 * True when the standalone build can plausibly run: server.js exists AND the
 * traced dependency store is present and non-empty. A gutted-but-present
 * build (the incident signature) fails this check while passing the old
 * "server.js exists" check — which is exactly what made the broken build
 * boot silently at 06:21.
 */
export function standaloneIntact(): boolean {
  if (!existsSync(STANDALONE_SERVER_JS)) return false;
  try {
    const entries = readdirSync(STANDALONE_NODE_MODULES);
    return entries.length > 0;
  } catch {
    return false; // missing dir entirely — the incident state
  }
}

function lockHeldAndFresh(): boolean {
  try {
    const st = statSync(BUILD_LOCK);
    if (Date.now() - st.mtimeMs > BUILD_LOCK_STALE_MS) {
      // NOTE: recursive is REQUIRED — rm on a directory without it throws
      // ERR_FS_EISDIR (the first version of this helper leaked the lock on
      // exactly that bug and wedged the whole stack behind a phantom
      // "in-flight build"; see marketplace-warmingup.md §6).
      rmSync(BUILD_LOCK, { force: true, recursive: true });
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** Wait for a concurrent builder to finish (lock released or gone stale).
 *  Returns true if, by the end of the wait, the standalone store is intact. */
function awaitInFlightBuild(log: (msg: string) => void): boolean {
  for (let i = 0; i < 30; i++) {
    if (!lockHeldAndFresh()) break;
    if (i % 10 === 0) log("waiting for the in-flight preview build to finish…");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000); // sleep 5s without busy-burning CPU
  }
  return standaloneIntact();
}

/**
 * Run `bun run build:preview` synchronously. Single-flight across processes
 * via an atomic mkdir lock (another builder inside 15 min → we WAIT for it —
 * a real concurrent builder takes ~20-60 s, far inside the wait budget —
 * rather than declaring failure and letting the supervisor's rapid-fail
 * pacing stall recovery for up to 10 minutes). Bounded: at most one
 * wait-then-build retry, then it reports failure.
 */
export function rebuildPreview(log: (msg: string) => void, depth = 0): boolean {
  try {
    mkdirSync(BUILD_LOCK);
  } catch {
    if (lockHeldAndFresh()) {
      if (depth >= 1) {
        log("WARN: a concurrent preview build is STILL in flight after waiting — giving up this attempt (the caller's supervisor pacing will retry).");
        return standaloneIntact();
      }
      log("another preview build is already in flight (lock held) — waiting for it to finish instead of duplicating work");
      return awaitInFlightBuild(log) || rebuildPreview(log, depth + 1); // builder finished but store still bad → we build now
    }
    // Stale lock removed by lockHeldAndFresh — retry the mkdir.
    try {
      mkdirSync(BUILD_LOCK);
    } catch {
      log("WARN: cannot acquire the preview build lock — proceeding without rebuild");
      return standaloneIntact();
    }
  }

  let ok = false;
  try {
    // MEMORY-SHAPED PREVIEW REBUILD (2026-12-22 OOM postmortem): a COLD
    // post-reboot rebuild running Turbopack compile + the in-build type
    // checker concurrently peaked at ~3.2 GB and was OOM-killed (exit 137,
    // dmesg-confirmed) on this 4 GB sandbox while dev :3002 + the mini
    // services were also starting — the supervisor's rapid-fail pacing then
    // kept the preview dark until manual intervention (the recurring
    // "preview died again" incident). Shape it EXACTLY like the release
    // runner (update-deploy-runner.ts STAGE 4): (1) type-check in its OWN
    // bounded process (the same tsconfig.ci.json scope next build uses),
    // which exits and returns its memory before (2) `next build` runs with
    // NMF_RELEASE_BUILD_NO_TSC=1. Type errors still hard-fail the rebuild —
    // nothing is served unchecked. Manual `bun run build:preview` keeps the
    // full in-build check (max strictness for human-invoked builds).
    log("preview type gate: tsc -p tsconfig.ci.json --noEmit (bounded process; memory-shaped rebuild).");
    const gate = spawnSync("bunx", ["tsc", "-p", "tsconfig.ci.json", "--noEmit"], {
      cwd: PROJECT_ROOT,
      encoding: "utf8",
      timeout: 600_000,
    });
    if (gate.stdout) process.stdout.write(gate.stdout);
    if (gate.stderr) process.stderr.write(gate.stderr);
    if (gate.status !== 0) {
      log(`FATAL: preview type gate failed (tsc exited ${gate.status ?? "signal"}) — not building a type-broken preview.`);
      return false;
    }
    log("rebuilding the production preview (bun run build:preview)…");
    const rc = spawnSync("bun", ["run", "build:preview"], {
      cwd: PROJECT_ROOT,
      encoding: "utf8",
      timeout: 300_000,
      env: { ...process.env, NMF_RELEASE_BUILD_NO_TSC: "1" },
    });
    if (rc.stdout) process.stdout.write(rc.stdout);
    if (rc.stderr) process.stderr.write(rc.stderr);
    if (rc.status !== 0) {
      log("FATAL: bun run build:preview exited non-zero — preview cannot be restored automatically.");
    }
    ok = standaloneIntact();
    if (!ok && rc.status === 0) {
      log("FATAL: build completed but the standalone traced store is STILL missing — unexpected; inspect .next-preview/standalone.");
    }
  } finally {
    try {
      // recursive is REQUIRED for a directory (see lockHeldAndFresh note).
      rmSync(BUILD_LOCK, { force: true, recursive: true });
    } catch {
      /* best-effort */
    }
  }
  return ok;
}
