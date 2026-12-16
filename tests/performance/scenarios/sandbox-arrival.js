// TEST 5 — SANDBOX ARRIVAL-RATE BRACKET (constant-arrival-rate, one bracket
// per invocation: 1 | 2 | 5 | 10 | 20 journeys/s).
// ----------------------------------------------------------------------------
// Separates INCOMING VISITOR ARRIVALS from concurrent sessions (the benchmark
// doc's TEST 5): the executor maintains a constant ARRIVAL rate of new buyer
// journeys regardless of how long each journey takes — when the app slows,
// concurrent active sessions pile up (visible in /api/metrics in-flight and
// k6 vus), which is exactly the metric pair this bracket ladder must expose.
// Dropped iterations (k6 could not start a journey for lack of a free VU) are
// REPORTED, never hidden: they bound what this same-host generator could
// *attempt*, not what the app rejected (app-side shedding shows as 503+Retry-After).
// Env knobs: RATE (default 2), DURATION (default 2m30s).
import { guardSetup } from "../helpers/guard.js";
import { loadFixtures } from "../helpers/fixtures.js";

// Init stage — k6 `open()` is only legal in the global scope.
const FIXTURES = loadFixtures();
import { journeyOnce } from "../helpers/journey.js";
import { thresholdsFor } from "../thresholds/thresholds.js";
import { sleep } from "k6";

const RATE = Number(__ENV.RATE ?? 2);
const DURATION = __ENV.DURATION ?? "2m30s";

export let options = {
  scenarios: {
    arrivals: {
      executor: "constant-arrival-rate",
      rate: RATE,
      timeUnit: "1s",
      duration: DURATION,
      preAllocatedVUs: Math.max(30, RATE * 4),
      maxVUs: Math.min(500, Math.max(120, RATE * 30)),
    },
  },
  thresholds: thresholdsFor({
    http_req_failed: [{ threshold: "rate<0.10", abortOnFail: true, abortGracePeriod: "20s" }],
  }),
};

export function setup() {
  const guard = guardSetup();
  return { guard, fx: FIXTURES };
}

export default function (data) {
  const cache = (globalThis.__bench = globalThis.__bench || {});
  const key = `vu${__VU}`;
  cache[key] = cache[key] || { email: null, cookie: null };
  journeyOnce(data.fx.flash, cache[key], key, `${Date.now()}`, { pool: data.fx.sessions });
  sleep(0.5);
}
