/**
 * scripts/wait-preview-build.ts — post-reboot memory sequencing
 * (2026-12-22 OOM postmortem; see preview.log's "build:preview exited
 * non-zero" FATAL and dmesg's oom-kill of the cold rebuild).
 *
 * WHY THIS EXISTS: after a platform reboot the `dev` script chain brings
 * everything up AT ONCE: ensure-preview-stack fires a DETACHED preview
 * rebuild (a cold ~2–3 GB process), while ensure-mini-services (4 bun
 * services) and `next dev` :3002 (another ~0.5–1 GB) start in parallel.
 * On this 4 GB sandbox that contention OOM-killed the rebuild (exit 137)
 * — the supervisor's rapid-fail pacing then kept the preview dark until
 * manual intervention. That is the recurring "the preview died again"
 * incident. This waiter sequences the boot: while a preview rebuild is
 * in flight, the dev tier + mini services WAIT (bounded) so the rebuild
 * gets the memory it needs.
 *
 * CONTRACT (bounded, ALWAYS exit 0 — the dev tier is never blocked forever):
 *   • :3000 answering → exit immediately (zero cost in the normal case).
 *   • :3000 dark, no lock after a short grace → exit (the detached
 *     self-heal chain may not have reached its lock yet; the supervisor
 *     owns retries in every dark case — this script never gates forever).
 *   • lock held (a rebuild is genuinely in flight) → poll 5 s until the
 *     preview binds or the lock clears (then a short settle window for
 *     the server spawn). Budget default 6 min — a shaped cold rebuild is
 *     tsc gate ~1 min + compile ~1–2 min, well inside it.
 *     WAIT_PREVIEW_BUILD_MAX_S overrides the budget (drills).
 */
import { existsSync, statSync } from "node:fs";
import { createConnection } from "node:net";

const BUILD_LOCK = "/tmp/sm-preview-build.lock";
// Same freshness rule as scripts/lib/preview-build.ts — a lock older than
// this is a crashed builder's phantom and must not wedge the dev tier.
const LOCK_STALE_MS = 15 * 60 * 1000;
const MAX_WAIT_S = Number(process.env.WAIT_PREVIEW_BUILD_MAX_S ?? 360);
// The detached self-heal chain needs a few seconds to reach its lock
// (ensure-preview-stack spawns it then exits; start-preview runs its own
// preamble before rebuildPreview mkdirs the lock).
const GRACE_FOR_LOCK_S = 30;
// After the lock clears, start-preview is already spawning the server —
// this settle window lets it bind before we release the dev tier.
const SETTLE_S = 20;

function log(msg: string): void {
  console.log(`[wait-preview-build] ${msg}`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function portAnswering(port: number): Promise<boolean> {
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

/** Read-only liveness check (never deletes — the builder owns the lock
 *  lifecycle; a stale lock is simply not waited on). */
function lockHeld(): boolean {
  try {
    const st = statSync(BUILD_LOCK);
    return Date.now() - st.mtimeMs <= LOCK_STALE_MS;
  } catch {
    return false;
  }
}

async function main(): Promise<number> {
  if (await portAnswering(3000)) {
    log(":3000 answering — preview already live; no wait.");
    return 0;
  }

  // Grace: give the detached self-heal chain a moment to create its lock.
  const graceEnd = Date.now() + GRACE_FOR_LOCK_S * 1000;
  while (Date.now() < graceEnd && !lockHeld()) {
    if (await portAnswering(3000)) {
      log(":3000 answered during the lock grace — preview live; no wait.");
      return 0;
    }
    await sleep(2000);
  }
  if (!lockHeld()) {
    if (existsSync(BUILD_LOCK)) {
      log(":3000 dark, lock STALE (crashed builder) — proceeding; the supervisor owns recovery.");
    } else {
      log(":3000 dark with no rebuild in flight after the grace — proceeding; the supervisor owns recovery.");
    }
    return 0;
  }

  log(`preview rebuild in flight (lock held) — holding the dev tier + mini services until it completes (bounded ${MAX_WAIT_S}s).`);
  const deadline = Date.now() + MAX_WAIT_S * 1000;
  while (Date.now() < deadline) {
    if (await portAnswering(3000)) {
      log(":3000 answering — preview live; releasing the dev tier.");
      return 0;
    }
    if (!lockHeld()) {
      const settleEnd = Date.now() + SETTLE_S * 1000;
      while (Date.now() < settleEnd) {
        if (await portAnswering(3000)) {
          log(":3000 answered during the settle window — preview live.");
          return 0;
        }
        await sleep(2000);
      }
      log("build lock released but :3000 still dark — proceeding (supervisor pacing owns the retry).");
      return 0;
    }
    await sleep(5000);
  }
  log(`WARN: budget exhausted with the rebuild still in flight — proceeding (rare; report if seen).`);
  return 0;
}

process.exit(await main());
