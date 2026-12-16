// TEST 1 — BASELINE (ladder step B): low-load representative journeys at a
// gentle arrival rate. Records latency/error/resource baselines for every
// funnel stage to compare subsequent stages against. NOT a capacity claim.
// Env knobs: RATE (journeys/sec, default 1), DURATION (default 3m).
import { guardSetup } from "../helpers/guard.js";
import { loadFixtures } from "../helpers/fixtures.js";

// Init stage — k6 `open()` is only legal in the global scope.
const FIXTURES = loadFixtures();
import { journeyOnce } from "../helpers/journey.js";
import { thresholdsFor } from "../thresholds/thresholds.js";
import { sleep } from "k6";

const RATE = Number(__ENV.RATE ?? 1);
const DURATION = __ENV.DURATION ?? "3m";

export let options = {
  scenarios: {
    baseline: {
      executor: "constant-arrival-rate",
      rate: RATE,
      timeUnit: "1s",
      duration: DURATION,
      preAllocatedVUs: Math.max(20, RATE * 6),
      maxVUs: Math.max(90, RATE * 30),
    },
  },
  thresholds: thresholdsFor(),
};

export function setup() {
  const guard = guardSetup();
  return { guard, fx: FIXTURES };
}

export default function (data) {
  const vu = __VU;
  const cache = (globalThis.__p3 = globalThis.__p3 || {});
  const key = `vu${vu}`;
  cache[key] = cache[key] || { email: null, cookie: null };
  journeyOnce(data.fx.flash, cache[key], key, `${Date.now()}`, { pool: data.fx.sessions });
  sleep(0.5);
}
