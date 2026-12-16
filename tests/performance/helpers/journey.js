// ============================================================================
// JOURNEY — the realistic A-to-Z funnel (Part 3 §6).
// ----------------------------------------------------------------------------
// One journey == one simulated visitor session with HUMAN structure:
//   enter → (80%) browse several pages → (60%) cart ops → (40%) checkout create
//   → (50% of creators) pay via the signed-webhook pipeline.
// Every stage records funnel_stage_total{stage, entered|completed|abandoned},
// think-time sleeps sit between stages, and abandonment is IN the model — the
// unpaid checkouts intentionally left behind are real expiry-sweep (F3) work.
//
// PAYMENT uses the signed-webhook rail (WEBHOOK_SECRET env — the sandbox PSP
// secret, never a production one; the guard refuses the demo fallback for
// staging and the sandbox value is the correct sandbox credential). NO real
// provider credits are consumed: fpx_toyyibpay is the deterministic mock
// provider; Curlec/EasyParcel are never called by this suite.
//
// SELLER activity (§6.6) rides a separate weighted thread inside scenarios
// (see sellerPoll) — read-only dashboard polling with a shared session.
// ============================================================================
import http from "k6/http";
import { sleep } from "k6";
import { FUNNEL, THINK, BROWSE_MIX, CART_MIX, PAY_MIX, thinkTime } from "../data/funnel-weights.js";
import {
  homeLatency, browseLatency, pdpLatency, searchLatency, storeLatency,
  cartLatency, checkoutLatency, paymentLatency, webhookLatency, sellerLatency,
  checkouts, paidOrders, duplicateWebhooks, abandonedCarts, journeys, stage, authOk,
} from "./metrics.js";
import { smartRequest, newShopper, payViaWebhook, payViaSimulate, withOrigin } from "./session.js";

const BASE = (__ENV.BASE ?? "http://127.0.0.1:3000").replace(/\/$/, "");
const WEBHOOK_SECRET = __ENV.WEBHOOK_SECRET ?? "";

// ---------------------------------------------------------------------------
// Stage 1 — homepage/discovery (100% of visitors)
// ---------------------------------------------------------------------------
export function stageHome() {
  stage("home", "entered");
  const t = Date.now();
  const r = http.get(`${BASE}/api/market/home`, { tags: { name: "market_home" } });
  homeLatency.add(Date.now() - t);
  if (r.status !== 200) { stage("home", "failed"); return false; }
  stage("home", "completed");
  return true;
}

// ---------------------------------------------------------------------------
// Stage 2 — browse (80%): listings, search, store fronts, PDPs — randomized
// ---------------------------------------------------------------------------
function pickWeighted(items) {
  const total = items.reduce((a, b) => a + b.w, 0);
  let r = Math.random() * total;
  for (const it of items) { r -= it.w; if (r <= 0) return it; }
  return items[items.length - 1];
}

