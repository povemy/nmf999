// TEST 8 — CHECKOUT AND PAYMENT CONCURRENCY + IDEMPOTENCY (mandatory proof).
// ----------------------------------------------------------------------------
// The benchmark doc's TEST 8, focused on the money-critical races:
//
//   GROUP A — sequential re-submission (the double-click / retry buyer):
//     one buyer submits checkout create TWICE back-to-back with the SAME
//     idem key (server must answer the replay through the idem path with
//     duplicate:true → exactly ONE order), then delivers the payment
//     webhook TWICE near-simultaneously (duplicate delivery must converge),
//     and every 5th buyer replays payment.failed → payment.succeeded
//     OUT OF ORDER (the app's hardened late-payment path — record its answer).
//
//   GROUP B — simultaneous duplicate submissions (VU pairs share one buyer
//     session + one idem key, both POST checkout/create within ~100 ms):
//     exactly one order per pair regardless of the race (DB-side proof).
//
// Fixtures used: the CONTENDED product (stock 500) so this test never
// interacts with the flash-sale fixture's arithmetic. DB-side proof via
// fixtures/verify.ts: idem keys → ≤1 order, exactly-once T1, ledger balanced.
// Env knobs: PAIRS (default 10 → 20 VUs), SEQUENTIAL (default 10).
import { guardSetup } from "../helpers/guard.js";
import { loadFixtures } from "../helpers/fixtures.js";

// Init stage — k6 `open()` is only legal in the global scope.
const FIXTURES = loadFixtures();
import http from "k6/http";
import { sleep } from "k6";
import { Counter, Trend, Rate } from "k6/metrics";
import { thresholdsFor } from "../thresholds/thresholds.js";
import { smartRequest, withOrigin, payViaWebhook, signWebhook } from "../helpers/session.js";
import { paidOrders, checkouts, duplicateWebhooks, stage } from "../helpers/metrics.js";

const BASE = (__ENV.BASE ?? "http://127.0.0.1:3000").replace(/\/$/, "");
const WEBHOOK_SECRET = __ENV.WEBHOOK_SECRET ?? "";
const PAIRS = Number(__ENV.PAIRS ?? 10); // simultaneous pairs (group B)
const SEQUENTIAL = Number(__ENV.SEQUENTIAL ?? 10); // sequential double-submitters (group A)

const idemCheckoutMs = new Trend("idem_checkout_ms", true);
const idemWebhookMs = new Trend("idem_webhook_ms", true);
const resubmitOutcomes = new Counter("idem_resubmit_total"); // outcome=original|replay_ok|replay_conflict|other
const webhookOutcomes = new Counter("idem_webhook_total"); // outcome=first|converged|out_of_order|failed_state|rejected
const oooAnswers = new Rate("idem_ooo_handled"); // out-of-order callbacks got a definitive (2xx/409) answer

