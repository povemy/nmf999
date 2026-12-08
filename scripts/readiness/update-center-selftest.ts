/**
 * update-center-selftest.ts — Admin Update Center failure-simulation suite.
 * ----------------------------------------------------------------------------
 * Runs the REAL deployment runner (scripts/update-deploy-runner.ts) through
 * seven scenarios in an ISOLATED deployment root against a local bare
 * "fake GitHub" remote — hermetic:
 *
 *   • NO live service restarts — safe mode (UPDATE_CENTER_SAFE_MODE=1):
 *     activation + restarts + rollback restarts are simulated; the stage-8
 *     health probes are read-only HTTP GETs against the running stack.
 *   • NO network — the fake remote is a bare clone of the local checkout
 *     with a GITHUB-LIKE ref layout (refs/heads/* + refs/tags/* ONLY — no
 *     refs/remotes/*), which is exactly what a --mirror clone from GitHub
 *     looks like. This deliberately exercises the branchTip() fallback in
 *     src/lib/update-center/github.ts (see its ref-layout note).
 *   • The live checkout, the default deployment root (~/.nomofee-deployments)
 *     and its mirror are NEVER touched.
 *
 * Scenario matrix (job ids job-selftest-s<n>-<rand>):
 *   S1 SIM_FAIL=fetching     → failed @ fetching      (live untouched)
 *   S2 SIM_FAIL=preparing    → failed @ preparing     (live untouched; first-use mirror clone path)
 *   S3 SIM_FAIL=dependencies → failed @ dependencies  (live untouched)
 *   S4 SIM_FAIL=building     → failed @ building      (live untouched)
 *   S5 SIM_FAIL=restarting   → failed_rolled_back     (previous release restored + verified)
 *   S6 SIM_FAIL=rollback     → rollback_failed        (critical manual-intervention path)
 *   S7 (no injection)        → succeeded              (safe-mode drill)
 *
 * S5–S7 run the REAL frozen install + production build in the isolated
 * release dir (~1–4 min each); S1–S4 fail before any heavy stage.
 *
 * Per scenario the suite asserts: final status, failed stage, per-stage
 * statuses, rollback outcome, history entry, lock released, sanitized log
 * (no credential patterns, no /home/<user>/ paths — the same scrub the API
 * applies), backup + standalone-build artifacts for post-build scenarios,
 * and that the active-release pointer was NEVER flipped (safe mode).
 *
 * Usage:  bun scripts/readiness/update-center-selftest.ts [--keep] [--root=/tmp/...]
 * Exit:   0 all pass · 1 any failure (CI-able). Job ids embed "selftest" so
 *         the ActivityLog audit rows the runner writes are identifiable.
 */

/* Pin the isolated context BEFORE importing the lib: config.ts computes
 * PROJECT_ROOT at module scope (reads NMF_PROJECT_ROOT) and caches the
 * config on the first updateCenterConfig() call (reads DEPLOYMENT_ROOT /
 * GITHUB_REMOTE_URL / UPDATE_*). Under `bun scripts/readiness/…` the
 * import.meta.dirname fallback resolves the same project root, but the
 * explicit pin keeps the process deterministic. */
process.env.NMF_PROJECT_ROOT = process.env.NMF_PROJECT_ROOT || import.meta.dirname + "/../..";
process.env.DEPLOYMENT_ROOT = process.argv.find((a) => a.startsWith("--root="))?.slice(7)
  ?? `/tmp/nmf-uc-selftest-${Date.now().toString(36)}`;
process.env.GITHUB_REMOTE_URL = process.env.DEPLOYMENT_ROOT + "-remote";
process.env.GITHUB_BRANCH = "main";
process.env.UPDATE_CENTER_SAFE_MODE = "1";
process.env.UPDATE_VERIFY_DEV_OFFLINE = "0"; // the dev sandbox legitimately runs :3002
delete process.env.UPDATE_SIMULATE_FAILURE;
delete process.env.BUILD_GIT_SHA;

const KEEP = process.argv.includes("--keep");
const ROOT = process.env.DEPLOYMENT_ROOT;
const FAKE_GH = process.env.GITHUB_REMOTE_URL;

