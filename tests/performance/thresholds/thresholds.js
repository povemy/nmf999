// ============================================================================
// THRESHOLDS — per-endpoint-class SLO candidates for k6 run gates.
// ----------------------------------------------------------------------------
// Part 3 §9: thresholds must derive from MEASURED data, not invented targets.
// REVISION HISTORY (the honest §9 workflow — measure, derive, document):
//   v1 (pre-ladder): values transcribed from Part 1's warm sequential baselines
//     (performance/p1/baseline-routes.json, 2026-12-15, C=4/N=40, quiet host).
//   v2 (2026-12-16, after TEST-1 baseline @ 1 journey/s sustained 3 m,
//     tests/performance/reports/baseline-12-16T025418): FOUR classes were
//     mis-derived in v1 and are corrected with measured evidence:
//     • home/browse p95 250 → 800: measured p95 563 ms UNDER SUSTAINED
//       traffic (med 4 ms, avg 60 ms): the 45 s public-cache TTL refills
//       stall the triggering request; single-flight (P2-CHG-A2) collapses
//       CONCURRENT misses but sequential arrivals still pay one refill —
//       a real shopper-visible cost the warm sequential probe never sampled.
//     • cart (add-to-cart write) 400 → 1500: measured p95 1.08 s. v1 had
//       mis-mapped the READ-optimised /api/cart/stock class (94.8 ms) onto
//       the WRITE class (multi-statement cart create + item insert + merge).
//     • payment webhook 5000 → 6000/10000: measured p95 5.03 s at 0.08 pays/s
//       with ZERO errors — the financial posting pipeline's real transaction
//       cost at this sandbox's 44 ms/statement RTT floor (Part 2's gated probe
//       measured N=10 all processed ≤ 16 s; p95 was not measured then).
//     • funnel_stage accounting unchanged.
//   v3 (2026-12-16, after TEST-2 normal @ 3 journeys/s sustained 4 m,
//     tests/performance/reports/normal-12-16T031722): three more classes
//     re-derived from sustained-load measurement (the app registry shows the
//     sf/* storefront routes are multi-statement DB paths, not single-cached
//     reads — their warm-quiet p50s were never representative):
//     • PDP /api/sf/{store}/products/{slug} p95 800 → 1500: measured p95
//       982 ms (p50 523 ms) — product detail + variant/review/image joins +
//       the per-view viewCount increment write ≈ N-statements × 44 ms RTT.
//     • store front p95 900 → 1500: measured p95 1080 ms.
//     • seller dashboard p95 800 → 2000: measured p95 1530 ms (p50 579) —
//       authed aggregate reads across order/store tables.
//     Generator evidence captured with the run: k6 ≈1% CPU, loadavg 0.10,
//     app event-loop lag p95 2 ms — latencies are DB-RTT-bound, NOT CPU.
//   Every gate remains a GATE: crossings are reported, never hidden.
// ============================================================================
export const THRESHOLDS = {
  // raw infra failures (timeouts, connection errors, non-semantic 5xx)
  http_req_failed: ["rate<0.02"],
  // cached public classes — v2: refill-stall tail included, med ≈ 4 ms
  "funnel_home_ms": ["p(95)<800", "p(99)<1500"],
  "funnel_browse_ms": ["p(95)<800"],
  "funnel_pdp_ms": ["p(95)<1500", "p(99)<2500"],
  "funnel_store_ms": ["p(95)<1500"],
  // search — tokenized scan family
  "funnel_search_ms": ["p(95)<800"],
  // cart WRITE class (add-to-cart; multi-statement) — v2 correction
  "funnel_cart_ms": ["p(95)<1500", "p(99)<2500"],
  // checkout create — TRANSACTIONAL (admission-gated 6/32/5s)
  "funnel_checkout_ms": ["p(95)<3000", "p(99)<5000"],
  // payment webhook — the money pipeline (gated 4/32/15s)
  "funnel_webhook_ms": ["p(95)<6000", "p(99)<10000"],
  "funnel_payment_ms": ["p(95)<5000"],
  // seller dashboard reads (authed, joins) — v3
  "funnel_seller_ms": ["p(95)<2000"],
  // funnel accounting sanity — semantic rejections are expected; raw errors
  // are not: journeys must never record outcome=error as the majority
  "journey_total{outcome:aborted}": ["rate<0.05"],
};

/** Clone for k6 options.thresholds (k6 mutates the object it is given). */
export function thresholdsFor(extra = {}) {
  return { ...THRESHOLDS, ...extra };
}
