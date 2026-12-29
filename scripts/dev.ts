/**
 * scripts/dev.ts — environment-adaptive dev entry (2026-12-29 portability pass).
 * ----------------------------------------------------------------------------
 * ONE command, two behaviours — `bun run dev` does the right thing wherever
 * the checkout lives, with no per-machine script editing:
 *
 *   • z.ai preview sandbox (platform markers in the environment, or
 *     SM_PREVIEW_STACK=1) → routes to `dev:sandbox`: the full self-heal
 *     chain (production preview on :3000 + supervisor, memory-sequenced
 *     rebuild wait, mini-services, dev tier on :3002, dev-bundle guard
 *     preload). Byte-identical semantics to the previous single `dev`
 *     script — AGENTS.md Rule 4's "ONE command resurrection" keeps working.
 *
 *   • everywhere else (a local Mac, a VPS, plain Linux) → routes to
 *     `dev:local`: ensure-env + mini-services + `next dev` on :3000. No
 *     sandbox preview tier, no /proc-dependent supervisors, no guard
 *     preload — the ports line up with every default in the stack
 *     (app :3000, chat hub :3003, scheduler :3005, image worker :3006).
 *
 * Override precedence: SM_PREVIEW_STACK=1 forces the sandbox chain on ANY
 * host; SM_PREVIEW_STACK=0 forces the plain chain even on the sandbox.
 * Detection failure direction is safe: a missed marker just runs the plain
 * chain — the preview tier stays dark and visibly so, never half-broken.
 */
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/** z.ai platform markers — present in every z.ai shell, absent on local
 *  machines and servers. Any one of them is conclusive. */
const SANDBOX_MARKERS = [
  "ZCODE_SESSION_ID",
  "ZCODE_EXECPATH",
  "ZCODE_PROJECT_DIR",
  "ZAI_TASK",
  "ZAI_CHAT_KEY",
] as const;

function sandboxWanted(): boolean {
  const flag = process.env.SM_PREVIEW_STACK;
  if (flag === "1") return true;
  if (flag === "0") return false;
  return SANDBOX_MARKERS.some((m) => !!process.env[m]);
}

const script = sandboxWanted() ? "dev:sandbox" : "dev:local";
console.log(`[dev] routing to ${script} (host detected as ${sandboxWanted() ? "z.ai preview sandbox" : "local"})`);

const result = spawnSync("bun", ["run", script], { cwd: ROOT, stdio: "inherit" });
process.exit(result.status ?? 1);