const { PROJECT_ROOT, ensureDeploymentRoot, deploymentPaths, updateCenterConfig } = await import("../../src/lib/update-center/config");
const { acquireDeploymentLock, freshStages, writeDeploymentState, readDeploymentState, releaseDeploymentLock } = await import("../../src/lib/update-center/state");
const { fetchMirror, changelogSnapshot, branchTip } = await import("../../src/lib/update-center/github");
const { readJobLog } = await import("../../src/lib/update-center/deploy");

import { spawnSync, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/* ------------------------------------------------------------------ types */

type StageStatus = "pending" | "in_progress" | "completed" | "failed" | "skipped";

interface ScenarioResult {
  n: number;
  name: string;
  pass: boolean;
  status: string;
  durationSec: number;
  problems: string[];
}

const results: ScenarioResult[] = [];

function say(msg: string): void {
  console.log(`[selftest ${new Date().toISOString().slice(11, 19)}] ${msg}`);
}

/* ------------------------------------------------------------------ setup */

/** Create the bare "fake GitHub" remote with a GitHub-like ref layout. */
function makeFakeRemote(): { targetSha: string; previousSha: string } {
  mkdirSync(ROOT, { recursive: true });
  execFileSync("git", ["clone", "--quiet", "--bare", PROJECT_ROOT, FAKE_GH], { timeout: 120_000 });
  // Strip refs/remotes/* — GitHub serves ONLY refs/heads/* and refs/tags/*.
  // Every branch resolution in the drill then goes through branchTip()'s
  // refs/heads fallback (the layout a fresh GitHub mirror clone has).
  const refs = execFileSync("git", ["for-each-ref", "--format=%(refname)", "refs/remotes/"], {
    cwd: FAKE_GH,
    encoding: "utf8",
  }).trim();
  for (const ref of refs.split("\n").filter(Boolean)) {
    execFileSync("git", ["update-ref", "-d", ref], { cwd: FAKE_GH, timeout: 10_000 });
  }
  const targetSha = execFileSync("git", ["rev-parse", "refs/heads/main"], { cwd: FAKE_GH, encoding: "utf8" }).trim();
  const previousSha = execFileSync("git", ["rev-parse", "refs/heads/main~1"], { cwd: FAKE_GH, encoding: "utf8" }).trim();
  if (!/^[0-9a-f]{40}$/.test(targetSha) || !/^[0-9a-f]{40}$/.test(previousSha)) {
    throw new Error("could not resolve target/previous SHAs from the fake remote");
  }
  return { targetSha, previousSha };
}

/** Pre-flight: S5–S7 verify against the LIVE stack via read-only probes —
 *  fail fast with a clear reason if it is down (semantics mirror
 *  lib/update-center/health.ts: app/chat must answer 200, scheduler any). */
async function preflightLiveServices(): Promise<void> {
  const mustBe200: Array<[string, string]> = [
    ["app :3000", "http://127.0.0.1:3000/api/health/live"],
    ["chat :3003", "http://127.0.0.1:3003/socket.io/?EIO=4&transport=polling"],
  ];
  for (const [label, url] of mustBe200) {
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 5000);
      const res = await fetch(url, { signal: ctrl.signal, cache: "no-store" });
      clearTimeout(t);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    } catch (e) {
      throw new Error(`preflight: ${label} probe failed (${e instanceof Error ? e.message : String(e)}) — S5/S6/S7 need the live stack up (probes are read-only)`);
    }
  }
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 5000);
    const res = await fetch("http://127.0.0.1:3005/", { signal: ctrl.signal, cache: "no-store" });
    clearTimeout(t);
    if (res.status == null) throw new Error("no answer");
  } catch (e) {
    throw new Error(`preflight: scheduler :3005 probe failed (${e instanceof Error ? e.message : String(e)})`);
  }
}

/* ---------------------------------------------------------- scenario core */

interface Expectation {
  status: string;
  failureStage?: string;
  rollback?: "none" | "succeeded" | "failed";
  restoredIsPrevious?: boolean;
  /** stage id → required status. */
  stages?: Record<string, StageStatus>;
  builtRelease?: boolean;
  installedShaIsTarget?: boolean;
}