export let options = {
  scenarios: {
    sequential: {
      executor: "per-vu-iterations",
      vus: SEQUENTIAL,
      iterations: 1,
      maxDuration: "4m",
      exec: "sequentialBuyer",
      startTime: "0s",
    },
    simultaneous: {
      executor: "per-vu-iterations",
      vus: PAIRS * 2,
      iterations: 1,
      maxDuration: "4m",
      exec: "simultaneousPair",
      startTime: "5s",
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

function makeCheckout(fx, buyer, idemKey) {
  const headers = withOrigin({ "Content-Type": "application/json", cookie: buyer.cookie, "Idempotency-Key": idemKey });
  const body = JSON.stringify({
    items: [{ variantId: fx.variantId, qty: 1 }],
    customer: { name: "LT Bench Buyer", email: buyer.email },
    shippingAddress: { line1: "1 LT Jalan", city: "Kuala Lumpur", postcode: "50000", state: "Kuala Lumpur" },
    provider: "fpx_toyyibpay",
  });
  const t = Date.now();
  const r = smartRequest(
    () => http.post(`${BASE}/api/checkout/create`, body, { headers, tags: { name: "checkout_create" } }),
    { reason: "checkout_create" },
  );
  idemCheckoutMs.add(Date.now() - t);
  const data = r.json("data") ?? {};
  const ref = (data.redirectUrl ?? "").split("/").pop() || data.paymentGroupRef;
  const outcome = r.status === 201 || r.status === 200 ? (data.duplicate ? "replay_ok" : "original") : r.status === 409 ? "replay_conflict" : r.status === 503 ? "shed" : "other";
  checkouts.add(1, { outcome });
  return { status: r.status, outcome, ref, totalMinor: data.totalMinor, duplicate: data.duplicate === true };
}

// GROUP A — sequential double-click buyer: create → re-create (same key) →
// pay → duplicate webhook (100 ms apart) → (every 5th) failed-then-succeeded.
export function sequentialBuyer(data) {
  const fx = data.fx.contended;
  const pool = data.fx.sessions;
  const buyer = pool[__VU % pool.length];
  const idem = `lt-b8-${__ENV.RUN_ID ?? "b"}-seq${__VU}`;

  // cart prelude (one add; the checkout body is explicit anyway)
  const headers = withOrigin({ "Content-Type": "application/json", cookie: buyer.cookie });
  smartRequest(
    () => http.post(`${BASE}/api/cart/items`, JSON.stringify({ variantId: fx.variantId, qty: 1 }), { headers, tags: { name: "cart_add" } }),
    { reason: "cart_add" },
  );

  const first = makeCheckout(fx, buyer, idem);
  if (!first.ref) {
    stage("idem", "create_failed");
    return;
  }
  resubmitOutcomes.add(1, { outcome: first.outcome });

  // the double-click: same idem key, immediately again
  sleep(0.25);
  const second = makeCheckout(fx, buyer, idem);
  resubmitOutcomes.add(1, { outcome: second.outcome });

  // pay — then near-simultaneous duplicate delivery
  sleep(0.5);
  const t = Date.now();
  const pay1 = payViaWebhook(WEBHOOK_SECRET, first.ref, first.totalMinor);
  idemWebhookMs.add(Date.now() - t);
  const t2 = Date.now();
  const pay2 = payViaWebhook(WEBHOOK_SECRET, first.ref, first.totalMinor);
  idemWebhookMs.add(Date.now() - t2);
  webhookOutcomes.add(1, { outcome: pay1.status === 200 ? "first" : "failed_state" });
  webhookOutcomes.add(1, { outcome: pay2.status === 200 ? (pay2.duplicate ? "converged" : "first") : "failed_state" });
  if (pay1.status === 200) {
    paidOrders.add(1);
    duplicateWebhooks.add(1, { outcome: pay2.duplicate ? "converged" : "other" });
    stage("idem", "completed");
  } else {
    stage("idem", "pay_failed");
  }

  // every 5th buyer: OUT-OF-ORDER callbacks — payment.failed lands BEFORE
  // payment.succeeded on a fresh intent. Record the app's answer (2xx or a
  // definitive semantic 4xx is a handled outcome; a hang/500 is not).
  if (__VU % 5 === 0 && WEBHOOK_SECRET) {
    const idemO = `${idem}-ooo`;
    sleep(0.5);
    const oooCreate = makeCheckout(fx, buyer, idemO);
    if (oooCreate.ref) {
      const ts = Date.now();
      const failedSig = signWebhook(WEBHOOK_SECRET, oooCreate.ref, "payment.failed", oooCreate.totalMinor, ts);
      const t3 = Date.now();
      const failed = http.post(
        `${BASE}/api/webhooks/payments/fpx_toyyibpay`,
        JSON.stringify({ providerRef: oooCreate.ref, eventType: "payment.failed", amountMinor: oooCreate.totalMinor, ts, sig: failedSig }),
        { headers: { "Content-Type": "application/json" }, tags: { name: "payment_webhook" } },
      );
      idemWebhookMs.add(Date.now() - t3);
      webhookOutcomes.add(1, { outcome: "ooo_failed_sent" });
      sleep(0.75);
      const t4 = Date.now();
      const late = payViaWebhook(WEBHOOK_SECRET, oooCreate.ref, oooCreate.totalMinor);
      idemWebhookMs.add(Date.now() - t4);
      webhookOutcomes.add(1, { outcome: late.status === 200 ? "ooo_late_accepted" : "ooo_late_rejected" });
      oooAnswers.add(late.status === 200 || late.status === 409 || late.status === 422);
    }
  }
}

// GROUP B — simultaneous pair: VUs 2k/2k+1 share ONE session and ONE idem key;
// both POST checkout/create at once. Whichever wins, exactly one order must
// exist per pair (DB-side proof via verify.ts).
export function simultaneousPair(data) {
  const fx = data.fx.contended;
  const pool = data.fx.sessions;
  const pairIndex = Math.floor(__VU / 2);
  const buyer = pool[pairIndex % pool.length];
  const idem = `lt-b8-${__ENV.RUN_ID ?? "b"}-pair${pairIndex}`;
  const jitter = 0.05 + Math.random() * 0.15;
  sleep(jitter); // desynchronise by ≤200 ms — a true race window

  const headers = withOrigin({ "Content-Type": "application/json", cookie: buyer.cookie });
  smartRequest(
    () => http.post(`${BASE}/api/cart/items`, JSON.stringify({ variantId: fx.variantId, qty: 1 }), { headers, tags: { name: "cart_add" } }),
    { reason: "cart_add" },
  );
  const r = makeCheckout(fx, buyer, idem);
  resubmitOutcomes.add(1, { outcome: r.outcome });
  // the winner of the pair pays so the money path is exercised per pair
  if (r.ref && __VU % 2 === 0) {
    sleep(0.5);
    const pay = payViaWebhook(WEBHOOK_SECRET, r.ref, r.totalMinor);
    webhookOutcomes.add(1, { outcome: pay.status === 200 ? "first" : "failed_state" });
    if (pay.status === 200) {
      paidOrders.add(1);
      stage("idem", "completed");
    }
  }
}
