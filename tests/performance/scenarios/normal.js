// TEST 2 — NORMAL / EXPECTED LOAD: representative operating conditions —
// shopper journeys at a steady arrival rate PLUS concurrent seller dashboard
// activity (§6.6) and the always-on background rails (scheduler ticks live
// on the same app during the run). Verifies stability and predictable
// resource consumption. Env knobs: RATE (default 3/s), DURATION (default 4m),
// SELLER_VUS (default 2).
import { guardSetup } from "../helpers/guard.js";
import { loadFixtures } from "../helpers/fixtures.js";

// Init stage — k6 `open()` is only legal in the global scope.
const FIXTURES = loadFixtures();
import { journeyOnce, sellerPoll } from "../helpers/journey.js";
import { thresholdsFor } from "../thresholds/thresholds.js";
import { sellerLogin } from "../helpers/session.js";
import { SELLER_MIX } from "../data/funnel-weights.js";
import { sleep } from "k6";

const RATE = Number(__ENV.RATE ?? 3);
const DURATION = __ENV.DURATION ?? "4m";
const SELLER_VUS = Number(__ENV.SELLER_VUS ?? 2);

export let options = {
  scenarios: {
    shoppers: {
      executor: "constant-arrival-rate",
      rate: RATE,
      timeUnit: "1s",
      duration: DURATION,
      preAllocatedVUs: Math.max(24, RATE * 8),
      maxVUs: Math.max(90, RATE * 30),
    },
    sellers: {
      executor: "constant-vus",
      vus: SELLER_VUS,
      duration: DURATION,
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
  sleep(0.5);
}

export function seller(data) {
  const sCache = (globalThis.__p3Seller = globalThis.__p3Seller || {});
  const key = `svu${__VU}`;
  if (!sCache[key]) {
    const email = SELLER_MIX.emails[__VU % SELLER_MIX.emails.length];
    sCache[key] = sellerLogin(email, SELLER_MIX.password);
  }
  sellerPoll(sCache[key]);
  sleep(5);
}
