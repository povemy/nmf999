// ============================================================================
// METRICS — k6 custom time-series for the funnel stages (Part 3 §3.1 mirror).
// ----------------------------------------------------------------------------
// Per-stage latency Trends + funnel Counters (stage × outcome) + retry/abandon
// counters. Every series is TAGGED with stage/outcome — bounded tag sets by
// construction (no cardinality growth). These complement k6's built-in
// http_req_* series with the marketplace semantics the report needs:
// where in the funnel load was generated, and what each stage cost.
// ============================================================================
import { Trend, Counter, Rate } from "k6/metrics";

// Stage latency (ms) — one series per funnel stage.
export const homeLatency = new Trend("funnel_home_ms", true);
export const browseLatency = new Trend("funnel_browse_ms", true);
export const pdpLatency = new Trend("funnel_pdp_ms", true);
export const searchLatency = new Trend("funnel_search_ms", true);
export const storeLatency = new Trend("funnel_store_ms", true);
export const cartLatency = new Trend("funnel_cart_ms", true);
export const checkoutLatency = new Trend("funnel_checkout_ms", true);
export const paymentLatency = new Trend("funnel_payment_ms", true);
export const webhookLatency = new Trend("funnel_webhook_ms", true);
export const sellerLatency = new Trend("funnel_seller_ms", true);
export const socketLatency = new Trend("funnel_socket_ms", true);

// Funnel accounting — stage_total{stage,outcome}: entered | completed | abandoned | failed.
export const funnelStages = new Counter("funnel_stage_total");

// Checkout/payment outcomes (mirror of the proven loadtest-k6 counters).
export const checkouts = new Counter("checkout_create_total"); // outcome=success|rejected|overload|error
export const paidOrders = new Counter("paid_orders_total");
export const duplicateWebhooks = new Counter("duplicate_webhooks_total"); // outcome=converged|other
export const abandonedCarts = new Counter("abandoned_cart_total");
export const retries = new Counter("retry_total"); // reason=busy|rate|transport
export const authOk = new Rate("auth_ok_rate");
export const journeys = new Counter("journey_total"); // outcome=completed|busy|rejected|aborted

/** Central recorder so every scenario emits the SAME funnel shape. */
export function stage(stageName, outcome) {
  funnelStages.add(1, { stage: stageName, outcome });
}
