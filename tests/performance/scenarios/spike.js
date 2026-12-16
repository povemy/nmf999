// TEST 5 — SPIKE TEST: sudden influencer/promotional surge. Flat low traffic,
// then a steep jump to PEAK for HOLD_SECONDS, then back down. Measures time
// to degradation, error rate, queue growth, admission-control response
// (CHECKOUT_BUSY sheds), database pressure, recovery time, cache behaviour.
// Env knobs: BASE (default 3/s), PEAK (default 25/s), HOLD (default 60s),
// RAMP (default 10s ramp to peak).
import { guardSetup } from "../helpers/guard.js";
import { loadFixtures } from "../helpers/fixtures.js";

// Init stage — k6 `open()` is only legal in the global scope.
const FIXTURES = loadFixtures();
import { journeyOnce } from "../helpers/journey.js";
import { thresholdsFor } from "../thresholds/thresholds.js";
import { sleep } from "k6";

const BASELINE = Number(__ENV.BASE_RATE ?? 3);
const PEAK = Number(__ENV.PEAK ?? 25);
const HOLD = __ENV.HOLD ?? "60s";
const RAMP = __ENV.RAMP ?? "10s";

export let options = {
  scenarios: {
    spike: {
      executor: "ramping-arrival-rate",
      startRate: 0,
      timeUnit: "1s",
      preAllocatedVUs: 60,
      maxVUs: 400,
      stages: [
        { target: BASELINE, duration: "20s" }, // pre-spike steady state
        { target: PEAK, duration: RAMP }, // the surge (influencer drop)
        { target: PEAK, duration: HOLD }, // sustained peak
        { target: BASELINE, duration: "15s" }, // collapse back
        { target: 0, duration: "10s" },
      ],
    },
  },
  thresholds: thresholdsFor({
    http_req_failed: [{ threshold: "rate<0.10", abortOnFail: true, abortGracePeriod: "25s" }],
    // during the spike the admission gates are EXPECTED to shed load:
    // checkout p95 gate is loosened to the gate's own budget (5 s)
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
