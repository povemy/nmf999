// TEST 7 — BREAKPOINT TEST (BOUNDED): identifies the maximum demonstrated
// operating point per major component. Steps arrival rate up in controlled
// brackets; the run ABORTS (abortOnFail) at the first bracket that breaks
// the hard safety conditions — that bracket is the measured breakpoint, and
// the component that broke (CPU / event loop / DB pool / checkout gate /
// generator) is identified from the captured metrics, not assumed.
// NEVER continues past critical limits (safety rule: stop, preserve evidence).
// Env knobs: START (default 10), PEAK (default 60), STEP (default 10),
// STEP_SECONDS (default 45).
import { guardSetup } from "../helpers/guard.js";
import { loadFixtures } from "../helpers/fixtures.js";

// Init stage — k6 `open()` is only legal in the global scope.
const FIXTURES = loadFixtures();
import { journeyOnce } from "../helpers/journey.js";
import { thresholdsFor } from "../thresholds/thresholds.js";

const START = Number(__ENV.START ?? 10);
const PEAK = Number(__ENV.PEAK ?? 60);
const STEP = Number(__ENV.STEP ?? 10);
const STEP_SECONDS = Number(__ENV.STEP_SECONDS ?? 45);

const stages = [];
for (let r = START; r <= PEAK; r += STEP) stages.push({ target: r, duration: `${STEP_SECONDS}s` });

export let options = {
  scenarios: {
    breakpoint: {
      executor: "ramping-arrival-rate",
      startRate: START / 2,
      timeUnit: "1s",
      preAllocatedVUs: 60,
      maxVUs: 500,
      stages,
    },
  },
  thresholds: thresholdsFor({
    // HARD stop conditions — the breakpoint is where these break.
    http_req_failed: [{ threshold: "rate<0.10", abortOnFail: true, abortGracePeriod: "20s" }],
    "funnel_home_ms": ["p(95)<600", "p(99)<1500"],
    "funnel_checkout_ms": ["p(99)<8000"],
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
  journeyOnce(data.fx.flash, cache[key], key, `${Date.now()}`, { pool: data.fx.sessions });
}
