// TEST 3 — LOAD TEST: progressively increasing arrival rate to identify
// sustainable throughput under the full funnel workload. Observe p95/p99,
// HTTP errors, DB pool usage, CPU/RAM, worker backlog, cache effectiveness,
// admission-control behaviour (all captured by the orchestrator from
// /api/metrics + pg snapshots around the run).
// Env knobs: START (default 4/s), PEAK (default 12/s), STEP (default 4/s),
// STEP_SECONDS (default 60).
import { guardSetup } from "../helpers/guard.js";
import { loadFixtures } from "../helpers/fixtures.js";

// Init stage — k6 `open()` is only legal in the global scope.
const FIXTURES = loadFixtures();
import { journeyOnce, sellerPoll } from "../helpers/journey.js";
import { thresholdsFor } from "../thresholds/thresholds.js";
import { sellerLogin } from "../helpers/session.js";
import { SELLER_MIX } from "../data/funnel-weights.js";
import { sleep } from "k6";

const START = Number(__ENV.START ?? 4);
const PEAK = Number(__ENV.PEAK ?? 12);
const STEP = Number(__ENV.STEP ?? 4);
const STEP_SECONDS = Number(__ENV.STEP_SECONDS ?? 60);

const stages = [];
for (let r = START; r <= PEAK; r += STEP) {
  stages.push({ target: r, duration: `${STEP_SECONDS}s` });
}

export let options = {
  scenarios: {
    ramp: {
      executor: "ramping-arrival-rate",
      startRate: 0,
      timeUnit: "1s",
      preAllocatedVUs: 60,
      maxVUs: 300,
      stages,
    },
    sellers: {
      executor: "constant-vus",
      vus: 1,
      duration: `${stages.length * STEP_SECONDS + 10}s`,
      exec: "seller",
    },
  },
  thresholds: thresholdsFor(),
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

export function seller(data) {
  const sCache = (globalThis.__p3Seller = globalThis.__p3Seller || {});
  const key = "svu1";
  if (!sCache[key]) {
    sCache[key] = sellerLogin(SELLER_MIX.emails[0], SELLER_MIX.password);
  }
  sellerPoll(sCache[key]);
  sleep(5);
}