export function stageBrowse(catalog) {
  stage("browse", "entered");
  const visits = 2 + Math.floor(Math.random() * 3); // 2..4 page visits
  let pdpDone = false;
  for (let i = 0; i < visits; i++) {
    const pick = pickWeighted([
      { w: BROWSE_MIX.listingPages.weight, kind: "listing" },
      { w: BROWSE_MIX.searchSuggest.weight, kind: "search" },
      { w: BROWSE_MIX.storeFront.weight, kind: "store" },
      { w: BROWSE_MIX.productDetail.weight, kind: "pdp" },
      { w: BROWSE_MIX.relatedSearch.weight, kind: "related" },
    ]);
    const kind = pick.kind; // pickWeighted returns the weighted ITEM — take its .kind
    if (kind === "listing") {
      const p = BROWSE_MIX.listingPages.pages[Math.floor(Math.random() * 3)];
      const s = BROWSE_MIX.listingPages.sizes[Math.floor(Math.random() * 3)];
      const t = Date.now();
      const r = http.get(`${BASE}/api/market/products?page=${p}&size=${s}`, { tags: { name: "market_products" } });
      browseLatency.add(Date.now() - t);
      collectSlugs(catalog, r);
    } else if (kind === "search" || kind === "related") {
      const qs = kind === "search" ? BROWSE_MIX.searchSuggest.queries : BROWSE_MIX.relatedSearch.queries;
      const q = qs[Math.floor(Math.random() * qs.length)];
      const t = Date.now();
      http.get(`${BASE}/api/market/search/suggest?q=${encodeURIComponent(q)}`, { tags: { name: "search_suggest" } });
      const r = http.get(`${BASE}/api/market/products?search=${encodeURIComponent(q)}&sort=relevance&size=12`, { tags: { name: "search_results" } });
      searchLatency.add(Date.now() - t);
      collectSlugs(catalog, r);
    } else if (kind === "store") {
      const st = BROWSE_MIX.storeFront.stores[Math.floor(Math.random() * BROWSE_MIX.storeFront.stores.length)];
      const t = Date.now();
      http.get(`${BASE}/api/sf/${st}`, { tags: { name: "store_front" } });
      http.get(`${BASE}/api/sf/${st}/products?size=12`, { tags: { name: "store_products" } });
      storeLatency.add(Date.now() - t);
    } else {
      const slugPick = pickSlug(catalog);
      if (!slugPick) { continue; }
      const [storeSlug, productSlug] = slugPick.split("|");
      const t = Date.now();
      http.get(`${BASE}/api/sf/${storeSlug}/products/${productSlug}`, { tags: { name: "pdp" } });
      pdpLatency.add(Date.now() - t);
      pdpDone = true;
    }
    sleep(thinkTime(THINK.betweenBrowsePages));
  }
  stage("browse", "completed");
  return pdpDone;
}

function pickSlug(catalog) {
  const pool = catalog.slugRotation ?? [];
  const live = pool.filter((s) => s && s !== "|");
  if (live.length === 0) return null;
  return live[Math.floor(Math.random() * live.length)];
}

/** Market products listing responses carry a BARE array in data — collect
 *  store|slug pairs for PDP rotation (verified against the live route). */
