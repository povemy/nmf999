// TEST 4 — SANDBOX PROGRESSIVE CONCURRENCY (constant-VU stages).
// ----------------------------------------------------------------------------
// The benchmark doc's TEST 4: active concurrent shoppers as VU stages
// (5 → 10 → 25 → 50 → 100), run ONE STAGE PER INVOCATION so every stage gets
// its own evidence folder, its own integrity verification and its own
// before/after snapshots. Each VU is a persistent shopper session looping
// the full realistic A-to-Z journey (with think times and abandonment), so
// N VUs == N concurrently-active shoppers, NOT N arrivals/s.
// HARD stop conditions (abortOnFail): raw infrastructure failures >10%.
// Latency crossings are REPORTED per stage; the LADDER stops escalating when
// a stage materially degrades (operator decision between stages, per §7).
// Env knobs: VUS (default 5), DURATION (default 2m30s).
import { guardSetup } from "../helpers/guard.js";
import { loadFixtures } from "../helpers/fixtures.js";

// Init stage — k6 `open()` is only legal in the global scope.
const FIXTURES = loadFixtures();
import { journeyOnce } from "../helpers/journey.js";
import { thresholdsFor } from "../thresholds/thresholds.js";

const VUS = Number(__ENV.VUS ?? 5);
const DURATION = __ENV.DURATION ?? "2m30s";

export let options = {
  scenarios: {
    concurrency: {
      executor: "constant-vus",
      vus: VUS,
      duration: DURATION,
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
}
