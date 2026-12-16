// TEST 0 — SMOKE / pre-flight (ladder step A): 1 VU, one full forced funnel
// journey + endpoint sanity. Verifies the target, fixtures, telemetry and
// journey pipeline BEFORE any load is applied. Any failure here is a wiring
// failure, never a capacity statement.
// Run via tests/performance/run.ts smoke   (env set by the orchestrator)
import { guardSetup } from "../helpers/guard.js";
import { loadFixtures } from "../helpers/fixtures.js";
import { journeyOnce } from "../helpers/journey.js";
import { sleep } from "k6";
import http from "k6/http";
import { BASE } from "../helpers/guard.js";

// Init stage — k6 `open()` is only legal in the global scope.
const FIXTURES = loadFixtures();

export let options = {
  vus: 1,
  iterations: 1,
  // SMOKE is a WIRING test, not a latency gate: one full forced journey on a
  // freshly (re)started preview legitimately includes cold-cache first
  // requests (unstable_cache miss + pool warm-up). Latency gates are the
  // baseline/ladder scenarios' job at steady state. Only raw infra failure
  // is gated here.
  thresholds: {
    http_req_failed: ["rate<0.01"],
  },
};

export function setup() {
  const guard = guardSetup();
  const fx = FIXTURES;
  // warm the public cache once so the measured journey is representative
  http.get(`${BASE}/api/market/home`, { tags: { name: "warmup_home" } });
  return { guard, fx };
}

export default function (data) {
  const cache = {};
  // force: deterministic full funnel (register → browse → cart → checkout → pay)
  journeyOnce(data.fx.flash, cache, "smoke0", "0", { force: true });
  // endpoint sanity (the pieces the journey relies on)
  http.get(`${BASE}/api/health/live`, { tags: { name: "health_live" } });
  http.get(`${BASE}/api/health`, { tags: { name: "health_full" } });
  sleep(1);
}