async function runScenario(n: number, name: string, simFail: string | null, exp: Expectation, ctx: { targetSha: string; previousSha: string }): Promise<void> {
  const t0 = Date.now();
  const jobId = `job-selftest-s${n}-${Math.random().toString(36).slice(2, 8)}`;
  const problems: string[] = [];
  say(`S${n} ${name} — ${jobId}${simFail ? ` (SIM_FAIL=${simFail})` : ""}`);

  // 1. Mimic the API: single-flight lock + initial state (changelog frozen
  //    from the mirror, exactly like createDeploymentJob does).
  let commits: Awaited<ReturnType<typeof changelogSnapshot>> = [];
  try {
    commits = changelogSnapshot(ctx.previousSha, ctx.targetSha);
  } catch {
    problems.push("changelogSnapshot threw (continuing with an empty frozen changelog)");
  }
  if (!acquireDeploymentLock(jobId, ctx.targetSha)) {
    results.push({ n, name, pass: false, status: "n/a", durationSec: 0, problems: ["could not acquire the deployment lock before spawning the runner"] });
    return;
  }
  writeDeploymentState({
    jobId,
    status: "preparing",
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    completedAt: null,
    targetSha: ctx.targetSha,
    previousSha: ctx.previousSha,
    installedSha: null,
    commits,
    stages: freshStages(),
    failureStage: null,
    failureReason: null,
    rollback: { status: "none", startedAt: null, completedAt: null, restoredSha: null, lastStep: null },
    verification: null,
    safeMode: true,
    acknowledgedAt: null,
    releaseDir: null,
    previousReleaseDir: null,
    approvedBy: "selftest@nomofee.test",
  });

  // 2. Spawn the REAL runner (foreground — the suite awaits its verdict).
  const run = spawnSync("bun", ["scripts/update-deploy-runner.ts", jobId], {
    cwd: PROJECT_ROOT,
    encoding: "utf8",
    timeout: 25 * 60_000,
    env: {
      ...process.env,
      DEPLOYMENT_ROOT: ROOT,
      GITHUB_REMOTE_URL: FAKE_GH,
      GITHUB_BRANCH: "main",
      UPDATE_CENTER_SAFE_MODE: "1",
      UPDATE_VERIFY_DEV_OFFLINE: "0",
      NMF_PROJECT_ROOT: PROJECT_ROOT,
      UPDATE_SIMULATE_FAILURE: simFail ?? "",
    },
  });
  const durationSec = Math.round((Date.now() - t0) / 1000);

  if (run.error) {
    results.push({ n, name, pass: false, status: "spawn-error", durationSec, problems: [`runner spawn failed: ${run.error.message}`] });
    return;
  }
  // The runner exits 0 on EVERY terminal status (failed included) — non-zero
  // (or a timeout kill) means it died before reaching a terminal transition.
  if (run.status !== 0) {
    problems.push(`runner exited ${run.status ?? "null (timeout kill?)"} — every terminal status exits 0; stderr tail: ${(run.stderr ?? "").slice(-300)}`);
  }

  // 3. Assert the persisted state.
  const state = readDeploymentState();
  if (!state) {
    results.push({ n, name, pass: false, status: "missing", durationSec, problems: [...problems, "update-state.json missing after the run"] });
    return;
  }
  if (state.jobId !== jobId) problems.push(`state jobId mismatch: ${state.jobId}`);
  if (state.status !== exp.status) problems.push(`status ${state.status} ≠ expected ${exp.status}`);
  if (exp.failureStage !== undefined && state.failureStage !== exp.failureStage) {
    problems.push(`failureStage ${state.failureStage} ≠ expected ${exp.failureStage}`);
  }
  if (exp.rollback !== undefined && state.rollback.status !== exp.rollback) {
    problems.push(`rollback.status ${state.rollback.status} ≠ expected ${exp.rollback}`);
  }
  if (exp.restoredIsPrevious && state.rollback.restoredSha !== ctx.previousSha) {
    problems.push(`rollback.restoredSha ${state.rollback.restoredSha} ≠ previous ${ctx.previousSha}`);
  }
  if (exp.installedShaIsTarget && state.installedSha !== ctx.targetSha) {
    problems.push(`installedSha ${state.installedSha} ≠ target ${ctx.targetSha}`);
  }
  if (exp.stages) {
    for (const [id, want] of Object.entries(exp.stages)) {
      const st = state.stages.find((s) => s.id === id);
      if (!st) problems.push(`stage ${id} missing from state`);
      else if (st.status !== want) problems.push(`stage ${id}: ${st.status} ≠ ${want}`);
    }
  }
  // Safe mode: the active-release pointer must NEVER be flipped by the runner.
  const active = JSON.parse(readFileSync(join(ROOT, "state", "active-release.json"), "utf8")) as { sha: string };
  if (active.sha !== ctx.previousSha) {
    problems.push(`active-release pointer changed to ${active.sha} — safe mode must not flip it`);
  }

  // 4. History + lock + sanitized log.
  const history = JSON.parse(readFileSync(join(ROOT, "state", "update-history.json"), "utf8")) as Array<{ jobId: string; status: string }>;
  const entry = history.find((h) => h.jobId === jobId);
  if (!entry) problems.push("no history entry for the job");
  else if (entry.status !== exp.status) problems.push(`history status ${entry.status} ≠ ${exp.status}`);

  if (existsSync(join(ROOT, "state", "deployment.lock"))) {
    problems.push("deployment lock NOT released after a terminal status");
    // Defensive: free the lock so one crashed runner does not cascade into
    // blocking every later scenario (the problem is recorded above).
    releaseDeploymentLock();
  }

  const logRead = readJobLog(jobId, 100_000);
  if (!logRead) problems.push("readJobLog returned null for a valid job id");
  else {
    const text = logRead.lines.join("\n");
    if (/ghp_[A-Za-z0-9]{20,}/.test(text)) problems.push("log leak: raw ghp_ token pattern in the sanitized log");
    if (/x-access-token:[^*@]/.test(text)) problems.push("log leak: unredacted x-access-token in the sanitized log");
    if (/\/home\/[a-z-]+\//.test(text)) problems.push("log leak: /home/<user>/ path in the sanitized log");
  }
  if (readJobLog("../evil", 10) !== null || readJobLog("job-UPPER", 10) !== null) {
    problems.push("readJobLog accepted a malformed job id (path-traversal guard)");
  }

  // 5. Post-build artifacts (S5–S7 build for real).
  if (exp.builtRelease) {
    if (!existsSync(join(ROOT, "releases", ctx.targetSha, ".next-preview", "standalone", "server.js"))) {
      problems.push("release dir missing the standalone server bundle (the build did not really run)");
    }
    if (!existsSync(join(ROOT, "state", "deployment-backups", `${jobId}.json`))) {
      problems.push("pre-deployment backup metadata file missing");
    }
  }
  // The previous (seeded) release must survive every scenario — it is the
  // last known-good and retention never deletes it.
  if (!existsSync(join(ROOT, "releases", ctx.previousSha, "RELEASE-STUB"))) {
    problems.push("seeded previous release directory was deleted (last known-good must be retained)");
  }

  results.push({ n, name, pass: problems.length === 0, status: state.status, durationSec, problems });
  say(`   → ${state.status} in ${durationSec}s${problems.length ? ` — ${problems.length} problem(s)` : " — OK"}`);
}

/* ------------------------------------------------------------------- main */

async function main(): Promise<number> {
  say(`isolated deployment root: ${ROOT}`);
  say(`fake GitHub remote:        ${FAKE_GH} (bare, heads/tags only — GitHub ref layout)`);

  // Snapshot the DEFAULT deployment root BEFORE the drill. Its mere
  // existence later is NOT leakage: /api/admin/updates/check legitimately
  // creates it (mirror clone) whenever an admin opens the Update Center —
  // observed 2026-12-08, when a browser session restored after a platform
  // reboot raced the suite and produced a false isolation failure. The real
  // invariants: the drill must not have CREATED it during the run, and no
  // drill job may appear anywhere inside it.
  const defaultRoot = join(PROJECT_ROOT, "..", ".nomofee-deployments");
  const defaultRootExisted = existsSync(defaultRoot);

  await preflightLiveServices();
  // Memory heads-up (S5–S7 each run a full production build: Turbopack
  // compile + tsc peak ≈ 2.5–3 GB. Run 3 on the 3.9 GB sandbox OOM-killed
  // S5's tsc mid-suite with the whole stack resident — a warning, not a
  // gate: the operator decides (stop the dev server for headroom).
  try {
    const meminfo = readFileSync("/proc/meminfo", "utf8");
    const availMb = Math.round(Number(/MemAvailable:\s+(\d+) kB/.exec(meminfo)?.[1] ?? 0) / 1024);
    if (availMb < 2600) {
      say(`WARNING: only ${availMb} MB available — S5/S6/S7 build full releases and may hit the OOM killer. Consider stopping the dev server (:3002) for headroom.`);
    } else {
      say(`memory: ${availMb} MB available (S5–S7 need ~2.5–3 GB at build peak)`);
    }
  } catch {
    /* non-Linux — skip */
  }
  const { targetSha, previousSha } = makeFakeRemote();
  say(`target commit:  ${targetSha.slice(0, 7)} (fake-remote main)`);
  say(`previous seed:  ${previousSha.slice(0, 7)} (main~1 — the "previous release")`);
  const ctx = { targetSha, previousSha };

  ensureDeploymentRoot(updateCenterConfig());
  // Seed a "previously deployed release": pointer + release directory. This
  // is what the runner's backup stage records and the rollback restores.
  writeFileSync(
    join(ROOT, "state", "active-release.json"),
    JSON.stringify({ sha: previousSha, activatedAt: new Date().toISOString(), releaseDir: join(ROOT, "releases", previousSha) }, null, 2)
  );
  mkdirSync(join(ROOT, "releases", previousSha), { recursive: true });
  writeFileSync(join(ROOT, "releases", previousSha, "RELEASE-STUB"), "seeded previous release (selftest)\n");

  // Warm the mirror (first-use clone path) and assert the GitHub-layout
  // branchTip fallback resolves BEFORE any scenario depends on it.
  fetchMirror();
  const tip = branchTip("main");
  if (tip !== targetSha) {
    console.error(`[selftest] FATAL: branchTip('main')=${tip} ≠ fake-remote main ${targetSha}`);
    return 1;
  }
  say(`branchTip fallback OK (refs/heads/main → ${tip!.slice(0, 7)})`);

  // ------------------------------------------------------------- scenarios
  await runScenario(1, "fail @ fetching (pre-build, live untouched)", "fetching", {
    status: "failed",
    failureStage: "fetching",
    rollback: "none",
    stages: { fetching: "failed", preparing: "pending", building: "pending", completing: "pending" },
  }, ctx);

  await runScenario(2, "fail @ preparing (first-use mirror clone path)", "preparing", {
    status: "failed",
    failureStage: "preparing",
    rollback: "none",
    stages: { fetching: "completed", preparing: "failed", dependencies: "pending" },
  }, ctx);

  await runScenario(3, "fail @ dependencies (live untouched)", "dependencies", {
    status: "failed",
    failureStage: "dependencies",
    rollback: "none",
    stages: { fetching: "completed", preparing: "completed", dependencies: "failed", building: "pending" },
  }, ctx);

  await runScenario(4, "fail @ building (live untouched)", "building", {
    status: "failed",
    failureStage: "building",
    rollback: "none",
    stages: { fetching: "completed", preparing: "completed", dependencies: "completed", building: "failed", activating: "pending" },
  }, ctx);

  await runScenario(5, "fail @ restarting → automatic rollback (previous restored + verified)", "restarting", {
    status: "failed_rolled_back",
    failureStage: "restarting",
    rollback: "succeeded",
    restoredIsPrevious: true,
    builtRelease: true,
    stages: { fetching: "completed", preparing: "completed", dependencies: "completed", building: "completed", backup: "completed", activating: "completed", restarting: "failed", verifying: "pending", completing: "pending" },
  }, ctx);

  await runScenario(6, "rollback fails → rollback_failed (critical manual path)", "rollback", {
    status: "rollback_failed",
    failureStage: "verifying",
    rollback: "failed",
    builtRelease: true,
    stages: { fetching: "completed", preparing: "completed", dependencies: "completed", building: "completed", backup: "completed", activating: "completed", restarting: "completed", verifying: "failed", completing: "pending" },
  }, ctx);

  await runScenario(7, "clean safe-mode deployment (real build + simulated activation)", null, {
    status: "succeeded",
    rollback: "none",
    builtRelease: true,
    installedShaIsTarget: true,
    stages: { fetching: "completed", preparing: "completed", dependencies: "completed", building: "completed", backup: "completed", activating: "completed", restarting: "completed", verifying: "completed", completing: "completed" },
  }, ctx);

  // --------------------------------------------------------------- verdict
  console.log("\n================ ADMIN UPDATE CENTER SELFTEST ================");
  for (const r of results) {
    console.log(`${r.pass ? "PASS" : "FAIL"}  S${r.n} ${r.name} — ${r.status} (${r.durationSec}s)`);
    for (const pr of r.problems) console.log(`       · ${pr}`);
  }
  console.log("===============================================================");
  const failed = results.filter((r) => !r.pass).length;
  console.log(`${results.length - failed}/${results.length} scenarios passed${failed ? ` — ${failed} FAILED` : ""}`);

  // The drill must never have touched the default deployment root (see the
  // pre-run snapshot in main() for why its mere existence is NOT a violation
  // — /api/admin/updates/check legitimately creates it on first admin use).
  // NOTE: match the JOB-ID pattern, not the bare word "selftest" — the word
  // legitimately appears in commit MESSAGES (e.g. "selftest isolation
  // false-positive fix…") inside the frozen changelog of real deployments'
  // state files (run 3, 2026-12-08: a genuine drill's changelog tripped it).
  const SELFTEST_JOB_RE = /job-selftest-[a-z0-9-]+/;
  const drillLeak = ((): string | null => {
    if (!defaultRootExisted && existsSync(defaultRoot)) {
      return `the default deployment root ${defaultRoot} was created during the drill`;
    }
    if (!existsSync(defaultRoot)) return null;
    // Any drill job id inside the default root = leakage.
    try {
      const stateFile = join(defaultRoot, "state", "update-state.json");
      if (existsSync(stateFile) && SELFTEST_JOB_RE.test(readFileSync(stateFile, "utf8"))) {
        return "default-root update-state.json references a selftest job";
      }
      const historyFile = join(defaultRoot, "state", "update-history.json");
      if (existsSync(historyFile) && SELFTEST_JOB_RE.test(readFileSync(historyFile, "utf8"))) {
        return "default-root update-history.json references a selftest job";
      }
      const logsDir = join(defaultRoot, "logs");
      if (existsSync(logsDir) && (readdirSync(logsDir) as string[]).some((f) => f.includes("job-selftest-"))) {
        return "default-root logs/ contains a selftest job log";
      }
      const releasesDir = join(defaultRoot, "releases");
      if (existsSync(releasesDir) && (readdirSync(releasesDir) as string[]).some((f) => f.includes("job-selftest-"))) {
        return "default-root releases/ contains a selftest artifact";
      }
    } catch {
      /* unreadable = nothing provable — do not fail on it */
    }
    return null;
  })();
  if (drillLeak) {
    console.log(`FAIL: drill isolation violated — ${drillLeak}!`);
    return 1;
  }

  if (KEEP || failed > 0) {
    console.log(`deployment root kept for inspection: ${ROOT}`);
  } else {
    rmSync(ROOT, { recursive: true, force: true });
    rmSync(FAKE_GH, { recursive: true, force: true });
    console.log("isolated roots cleaned up (rerun with --keep to inspect).");
  }
  return failed > 0 ? 1 : 0;
}

main()
  .then((code) => process.exit(code))
  .catch((e) => {
    console.error(`[selftest] FATAL: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
    process.exit(1);
  });
