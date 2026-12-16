// TEST 7 — INVENTORY AND FLASH-SALE CONCURRENCY (mandatory).
// ----------------------------------------------------------------------------
// The benchmark doc's TEST 7: ONE dedicated synthetic product with deliberately
// LIMITED stock (FLASH_STOCK knob — run with --flash-stock 10) and N concurrent
// buyers (VUS knob — 20–50) all attempting to purchase the SAME SKU through the
// REAL application checkout + inventory transaction logic.
//
// Per buyer (one attempt each — per-vu-iterations):
//   pool session → add-to-cart(qty 1) → checkout create (unique idem key,
//   Retry-After honoured — the checkout admission gate may shed) → ~90% pay
//   via the signed webhook rail, ~10% abandon (real F3 reservation work).
//
// DB-side proof after the run (fixtures/verify.ts with FLASH_STOCK): no
// overselling (stock ≥ 0), stock + paid + pending == initial, every idem key →
// ≤1 order, exactly-once T1 money per paid order, ledger balanced.
// The admission gate's 503+Retry-After answers are EXPECTED controlled
// responses (semantic), never raw failures.
// Env knobs: VUS (buyers, default 25), PAY_CHANCE (default 0.9).
import { guardSetup } from "../helpers/guard.js";
import { loadFixtures } from "../helpers/fixtures.js";

// Init stage — k6 `open()` is only legal in the global scope.
const FIXTURES = loadFixtures();
import http from "k6/http";
import { sleep } from "k6";
import { Counter, Trend } from "k6/metrics";
import { thresholdsFor } from "../thresholds/thresholds.js";
import { smartRequest, withOrigin, payViaWebhook } from "../helpers/session.js";
import { paidOrders, checkouts, stage } from "../helpers/metrics.js";

const BASE = (__ENV.BASE ?? "http://127.0.0.1:3000").replace(/\/$/, "");
const WEBHOOK_SECRET = __ENV.WEBHOOK_SECRET ?? "";
const VUS = Number(__ENV.VUS ?? 25);
const PAY_CHANCE = Number(__ENV.PAY_CHANCE ?? 0.9);

const flashCheckoutMs = new Trend("flash_checkout_ms", true);
const flashWebhookMs = new Trend("flash_webhook_ms", true);
const flashBuyers = new Counter("flash_buyers_total"); // outcome=purchased|shed|rejected|abandoned

export let options = {
  scenarios: {
    flashsale: {
      executor: "per-vu-iterations",
      vus: VUS,
      iterations: 1,
      maxDuration: "4m",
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
  const fx = data.fx.flash;
  const pool = data.fx.sessions;
  const buyer = pool[__VU % pool.length];
  flashBuyers.add(1, { outcome: "attempted" });

  // brief human prelude — land and look at the product
  sleep(0.2 + Math.random() * 0.8);

  const headers = withOrigin({ "Content-Type": "application/json", cookie: buyer.cookie });
  const add = smartRequest(
    () => http.post(`${BASE}/api/cart/items`, JSON.stringify({ variantId: fx.variantId, qty: 1 }), { headers, tags: { name: "cart_add" } }),
    { reason: "cart_add" },
  );
  if (add.status !== 201 && add.status !== 200) {
    flashBuyers.add(1, { outcome: "cart_failed" });
    stage("flash", "cart_failed");
    return;
  }

  const idem = `lt-b7-${__ENV.RUN_ID ?? "b"}-vu${__VU}`;
  const body = JSON.stringify({
    items: [{ variantId: fx.variantId, qty: 1 }],
    customer: { name: "LT Bench Buyer", email: buyer.email },
    shippingAddress: { line1: "1 LT Jalan", city: "Kuala Lumpur", postcode: "50000", state: "Kuala Lumpur" },
    provider: "fpx_toyyibpay",
  });
  const coHeaders = withOrigin({ "Content-Type": "application/json", cookie: buyer.cookie, "Idempotency-Key": idem });
  const t = Date.now();
  const co = smartRequest(
    () => http.post(`${BASE}/api/checkout/create`, body, { headers: coHeaders, tags: { name: "checkout_create" } }),
    { reason: "checkout_create" },
  );
  flashCheckoutMs.add(Date.now() - t);

  const coData = co.json("data") ?? {};
  const ref = (coData.redirectUrl ?? "").split("/").pop() || coData.paymentGroupRef;
  let outcome = "error";
  if (co.status === 201 || co.status === 200) outcome = "created";
  else if (co.status === 409) outcome = "rejected";
  else if (co.status === 503) outcome = "shed";
  checkouts.add(1, { outcome });

  if (outcome !== "created" || !ref) {
    flashBuyers.add(1, { outcome: outcome === "shed" ? "shed" : "rejected" });
    stage("flash", outcome === "shed" ? "busy" : outcome);
    return;
  }

  if (Math.random() >= PAY_CHANCE) {
    // committed buyer who creates the order but never pays — the REAL F3
    // reservation the expiry sweep must restock later (by design in the model)
    flashBuyers.add(1, { outcome: "abandoned_after_create" });
    stage("flash", "abandoned");
    return;
  }

  sleep(0.2 + Math.random() * 0.5);
  const t2 = Date.now();
  const pay = payViaWebhook(WEBHOOK_SECRET, ref, coData.totalMinor);
  flashWebhookMs.add(Date.now() - t2);
  if (pay.status === 200) {
    paidOrders.add(1);
    flashBuyers.add(1, { outcome: "purchased" });
    stage("flash", "completed");
  } else {
    flashBuyers.add(1, { outcome: "pay_failed" });
    stage("flash", "pay_failed");
  }
}