function collectSlugs(catalog, res) {
  if (res.status !== 200 || !catalog) return;
  const items = res.json("data");
  if (!Array.isArray(items) || !items.length) return;
  for (const it of items) {
    if (it?.slug && it?.storeSlug) {
      const pair = `${it.storeSlug}|${it.slug}`;
      if (!catalog.slugRotation.includes(pair) && catalog.slugRotation.length < 40) {
        catalog.slugRotation.push(pair);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Stage 3 — cart (60% of browsers): add / update / remove / re-fetch
// ---------------------------------------------------------------------------
export function stageCart(fixture, shopper) {
  stage("cart", "entered");
  const headers = withOrigin({ "Content-Type": "application/json", cookie: shopper.cookie });
  const qty = CART_MIX.addQty.min + Math.floor(Math.random() * (CART_MIX.addQty.max - CART_MIX.addQty.min + 1));
  const t0 = Date.now();
  const add = smartRequest(
    () =>
      http.post(
        `${BASE}/api/cart/items`,
        JSON.stringify({ variantId: fixture.variantId, qty }),
        { headers, tags: { name: "cart_add" } },
      ),
    { reason: "cart_add" },
  );
  cartLatency.add(Date.now() - t0);
  if (add.status !== 201 && add.status !== 200) { stage("cart", "failed"); return { ok: false }; }

  const cartRes = http.get(`${BASE}/api/cart`, { headers, tags: { name: "cart_get" } });
  const items = cartRes.json("data.cart.items") ?? [];
  const line = items.find((it) => it.variantId === fixture.variantId) ?? items[0];

  if (line && Math.random() < CART_MIX.updateCartChance) {
    sleep(thinkTime(THINK.cartOps));
    smartRequest(
      () =>
        http.patch(
          `${BASE}/api/cart/items/${line.id}`,
          JSON.stringify({ qty: Math.max(1, qty + 1) }),
          { headers, tags: { name: "cart_update" } },
        ),
      { reason: "cart_update" },
    );
  }
  if (line && Math.random() < CART_MIX.removeCartChance) {
    sleep(thinkTime(THINK.cartOps));
    smartRequest(
      () =>
        http.del(`${BASE}/api/cart/items/${line.id}`, { headers, tags: { name: "cart_remove" } }),
      { reason: "cart_remove" },
    );
    abandonedCarts.add(1);
    stage("cart", "abandoned");
    return { ok: false, abandoned: true };
  }
  if (Math.random() < CART_MIX.reFetchCartChance) {
    sleep(thinkTime(THINK.cartOps));
    http.get(`${BASE}/api/cart`, { headers, tags: { name: "cart_refetch" } });
    // live stock probe — the P1-CHG-01 optimised single-statement route
    // (GET ?ids= — the route's live contract, verified)
    smartRequest(
      () => http.get(`${BASE}/api/cart/stock?ids=${fixture.variantId}`, { headers, tags: { name: "cart_stock" } }),
      { reason: "cart_stock" },
    );
  }
  stage("cart", "completed");
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Stage 4 — checkout (40% of cart-completers... 40% of all visitors)
// ---------------------------------------------------------------------------
export function stageCheckout(fixture, shopper, idemKey) {
  stage("checkout", "entered");
  const headers = withOrigin({ "Content-Type": "application/json", cookie: shopper.cookie, "Idempotency-Key": idemKey });
  sleep(thinkTime(THINK.beforeCheckout));

  // methods + quote — the pre-flight shoppers see
  http.get(`${BASE}/api/checkout/methods`, { headers, tags: { name: "checkout_methods" } });
  const quote = http.post(
    `${BASE}/api/checkout/quote`,
    JSON.stringify({ items: [{ variantId: fixture.variantId, qty: 1 }] }),
    { headers, tags: { name: "checkout_quote" } },
  );

  const body = JSON.stringify({
    items: [{ variantId: fixture.variantId, qty: 1 }],
    customer: { name: "LT P3 Buyer", email: shopper.email },
    shippingAddress: { line1: "1 LT Jalan", city: "Kuala Lumpur", postcode: "50000", state: "Kuala Lumpur" },
    provider: "fpx_toyyibpay",
  });
  const t = Date.now();
  const r = smartRequest(
    () => http.post(`${BASE}/api/checkout/create`, body, { headers, tags: { name: "checkout_create" } }),
    { reason: "checkout_create" },
  );
  const ms = Date.now() - t;
  checkoutLatency.add(ms);
  const data = r.json("data") ?? {};
  const ref = (data.redirectUrl ?? "").split("/").pop() || data.paymentGroupRef;

  let outcome = "error";
  if (r.status === 201 || r.status === 200) outcome = "success";
  else if (r.status === 409) outcome = "rejected";
  else if (r.status === 503) outcome = "overload";
  checkouts.add(1, { outcome });
  if (outcome !== "success" || !ref) {
    stage("checkout", outcome === "overload" ? "busy" : "rejected");
    return { outcome, ref: null, amountMinor: null };
  }
  stage("checkout", "completed");
  return { outcome: "success", ref, amountMinor: data.totalMinor };
}

// ---------------------------------------------------------------------------
// Stage 5 — pay (20% of all visitors = 50% of checkout creators)
// ---------------------------------------------------------------------------
export function stagePay(ref, amountMinor) {
  stage("pay", "entered");
  sleep(thinkTime(THINK.beforePay));
  const useWebhook = WEBHOOK_SECRET && __ENV.PAY_RAIL !== "simulate";
  let pay;
  if (useWebhook) {
    const t = Date.now();
    pay = payViaWebhook(WEBHOOK_SECRET, ref, amountMinor);
    webhookLatency.add(Date.now() - t);
    if (pay.status === 200) {
      paidOrders.add(1);
      if (pay.duplicate) duplicateWebhooks.add(1, { outcome: "converged" });
    }
  } else {
    const t = Date.now();
    pay = payViaSimulate(ref);
    paymentLatency.add(Date.now() - t);
    if (pay.status === 200) paidOrders.add(1);
  }
  if (pay.status !== 200) { stage("pay", "failed"); return "aborted"; }
  stage("pay", "completed");
  return "completed";
}

// ---------------------------------------------------------------------------
// Seller poll (§6.6) — read-only dashboard activity with a shared session.
// ---------------------------------------------------------------------------
export function sellerPoll(seller) {
  if (!seller?.bearer) return;
  const which = pickWeighted([
    { w: 3, kind: "dashboard" },
    { w: 3, kind: "orders" },
    { w: 2, kind: "products" },
    { w: 1, kind: "me" },
  ]);
  const t = Date.now();
  if (which.kind === "dashboard") {
    http.get(`${BASE}/api/store/dashboard`, { headers: withOrigin(seller.bearer), tags: { name: "seller_dashboard" } });
  } else if (which.kind === "orders") {
    http.get(`${BASE}/api/store/orders?limit=10`, { headers: withOrigin(seller.bearer), tags: { name: "seller_orders" } });
  } else if (which.kind === "products") {
    http.get(`${BASE}/api/store/products?limit=10`, { headers: withOrigin(seller.bearer), tags: { name: "seller_products" } });
  } else {
    http.get(`${BASE}/api/store/me`, { headers: withOrigin(seller.bearer), tags: { name: "seller_me" } });
  }
  sellerLatency.add(Date.now() - t);
}

// ---------------------------------------------------------------------------
// THE VISITOR JOURNEY — weighted funnel with real abandonment
// ---------------------------------------------------------------------------
export function journeyOnce(fixture, shopperCache, vuTag, iter, opts = {}) {
  const catalog = shopperCache.catalog ?? (shopperCache.catalog = { slugRotation: opts.slugRotation ?? [] });
  // force (smoke/wiring tests): every stage runs — deterministic full path.
  const p = (v) => (opts.force ? 1 : v);

  if (!stageHome()) { journeys.add(1, { outcome: "aborted" }); return "aborted"; }
  sleep(thinkTime(THINK.afterHome));

  if (Math.random() >= p(FUNNEL.browse)) { stage("browse", "abandoned"); journeys.add(1, { outcome: "left_early" }); return "left_early"; }
  stageBrowse(catalog);
  sleep(thinkTime(THINK.afterPdp));

  if (!shopperCache.cookie) {
    if (opts.pool && opts.pool.length > 0) {
      // Seeded session pool (fixtures): real Session rows created DB-side so
      // the app's own anti-brute-force login limits (10/min/IP — correct
      // production posture, deliberately NOT weakened) never throttle the
      // funnel. One stable pool identity per VU.
      const pick = opts.pool[Math.abs(__VU) % opts.pool.length];
      shopperCache.email = pick.email;
      shopperCache.cookie = pick.cookie;
      authOk.add(true);
    } else {
      const s = newShopper(vuTag);
      shopperCache.email = s.email;
      shopperCache.cookie = s.cookie;
    }
  }
  if (!shopperCache.cookie) { journeys.add(1, { outcome: "aborted" }); return "aborted"; }

  if (Math.random() >= p(FUNNEL.addToCart)) { stage("cart", "abandoned"); journeys.add(1, { outcome: "browsed_only" }); return "browsed_only"; }
  const cart = stageCart(fixture, shopperCache);
  if (!cart.ok && cart.abandoned) { journeys.add(1, { outcome: "cart_abandoned" }); return "cart_abandoned"; }
  if (!cart.ok) { journeys.add(1, { outcome: "aborted" }); return "aborted"; }

  if (Math.random() >= p(FUNNEL.checkout)) { stage("checkout", "abandoned"); journeys.add(1, { outcome: "cart_only" }); return "cart_only"; }
  const idem = `lt-p3-${__ENV.RUN_ID ?? "p3"}-${vuTag}-${iter}`;
  const co = stageCheckout(fixture, shopperCache, idem);
  if (co.outcome !== "success") {
    journeys.add(1, { outcome: co.outcome === "overload" ? "busy" : co.outcome });
    return co.outcome === "overload" ? "busy" : co.outcome;
  }

  if (Math.random() >= p(FUNNEL.pay / FUNNEL.checkout)) {
    // checkout created, never paid — REAL expiry-sweep (F3) backlog work
    stage("pay", "abandoned");
    journeys.add(1, { outcome: "checkout_abandoned" });
    return "checkout_abandoned";
  }
  const res = stagePay(co.ref, co.amountMinor);
  if (Math.random() < PAY_MIX.duplicateWebhookChance && WEBHOOK_SECRET && __ENV.PAY_RAIL !== "simulate") {
    // §6.5 duplicate delivery — the webhook pipeline must converge (idempotent)
    const dup = payViaWebhook(WEBHOOK_SECRET, co.ref, co.amountMinor);
    if (dup.status === 200) duplicateWebhooks.add(1, { outcome: dup.duplicate ? "converged" : "first" });
  }
  journeys.add(1, { outcome: res === "completed" ? "completed" : "aborted" });
  return res;
}
