// ============================================================================
// GUARD — fail-closed target validation for every tests/performance profile.
// ----------------------------------------------------------------------------
// Ported and extended from scripts/loadtest-k6/lib.js guardSetup() (the proven
// Phase-6 guard), with the PART 3 addition:
//
//   TARGET_CONFIRM=sandbox-preview   ← the Part 1–3 benchmark target.
//
// Why a new mode: the sandbox PREVIEW server (:3000) runs NODE_ENV=production
// (production-mode standalone build). The OLD guard refused any target
// reporting nodeEnv=production — correct for real production VPSes, but it
// also refused the sandbox preview, which Part 1 §A.1 established as "the
// most production-representative target in the environment" and the standing
// benchmark target of Parts 1 and 2. The refusal rule would make Part 3
// untestable against the very target the programme measured.
//
// sandbox-preview is fail-closed by CONSTRUCTION, not by hope:
//   1. BASE must be a LOOPBACK host (127.0.0.1 | localhost | [::1]) — a URL
//      that structurally cannot point at any real production deployment.
//   2. DB_FINGERPRINT is REQUIRED and must equal the target's live
//      /api/health deployment.dbFingerprint — proving we are pointed at the
//      known sandbox database (Part 1: aa338c2b6272e14c).
//   3. The /api/metrics telemetry must be ARMED (token-valid 200) — a load
//      run without in-flight observability is a blind run and is refused.
//   4. nodeEnv=production is then ACCEPTED *for this loopback+pin-verified
//      sandbox target only*, and the acceptance is logged loudly.
//
// dev-sandbox-local and staging keep their original semantics.
// ============================================================================
import http from "k6/http";

export const BASE = (__ENV.BASE ?? "http://127.0.0.1:3000").replace(/\/$/, "");
export const RUN_ID = (__ENV.RUN_ID ?? `p3-${Date.now().toString(36)}`);

/** Semantic statuses that are EXPECTED responses, never "raw" failures.
 *  http_req_failed then counts only true infrastructure errors (timeouts,
 *  connection resets, non-semantic 5xx like 500/502/504) — the "zero raw 5xx"
 *  criterion of the readiness ladder.
 *  NOTE: setResponseCallback must run in the INIT context (module scope),
 *  NOT inside setup() — a setup-context call does NOT propagate to VU
 *  contexts (verified live: with the setup placement, semantic 429/404
 *  responses were miscounted as raw failures in the normal-load run). */
export const EXPECTED_STATUSES = [200, 201, 202, 204, 400, 401, 403, 404, 409, 422, 429, 503];
http.setResponseCallback(http.expectedStatuses(...EXPECTED_STATUSES));

