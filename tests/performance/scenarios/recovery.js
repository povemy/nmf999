// TEST 8 — FAILOVER AND RECOVERY: steady client traffic while the ORCHESTRATOR
// (run.sh / run.ts) injects a controlled fault at FAULT_AFTER seconds
// (default 90): kill the preview next-server process mid-flight. The
// supervisor's 10 s probes restart it. THIS scenario measures: the error
// window (requests during the gap — retries honour Retry-After), time until
// requests succeed again, and post-recovery latency. The DB-side verify after
// the run proves financial/inventory state intact (ledger invariants, no
// partial orders from the killed in-flight transactions).
// Env knobs: RATE (default 3/s), DURATION (default 4m).
// The fault is INJECTED BY THE RUNNER, not by this file.
import { guardSetup } from "../helpers/guard.js";
import { loadFixtures } from "../helpers/fixtures.js";

// Init stage — k6 `open()` is only legal in the global scope.
const FIXTURES = loadFixtures();
import { journeyOnce } from "../helpers/journey.js";
import { thresholdsFor } from "../thresholds/thresholds.js";
import { Counter, Trend } from "k6/metrics";

const RATE = Number(__ENV.RATE ?? 3);
const DURATION = __ENV.DURATION ?? "4m";

// Recovery-specific series: when did the target stop answering, when did it
// answer again, how long were clients degraded.
export const recoveryGapMs = new Trend("recovery_gap_ms", true);
export const recoveryErrors = new Counter("recovery_error_total");

export let options = {
  scenarios: {
    recovery: {
      executor: "constant-arrival-rate",
      rate: RATE,
      timeUnit: "1s",
      duration: DURATION,
      preAllocatedVUs: 12,
      maxVUs: 32,
    },
  },
  thresholds: thresholdsFor({
    // during the injected fault window raw failures are EXPECTED; the gate
    // is deliberately loose so the evidence (gap duration) is recorded.
    http_req_failed: ["rate<0.25"],
    "funnel_checkout_ms": ["p(99)<8000"],
  }),
};

export function setup() {
  const guard = guardSetup();
  return { guard, fx: FIXTURES };
}

let lastOkAt = 0;

export default function (data) {
  const cache = (globalThis.__p3 = globalThis.__p3 || {});
  const key = `vu${__VU}`;
  cache[key] = cache[key] || { email: null, cookie: null };
  const outcome = journeyOnce(data.fx.flash, cache[key], key, `${Date.now()}`, { pool: data.fx.sessions });
  if (outcome === "aborted" || outcome === "error") {
    recoveryErrors.add(1);
  } else {
    const now = Date.now();
    if (lastOkAt) recoveryGapMs.add(now - lastOkAt);
    lastOkAt = now;
  }
}
