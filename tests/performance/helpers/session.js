// ============================================================================
// SESSION — shopper + seller identity and the retry-honouring HTTP wrapper.
// ----------------------------------------------------------------------------
// §6 requirements implemented here:
//   • Session continuity (register once per VU, cookie carried on every call;
//     seller session minted once per RUN and shared read-only by pollers).
//   • Authentication realism (register → auto-login, or login fallback).
//   • §6.8 retry behaviour: 503-busy/429 → honour Retry-After (capped), retry
//     ONCE with the SAME idempotency key (checkout intent is never re-keyed);
//     transport failure → one backoff retry; after one failed retry, abandon.
// ============================================================================
import http from "k6/http";
import crypto from "k6/crypto";
import { sleep } from "k6";
import { retries, authOk } from "./metrics.js";
import { EXPECTED_STATUSES } from "./guard.js";

const BASE = (__ENV.BASE ?? "http://127.0.0.1:3000").replace(/\/$/, "");

// Browser-attribution headers the app's CSRF gate (src/proxy.ts F-01/F-19)
// requires on cookie-bearing mutations: real browsers always send
// `sec-fetch-site: same-origin` (Fetch Metadata — passes gate rule 3) and an
// Origin header matching the host (rule 4) on non-GETs. k6 traffic mirrors
// the same attribution — WITHOUT it every authenticated POST/PATCH/DELETE
// is correctly rejected with 403 CSRF_REJECTED (the gate working as built).
export function withOrigin(headers) {
  return { ...headers, Origin: BASE, "sec-fetch-site": "same-origin" };
}

export function cookieOf(res) {
  const raw = res.headers["Set-Cookie"] ?? "";
  if (!raw) return null;
  // Multiple cookies may arrive; keep the session-bearing pair intact.
  return raw.split(/,(?=[^;]+=)/).map((c) => c.split(";")[0]).join("; ");
}

/** §6.8 wrapper: one honouring retry on 503/429 with Retry-After, one on
 *  transport error; the caller passes idemKey=null for non-idempotent-safe
 *  calls. Returns the FINAL response (2nd attempt included). */
export function smartRequest(fn, opts = {}) {
  const { reason = "unknown", retryCapSec = 4 } = opts;
  let res = fn();
  if (res.status === 503 || res.status === 429) {
    // Header case varies by transport (HTTP/1 vs HTTP/2) — check both.
    const raRaw = res.headers["Retry-After"] ?? res.headers["retry-after"] ?? "0";
    const ra = Number(raRaw);
    const wait = Math.min(retryCapSec, Number.isFinite(ra) && ra > 0 ? ra : 1);
    retries.add(1, { reason: res.status === 429 ? "rate" : "busy" });
    sleep(wait);
    res = fn(); // SAME intent — same idempotency key, never re-keyed
  } else if (res.status === 0 && res.error) {
    retries.add(1, { reason: "transport" });
    sleep(0.5);
    res = fn();
  }
  return res;
}

/** Register idempotently → login fallback (proven pattern from loadtest-k6). */
export function newShopper(tag) {
  const email = `lt-${__ENV.RUN_ID ?? "p3"}-${tag}@lt.test`;
  const payload = JSON.stringify({ email, password: "LtBuyer123!", fullName: "LT P3 Buyer" });
  const reg = http.post(`${BASE}/api/auth/shopper/register`, payload, {
    headers: { "Content-Type": "application/json" },
    tags: { name: "shopper_register" },
  });
  let cookie = cookieOf(reg);
  if (!cookie || reg.status >= 400) {
    const login = smartRequest(
      () =>
        http.post(
          `${BASE}/api/auth/shopper/login`,
          JSON.stringify({ email, password: "LtBuyer123!" }),
          { headers: { "Content-Type": "application/json" }, tags: { name: "shopper_login" } },
        ),
      { reason: "shopper_login" },
    );
    cookie = cookieOf(login);
    authOk.add(login.status === 200);
    if (!cookie || login.status !== 200) return { email, cookie: null };
  } else {
    authOk.add(true);
  }
  return { email, cookie };
}

/** Seller session — minted ONCE per VU (rate limit: 10 login/min/IP) and
 *  reused for dashboard polling (read-only journeys, §6.6). */
export function sellerLogin(email, password) {
  const res = smartRequest(
    () =>
      http.post(
        `${BASE}/api/auth/login`,
        JSON.stringify({ email, password, portal: "seller" }),
        { headers: { "Content-Type": "application/json" }, tags: { name: "seller_login" } },
      ),
    { reason: "seller_login" },
  );
  const token = res.status === 200 ? res.json("data.token") : null;
  return { ok: Boolean(token), token, bearer: token ? { Authorization: `Bearer ${token}` } : null };
}

// ---------------------------------------------------------------------------
// Payment signing — the REAL signed-webhook pipeline (proven shape).
// ---------------------------------------------------------------------------
export function signWebhook(secret, ref, eventType, amountMinor, ts) {
  return crypto.hmac("sha256", secret, `${ref}.${eventType}.${amountMinor}.${ts}...`, "hex");
}

/** Pay a created checkout through the SIGNED webhook (the real pipeline). */
export function payViaWebhook(secret, ref, amountMinor) {
  const ts = Date.now();
  const sig = signWebhook(secret, ref, "payment.succeeded", amountMinor, ts);
  const r = http.post(
    `${BASE}/api/webhooks/payments/fpx_toyyibpay`,
    JSON.stringify({ providerRef: ref, eventType: "payment.succeeded", amountMinor, ts, sig }),
    { headers: { "Content-Type": "application/json" }, tags: { name: "payment_webhook" } },
  );
  const duplicate = r.status === 200 && r.json("data")?.duplicate === true;
  return { status: r.status, duplicate };
}

/** Pay via the deterministic mock-PSP simulate rail (no provider credits). */
export function payViaSimulate(ref) {
  const r = http.post(
    `${BASE}/api/checkout/payments/${ref}/simulate`,
    JSON.stringify({ result: "succeeded" }),
    { headers: { "Content-Type": "application/json" }, tags: { name: "payment_simulate" } },
  );
  return { status: r.status };
}

export { BASE, EXPECTED_STATUSES };
