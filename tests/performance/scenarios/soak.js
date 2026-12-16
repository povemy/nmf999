// TEST 6 — SOAK TEST (TIME-BOUNDED in this sandbox): sustained representative
// traffic for an extended period to investigate memory leaks, connection
// accumulation, worker backlog growth, cache degradation, gradual latency
// deterioration. HONEST SCOPE: a true multi-hour soak is NOT RUN in this
// environment (shared 2-vCPU sandbox with periodic platform reboots and a
// same-host generator — see the final report's limitations); the default
// duration here is 10 minutes, which still exposes trend slopes (RSS,
// event-loop lag, fd count, backlog) that a 3-minute run cannot.
// Env knobs: RATE (default 4/s), DURATION (default 10m).
import { guardSetup } from "../helpers/guard.js";
import { loadFixtures } from "../helpers/fixtures.js";

// Init stage — k6 `open()` is only legal in the global scope.
const FIXTURES = loadFixtures();
import { journeyOnce } from "../helpers/journey.js";
import { thresholdsFor } from "../thresholds/thresholds.js";
import { sleep } from "k6";

const RATE = Number(__ENV.RATE ?? 4);
const DURATION = __ENV.DURATION ?? "10m";

export let options = {
  scenarios: {
    soak: {
      executor: "constant-arrival-rate",
      rate: RATE,
      timeUnit: "1s",
      duration: DURATION,
      preAllocatedVUs: 32,
      maxVUs: 150,
    },
  },
  thresholds: thresholdsFor({
    // soak-specific honesty gates: gradual degradation must not silently pass
    "funnel_home_ms": ["p(95)<250", "p(99)<600"],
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
