// THE A-TO-Z MARKETPLACE SIMULATION — the flagship mixed-traffic profile:
// the realistic buyer funnel (weighted stages, abandonment, think time, retries)
// + concurrent seller dashboard activity + duplicate-webhook redelivery —
// while the Socket.IO driver (tests/performance/socket-io-driver.ts, started
// by the orchestrator alongside) holds real chat connections and the live
// scheduler rails tick against the same app. This is the closest sandbox-scale
// analogue of a real marketplace minute. Journey rate: ARRIVALS per second.
// Env knobs: RATE (default 6/s), DURATION (default 5m), SELLER_VUS (2).
import { guardSetup } from "../helpers/guard.js";
import { loadFixtures } from "../helpers/fixtures.js";

// Init stage — k6 `open()` is only legal in the global scope.
const FIXTURES = loadFixtures();
import { journeyOnce, sellerPoll } from "../helpers/journey.js";
import { thresholdsFor } from "../thresholds/thresholds.js";
import { sellerLogin } from "../helpers/session.js";
import { SELLER_MIX } from "../data/funnel-weights.js";
import { sleep } from "k6";

const RATE = Number(__ENV.RATE ?? 6);
const DURATION = __ENV.DURATION ?? "5m";
const SELLER_VUS = Number(__ENV.SELLER_VUS ?? 2);

export let options = {
  scenarios: {
    marketplace: {
      executor: "constant-arrival-rate",
      rate: RATE,
      timeUnit: "1s",
      duration: DURATION,
      preAllocatedVUs: 48,
      maxVUs: 200,
    },
    sellers: {
      executor: "constant-vus",
      vus: SELLER_VUS,
      duration: DURATION,
      exec: "seller",
    },
  },
  thresholds: thresholdsFor({
    http_req_failed: [{ threshold: "rate<0.05", abortOnFail: true, abortGracePeriod: "20s" }],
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

export function seller(data) {
  const sCache = (globalThis.__p3Seller = globalThis.__p3Seller || {});
  const key = `svu${__VU}`;
  if (!sCache[key]) {
    const email = SELLER_MIX.emails[__VU % SELLER_MIX.emails.length];
    sCache[key] = sellerLogin(email, SELLER_MIX.password);
  }
  sellerPoll(sCache[key]);
  sleep(4);
}