export function guardSetup(opts = {}) {
  const needsTelemetry = opts.needsTelemetry !== false;
  const confirm = (__ENV.TARGET_CONFIRM ?? "").toLowerCase();
  if (confirm !== "staging" && confirm !== "dev-sandbox-local" && confirm !== "sandbox-preview") {
    throw new Error(`[target-guard] REFUSED — TARGET_CONFIRM must be sandbox-preview|dev-sandbox-local|staging (got "${__ENV.TARGET_CONFIRM ?? ""}")`);
  }
  if (confirm === "staging" && !__ENV.DB_FINGERPRINT) {
    throw new Error("[target-guard] REFUSED — staging runs require DB_FINGERPRINT (from the staging app's /api/health deployment.dbFingerprint)");
  }
  if (confirm === "sandbox-preview") {
    // Rule 1: loopback-only — cannot be a real production URL by construction.
    // (Regex parse, not `new URL` — k6's goja runtime has no WHATWG URL.)
    const m = BASE.match(/^https?:\/\/([^\/:]+)(?::\d+)?/);
    const host = m ? m[1] : "";
    if (!host) {
      throw new Error(`[target-guard] REFUSED — BASE is not a parseable http(s) URL: ${BASE}`);
    }
    const loopback = host === "127.0.0.1" || host === "localhost" || host === "[::1]" || host === "::1";
    if (!loopback) {
      throw new Error(`[target-guard] REFUSED — sandbox-preview runs must use a LOOPBACK BASE (got host "${host}"); a non-loopback production-mode target is exactly what this guard exists to prevent`);
    }
    // Rule 2: the DB fingerprint pin is MANDATORY for sandbox-preview.
    if (!__ENV.DB_FINGERPRINT) {
      throw new Error("[target-guard] REFUSED — sandbox-preview runs REQUIRE DB_FINGERPRINT (from the target's /api/health deployment.dbFingerprint) so the run is pinned to the known sandbox database");
    }
  }

  const h = http.get(`${BASE}/api/health`, { tags: { name: "health_guard" } });
  if (h.status !== 200) throw new Error(`[target-guard] REFUSED — /api/health answered ${h.status}`);
  const dep = h.json("data.deployment");
  if (!dep || !dep.dbFingerprint) throw new Error("[target-guard] REFUSED — deployment block missing (old app version)");
  if (confirm === "sandbox-preview") {
    // Rule 4: nodeEnv=production is EXPECTED for the sandbox preview; refuse
    // anything else under this mode (a dev server has different perf profile).
    if (dep.nodeEnv !== "production") {
      throw new Error(`[target-guard] REFUSED — sandbox-preview expects the production-mode preview build; target reports nodeEnv=${dep.nodeEnv} (use dev-sandbox-local for :3002)`);
    }
  } else if (dep.nodeEnv === "production") {
    throw new Error("[target-guard] REFUSED — target reports NODE_ENV=production; heavy tests against production are forbidden");
  }
  if (__ENV.DB_FINGERPRINT && __ENV.DB_FINGERPRINT !== dep.dbFingerprint) {
    throw new Error(`[target-guard] REFUSED — pinned DB_FINGERPRINT ${__ENV.DB_FINGERPRINT} ≠ target ${dep.dbFingerprint}`);
  }
  if (confirm === "staging" && __ENV.WEBHOOK_SECRET === "sm_webhook_secret_demo") {
    throw new Error("[target-guard] REFUSED — WEBHOOK_SECRET is the public demo fallback; set the staging webhook secret");
  }

  // Rule 3: telemetry must be ARMED — a blind load run is refused. Probes
  // /api/metrics with the run token; 200 = armed, anything else = refuse with
  // the recovery instruction (the token is provisioned by
  // scripts/ensure-preview-secrets.ts and loaded on preview restart).
  if (needsTelemetry) {
    if (!__ENV.METRICS_TOKEN) {
      throw new Error("[target-guard] REFUSED — METRICS_TOKEN env is required for load runs (in-flight observability is mandatory, not optional)");
    }
    const m = http.get(`${BASE}/api/metrics?format=prometheus`, {
      headers: { "X-Metrics-Token": __ENV.METRICS_TOKEN },
      tags: { name: "metrics_guard" },
    });
    if (m.status !== 200 || !m.body || String(m.body).indexOf("nomofee_up") === -1) {
      throw new Error(`[target-guard] REFUSED — /api/metrics telemetry is not armed (status ${m.status}). Recovery: bun scripts/ensure-preview-secrets.ts (provisions METRICS_TOKEN) then restart the preview so the standalone server loads it. A load run without telemetry is a blind run.`);
    }
  }

  if (confirm === "sandbox-preview") {
    console.log(`[target-guard] CONFIRMED target=sandbox-preview (production-mode PREVIEW on loopback, DB pin ${dep.dbFingerprint}) — this is the sandbox benchmark target per Part 1 §A.1, NOT a real production deployment; no live customer traffic is served by this process. Telemetry armed. base=${BASE}`);
  } else {
    console.log(`[target-guard] CONFIRMED target=${confirm} base=${BASE} nodeEnv=${dep.nodeEnv} dbFingerprint=${dep.dbFingerprint}`);
  }
  return { confirmed: confirm, base: BASE, fingerprint: dep.dbFingerprint, runId: RUN_ID };
}
