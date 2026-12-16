// TEST 9 — SELLER AND WORKER CONCURRENCY (seller-side isolation).
// ----------------------------------------------------------------------------
// The benchmark doc's TEST 9: concurrent seller activity WITHOUT buyer
// traffic — dashboard access, order listing, product listing, wallet and
// pending-release reads, plus a LOW-RATE [LT]-owned product mutation (PATCH
// description only — never title/slug/price/stock, so fixture identity and
// money state stay stable). The byte@nomofee.io session performs the
// mutations because bytebazaar owns the [LT] fixture products; the other
// sellers are read-only pollers. Worker/scheduler pressure runs THROUGH the
// app's live cron rails throughout (ticked by the expiry-scheduler service
// every 30 s — never artificially increased).
// Tenant isolation is proven DB-side afterwards: seller A's session can
// never read seller B's orders through /api/store/* (route-scoped by store).
// Env knobs: SELLERS (default 6), DURATION (default 3m), MUTATE_EVERY
// (iterations between mutations, default 7).
import { guardSetup } from "../helpers/guard.js";
import { loadFixtures } from "../helpers/fixtures.js";

// Init stage — k6 `open()` is only legal in the global scope.
const FIXTURES = loadFixtures();
import http from "k6/http";
import { sleep } from "k6";
import { Trend, Counter } from "k6/metrics";
import { thresholdsFor } from "../thresholds/thresholds.js";
import { sellerLatency } from "../helpers/metrics.js";
import { sellerLogin, withOrigin, smartRequest } from "../helpers/session.js";
import { SELLER_MIX } from "../data/funnel-weights.js";

const BASE = (__ENV.BASE ?? "http://127.0.0.1:3000").replace(/\/$/, "");
const SELLERS = Number(__ENV.SELLERS ?? 6);
const DURATION = __ENV.DURATION ?? "3m";
const MUTATE_EVERY = Number(__ENV.MUTATE_EVERY ?? 7);

const sellerMutationMs = new Trend("seller_mutation_ms", true);
const sellerMutations = new Counter("seller_mutation_total"); // outcome=ok|rejected
const sellerReads = new Counter("seller_read_total"); // endpoint=…

export let options = {
  scenarios: {
    sellers: {
      executor: "constant-vus",
      vus: SELLERS,
      duration: DURATION,
    },
  },
  thresholds: thresholdsFor(),
};

export function setup() {
  const guard = guardSetup();
  return { guard, fx: FIXTURES };
}

export default function (data) {
  const cache = (globalThis.__benchSeller = globalThis.__benchSeller || {});
  const key = `svu${__VU}`;
  if (!cache[key]) {
    // round-robin over the seeded sandbox sellers; byte (bytebazaar owner)
    // is always VU 1 so the [LT] mutation path is exercised by its rightful owner
    const email = __VU === 1 ? "byte@nomofee.io" : SELLER_MIX.emails[__VU % SELLER_MIX.emails.length];
    cache[key] = sellerLogin(email, SELLER_MIX.password);
  }
  const seller = cache[key];
  if (!seller?.bearer) return;

  const pick = Math.random();
  const t = Date.now();
  if (pick < 0.30) {
    http.get(`${BASE}/api/store/dashboard`, { headers: withOrigin(seller.bearer), tags: { name: "seller_dashboard" } });
    sellerReads.add(1, { endpoint: "dashboard" });
  } else if (pick < 0.60) {
    http.get(`${BASE}/api/store/orders?limit=10`, { headers: withOrigin(seller.bearer), tags: { name: "seller_orders" } });
    sellerReads.add(1, { endpoint: "orders" });
  } else if (pick < 0.78) {
    http.get(`${BASE}/api/store/products?limit=10`, { headers: withOrigin(seller.bearer), tags: { name: "seller_products" } });
    sellerReads.add(1, { endpoint: "products" });
  } else if (pick < 0.88) {
    http.get(`${BASE}/api/store/wallet`, { headers: withOrigin(seller.bearer), tags: { name: "seller_wallet" } });
    http.get(`${BASE}/api/store/pending-releases`, { headers: withOrigin(seller.bearer), tags: { name: "seller_pending_releases" } });
    sellerReads.add(1, { endpoint: "wallet" });
  } else if (pick < 0.94) {
    http.get(`${BASE}/api/store/me`, { headers: withOrigin(seller.bearer), tags: { name: "seller_me" } });
    sellerReads.add(1, { endpoint: "me" });
  } else {
    http.get(`${BASE}/api/store/notifications`, { headers: withOrigin(seller.bearer), tags: { name: "seller_notifications" } });
    sellerReads.add(1, { endpoint: "notifications" });
  }
  sellerLatency.add(Date.now() - t);

  // VU 1 (byte, the [LT] fixture owner) periodically PATCHes the [LT]
  // fixture product description — a real seller write at low rate.
  if (__VU === 1 && data.fx.flash?.productId && Math.random() < 1 / MUTATE_EVERY) {
    const body = JSON.stringify({ description: `[LT] bench seller-workload touch ${new Date().toISOString()}` });
    const t2 = Date.now();
    const r = smartRequest(
      () => http.patch(`${BASE}/api/store/products/${data.fx.flash.productId}`, body, { headers: withOrigin({ ...seller.bearer, "Content-Type": "application/json" }), tags: { name: "seller_product_patch" } }),
      { reason: "seller_product_patch" },
    );
    sellerMutationMs.add(Date.now() - t2);
    sellerMutations.add(1, { outcome: r.status === 200 ? "ok" : "rejected" });
  }

  sleep(3 + Math.random() * 2);
}
