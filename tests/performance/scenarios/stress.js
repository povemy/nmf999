// TEST 4 — STRESS TEST: traffic beyond the normal operating range using
// controlled increments, with the CONTENDED fixture (small stock, same
// seller row) to concentrate checkout transaction contention (§4 of Part 1's
// known ceiling). Determines which component saturates first. Stop condition:
// thresholds below use abortOnFail for the hard safety limits (error rate,
// raw 5xx) — the run STOPS at the first failing bracket and evidence is kept.
// Env knobs: PEAK (default 20/s), STEP_SECONDS (default 45).
import { guardSetup } from "../helpers/guard.js";
import { loadFixtures } from "../helpers/fixtures.js";

// Init stage — k6 `open()` is only legal in the global scope.
const FIXTURES = loadFixtures();
import { journeyOnce } from "../helpers/journey.js";
import { thresholdsFor } from "../thresholds/thresholds.js";
import { sleep } from "k6";

const PEAK = Number(__ENV.PEAK ?? 20);
const STEP_SECONDS = Number(__ENV.STEP_SECONDS ?? 45);

const stages = [];
for (let r = 8; r <= PEAK; r += 6) {
  stages.push({ target: r, duration: `${STEP_SECONDS}s` });
}

export let options = {
  scenarios: {
    stress: {
      executor: "ramping-arrival-rate",
      startRate: 4,
      timeUnit: "1s",
      preAllocatedVUs: 60,
      maxVUs: 400,
      stages,
    },
  },
  thresholds: thresholdsFor({
    // HARD stop conditions for the stress class: abort preserves evidence
    // (k6 writes the summary on abort) rather than hammering a saturated app.
    http_req_failed: [{ threshold: "rate<0.10", abortOnFail: true, abortGracePeriod: "20s" }],
    "funnel_checkout_ms": ["p(95)<4000", "p(99)<8000"],
  }),
};

export function setup() {
  const guard = guardSetup();
  return { guard, fx: FIXTURES };
}

export default function (data) {
  const cache = (globalThis.__p3 = globalThis.__p3 || {});
  const key = `vu${__VU}`;
  cache[key] = cache[key] || { email: null, cookie: null };
  // Contended fixture: 500 units of stock on the SAME seller row — every
  // checkout tx serialises on the same stock/wallet rows (the honest ceiling).
  journeyOnce(data.fx.contended, cache[key], key, `${Date.now()}`, { pool: data.fx.sessions });
  sleep(0.3);
}
