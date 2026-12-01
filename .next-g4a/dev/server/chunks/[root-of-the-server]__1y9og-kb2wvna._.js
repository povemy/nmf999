module.exports = [
"[externals]/crypto [external] (crypto, cjs)", ((__turbopack_context__, module, exports) => {

var mod = __turbopack_context__.x("crypto", () => require("crypto"));

module.exports = mod;
}),
"[externals]/next/dist/build/adapter/setup-node-env.external.js [external] (next/dist/build/adapter/setup-node-env.external.js, cjs)", ((__turbopack_context__, module, exports) => {

var mod = __turbopack_context__.x("next/dist/build/adapter/setup-node-env.external.js", () => require("next/dist/build/adapter/setup-node-env.external.js"));

module.exports = mod;
}),
"[externals]/next/dist/compiled/@opentelemetry/api [external] (next/dist/compiled/@opentelemetry/api, cjs)", ((__turbopack_context__, module, exports) => {

var mod = __turbopack_context__.x("next/dist/compiled/@opentelemetry/api", () => require("next/dist/compiled/@opentelemetry/api"));

module.exports = mod;
}),
"[externals]/next/dist/server/app-render/action-async-storage.external.js [external] (next/dist/server/app-render/action-async-storage.external.js, cjs)", ((__turbopack_context__, module, exports) => {

var mod = __turbopack_context__.x("next/dist/server/app-render/action-async-storage.external.js", () => require("next/dist/server/app-render/action-async-storage.external.js"));

module.exports = mod;
}),
"[externals]/next/dist/server/app-render/after-task-async-storage.external.js [external] (next/dist/server/app-render/after-task-async-storage.external.js, cjs)", ((__turbopack_context__, module, exports) => {

var mod = __turbopack_context__.x("next/dist/server/app-render/after-task-async-storage.external.js", () => require("next/dist/server/app-render/after-task-async-storage.external.js"));

module.exports = mod;
}),
"[externals]/next/dist/server/app-render/work-async-storage.external.js [external] (next/dist/server/app-render/work-async-storage.external.js, cjs)", ((__turbopack_context__, module, exports) => {

var mod = __turbopack_context__.x("next/dist/server/app-render/work-async-storage.external.js", () => require("next/dist/server/app-render/work-async-storage.external.js"));

module.exports = mod;
}),
"[externals]/next/dist/server/app-render/work-unit-async-storage.external.js [external] (next/dist/server/app-render/work-unit-async-storage.external.js, cjs)", ((__turbopack_context__, module, exports) => {

var mod = __turbopack_context__.x("next/dist/server/app-render/work-unit-async-storage.external.js", () => require("next/dist/server/app-render/work-unit-async-storage.external.js"));

module.exports = mod;
}),
"[externals]/next/dist/server/lib/incremental-cache/memory-cache.external.js [external] (next/dist/server/lib/incremental-cache/memory-cache.external.js, cjs)", ((__turbopack_context__, module, exports) => {

var mod = __turbopack_context__.x("next/dist/server/lib/incremental-cache/memory-cache.external.js", () => require("next/dist/server/lib/incremental-cache/memory-cache.external.js"));

module.exports = mod;
}),
"[externals]/next/dist/server/lib/incremental-cache/shared-cache-controls.external.js [external] (next/dist/server/lib/incremental-cache/shared-cache-controls.external.js, cjs)", ((__turbopack_context__, module, exports) => {

var mod = __turbopack_context__.x("next/dist/server/lib/incremental-cache/shared-cache-controls.external.js", () => require("next/dist/server/lib/incremental-cache/shared-cache-controls.external.js"));

module.exports = mod;
}),
"[externals]/next/dist/server/lib/incremental-cache/tags-manifest.external.js [external] (next/dist/server/lib/incremental-cache/tags-manifest.external.js, cjs)", ((__turbopack_context__, module, exports) => {

var mod = __turbopack_context__.x("next/dist/server/lib/incremental-cache/tags-manifest.external.js", () => require("next/dist/server/lib/incremental-cache/tags-manifest.external.js"));

module.exports = mod;
}),
"[externals]/next/dist/server/lib/router-utils/instrumentation-globals.external.js [external] (next/dist/server/lib/router-utils/instrumentation-globals.external.js, cjs)", ((__turbopack_context__, module, exports) => {

var mod = __turbopack_context__.x("next/dist/server/lib/router-utils/instrumentation-globals.external.js", () => require("next/dist/server/lib/router-utils/instrumentation-globals.external.js"));

module.exports = mod;
}),
"[externals]/next/dist/server/runtime-reacts.external.js [external] (next/dist/server/runtime-reacts.external.js, cjs)", ((__turbopack_context__, module, exports) => {

var mod = __turbopack_context__.x("next/dist/server/runtime-reacts.external.js", () => require("next/dist/server/runtime-reacts.external.js"));

module.exports = mod;
}),
"[externals]/node:async_hooks [external] (node:async_hooks, cjs)", ((__turbopack_context__, module, exports) => {

var mod = __turbopack_context__.x("node:async_hooks", () => require("node:async_hooks"));

module.exports = mod;
}),
"[externals]/node:path [external] (node:path, cjs)", ((__turbopack_context__, module, exports) => {

var mod = __turbopack_context__.x("node:path", () => require("node:path"));

module.exports = mod;
}),
"[externals]/node:stream [external] (node:stream, cjs)", ((__turbopack_context__, module, exports) => {

var mod = __turbopack_context__.x("node:stream", () => require("node:stream"));

module.exports = mod;
}),
"[externals]/path [external] (path, cjs)", ((__turbopack_context__, module, exports) => {

var mod = __turbopack_context__.x("path", () => require("path"));

module.exports = mod;
}),
"[project]/src/proxy.ts [middleware] (ecmascript)", ((__turbopack_context__) => {
"use strict";

__turbopack_context__.s([
    "config",
    ()=>config,
    "default",
    ()=>proxy
]);
// ============================================================================
// src/proxy.ts — F-01 (CRITICAL) CSRF remediation.
// ============================================================================
// Next.js 16 proxy convention (middleware renamed to proxy in 16.x — verified
// against next@16.1.3 PROXY_FILENAME). Runs for /api/* requests only.
//
// WHAT THIS GATE DOES — every NON-safe (POST/PATCH/PUT/DELETE) request to the
// API must prove it originates from THIS application, unless the route
// authenticates itself by another mechanism (HMAC signature / shared secret /
// single-use token — the exemption list below).
//
// Rules, in order:
//   1. Bearer Authorization header present → ALLOW. A custom header cannot be
//      attached by a cross-site page without a CORS preflight, and this app
//      grants no cross-origin CORS — so a Bearer-bearing request is never an
//      ambient-cookie forgery. (This is the iframe/preview-panel path.)
//   2. App client marker header (X-SM-Client: web) present → ALLOW. Identical
//      trust class as (1): every fetch() the app's own JS makes attaches this
//      custom header, and cross-site pages CANNOT set custom headers without a
//      CORS preflight (which this app never grants — verified: no
//      Access-Control-Allow-* is emitted anywhere). Critically this covers
//      PRE-AUTH requests (login/register): the Bearer bridge only exists after
//      a session exists, but the marker proves "our own JavaScript" even when
//      the user has no token yet — including inside sandboxed iframes with
//      opaque (null) origins.
//   3. Sec-Fetch-Site evidence (Fetch Metadata): same-origin / same-site / none
//      → ALLOW; cross-site → REJECT. The browser computes this value against
//      the URL it is actually fetching (the app's real public origin), so it is
//      IMMUNE to proxy chains that rewrite the Host header between the browser
//      and this process. This is what fixes preview-panel logins for good:
//      the browser truthfully says "same-origin" while the Origin↔Host string
//      comparison fails purely because a gateway rewrote Host.
//   4. Origin header present → the origin's host must match the request's own
//      host (Host header, honouring x-forwarded-host behind the gateway).
//      "null" origin (sandboxed frame / data: URL) → REJECT. (Legacy browsers
//      without Fetch Metadata support.)
//   5. Content-type gate: requests that declare a body must be JSON (the app
//      has no form-encoded or multipart endpoints — verified). A classic
//      cross-site <form> POST (urlencoded/text/plain) is rejected with 415
//      even on browsers that lack Sec-Fetch-Site.
//   6. Neither Origin nor Sec-Fetch-Site → ALLOW (non-browser client: curl,
//      scripts, PSP delivery, scheduler — no ambient cookie authority in
//      practice).
//
// WHAT IT DOES NOT DO — it does not weaken or replace session authentication
// (lib/auth.ts still validates every request), and it deliberately does NOT
// block all cross-origin traffic: the legitimate architecture (portal iframes
// carrying the Bearer bridge) keeps working, and HMAC-authenticated webhook
// endpoints are exempt because they never rely on cookies.
//
// ============================================================================
// G0.4 (GROUNDWORK-ROADMAP.md) — CORS ALLOWLIST LAYER for split hosting /
// native clients. Next to the (still enforced) same-origin CSRF posture, the
// API can EXPLICITLY trust a configured list of origins via
// CORS_ALLOWED_ORIGINS (comma-separated bare origins, e.g.
// "https://www.nomofee.io,https://app.nomofee.io,capacitor://localhost").
//
//   • UNSET/empty (the sandbox default) → the layer is fully dormant: no
//     Access-Control-Allow-* header is ever emitted and the gate behaves
//     byte-identically to the pre-G0 rules below ("this app never grants
//     CORS" stays true until an operator deliberately opts in).
//   • SET → for requests whose Origin is on the list:
//       - preflights (OPTIONS + Access-Control-Request-Method) are answered
//         directly with 204 + the full CORS header set (the browser-side
//         requirement for cross-origin custom headers like Authorization /
//         X-SM-Client — without this, split-tier fetches die in preflight);
//       - every other response carries Access-Control-Allow-Origin (exact
//         reflection — never "*" because credentialed requests need the
//         specific origin) + Allow-Credentials + Vary: Origin;
//       - the CSRF gate treats the origin as trusted, BEFORE the
//         Sec-Fetch-Site/Origin-host rules that would otherwise classify it
//         as cross-site. Trust is explicit allowlist membership, not pattern.
//   • Everything else (Origin absent, or not allowlisted) → unchanged rules.
//     Origins NOT on the list get zero CORS headers — the browser itself
//     blocks their cross-origin reads even if the gate would allow the
//     request (e.g. a Bearer-bearing script).
// ============================================================================
// G4 (webhost ops core) — /uploads/ → R2 CDN REDIRECT (runtime env-gated).
// ============================================================================
// When media flips to Cloudflare R2 at deploy day (STORAGE_MODE=r2), legacy
// site-relative URLs still live in old chat messages, DB text columns and
// third-party links. With BOTH envs set, this layer answers every /uploads/*
// request with a permanent 308 to the R2 custom domain (R2_PUBLIC_BASE_URL —
// no trailing slash), preserving the full path + query.
//
// Dormancy contract (byte-identical to today when dormant):
//   • STORAGE_MODE unset or "local" → ZERO behavior change: requests pass
//     through and the static file handler serves public/uploads as before.
//   • STORAGE_MODE=r2 but R2_PUBLIC_BASE_URL unset/malformed → pass-through
//     (never redirect into an invalid target — the storage driver's own
//     boot-time fail-loud naming the missing envs remains the real guard).
//
// Env is read PER REQUEST (runtime, not build time) — same proven pattern as
// the G0.4 CORS layer below — so the deploy-day flip needs only an env change
// + process restart, NO rebuild.
//
// LAYERING NOTE: on cPanel/Passenger Apache serves files under public/ itself
// and those requests never reach Node — there, the .htaccess RedirectMatch
// line in docs/ops/webhost-deploy.md is the authoritative layer. This proxy
// layer covers every host where Node serves the files (next start / pm2 /
// the sandbox preview). Both layers are deliberately idempotent together.
// ============================================================================
var __TURBOPACK__imported__module__$5b$project$5d2f$node_modules$2f$next$2f$server$2e$js__$5b$middleware$5d$__$28$ecmascript$29$__ = __turbopack_context__.i("[project]/node_modules/next/server.js [middleware] (ecmascript)");
;
/** A valid redirect target: absolute http(s) URL, no trailing slash enforced
 *  by concatenation below (base + "/uploads/…"). Returns null when unusable
 *  — the caller then passes through instead of redirecting somewhere broken. */ function r2PublicBaseUrl() {
    const base = (process.env.R2_PUBLIC_BASE_URL ?? "").trim();
    if (!base) return null;
    if (!/^https?:\/\//i.test(base)) return null;
    try {
        new URL(base); // reject garbage that starts with http but isn't a URL
    } catch  {
        return null;
    }
    return base.endsWith("/") ? base.slice(0, -1) : base;
}
/** Permanent redirect for a legacy /uploads URL to the R2 custom domain.
 *  308 (permanent, method/body-preserving) so browsers + CDNs cache it. */ function uploadsRedirect(req) {
    const base = r2PublicBaseUrl();
    if (!base) return __TURBOPACK__imported__module__$5b$project$5d2f$node_modules$2f$next$2f$server$2e$js__$5b$middleware$5d$__$28$ecmascript$29$__["NextResponse"].next();
    const target = `${base}${req.nextUrl.pathname}${req.nextUrl.search}`;
    return __TURBOPACK__imported__module__$5b$project$5d2f$node_modules$2f$next$2f$server$2e$js__$5b$middleware$5d$__$28$ecmascript$29$__["NextResponse"].redirect(target, 308);
}
/** Routes that authenticate themselves WITHOUT cookies (HMAC signature over
 * the body, shared cron secret, single-use claim token, or system ticks with
 * their own throttle). The origin gate does not apply to them. */ const SELF_AUTHENTICATED_PREFIXES = [
    "/api/webhooks/payments/",
    "/api/webhooks/email/",
    "/api/shipping/webhook/",
    "/api/cron/",
    "/api/checkout/payments/",
    "/api/claim/bind",
    "/api/shipping/tick",
    "/api/orders/expiry/tick"
];
const SAFE_METHODS = new Set([
    "GET",
    "HEAD",
    "OPTIONS"
]);
// ------------------------------------------------------------------ G0.4 CORS
/** CORS_ALLOWED_ORIGINS (comma-separated, case-insensitive, bare origins).
 *  Empty when unset — the dormant default documented in the header comment. */ function allowedCorsOrigins() {
    const raw = process.env.CORS_ALLOWED_ORIGINS ?? "";
    const list = raw.split(",").map((s)=>s.trim().toLowerCase()).filter((s)=>s.length > 0);
    return new Set(list);
}
/** Exact-reflected CORS headers for an allowlisted origin. `preflight`
 *  additionally reflects the browser's requested method/headers (the
 *  standard pass-through answer — we only ever grant what the caller asked
 *  for, to a caller whose origin we explicitly trust). */ function corsHeadersFor(origin, preflight) {
    const h = {
        "Access-Control-Allow-Origin": origin,
        "Access-Control-Allow-Credentials": "true",
        Vary: "Origin"
    };
    if (preflight.requestMethod) {
        h["Access-Control-Allow-Methods"] = preflight.requestMethod;
    }
    if (preflight.requestHeaders) {
        h["Access-Control-Allow-Headers"] = preflight.requestHeaders;
    }
    if (preflight.requestMethod || preflight.requestHeaders) {
        h["Access-Control-Max-Age"] = "86400";
    }
    return h;
}
/** Attach CORS headers to a pass-through response (never throws — the CORS
 *  layer must not be able to break the gate). */ function withCors(res, origin) {
    if (!origin) return res;
    try {
        for (const [k, v] of Object.entries(corsHeadersFor(origin, {
            requestMethod: null,
            requestHeaders: null
        }))){
            res.headers.set(k, v);
        }
    } catch  {
    /* headers immutable in some runtimes — CORS omitted, gate unaffected */ }
    return res;
}
/** Header value that marks a request as made by THIS app's own JavaScript.
 * Every client fetch helper (lib/session-client.ts authHeaders/deviceHeaders)
 * attaches it to every request — including GETs (harmless) — so any mutation
 * made by the app itself carries it. Cross-site pages cannot forge it: custom
 * headers require a CORS preflight, and this app never grants CORS. */ const CLIENT_MARKER_HEADER = "x-sm-client";
const CLIENT_MARKER_VALUE = "web";
/** Fetch-Metadata values the browser computes for requests initiated from
 * the site being fetched (or with no initiating site at all). "none" covers
 * address-bar/extension-initiated requests; "cross-site" is the only value
 * that indicates a foreign page. */ const SAMESITE_FETCH_VALUES = new Set([
    "same-origin",
    "same-site",
    "none"
]);
/** Hostname of an Origin/URL value, lowercased, port-insensitive. */ function hostnameOf(value) {
    try {
        return new URL(value).hostname.toLowerCase();
    } catch  {
        return null;
    }
}
/** The host this request was addressed to: x-forwarded-host (first value,
 * gateway chains) wins, then the Host header. Lowercased hostname only. */ function requestHost(req) {
    const fwd = req.headers.get("x-forwarded-host");
    const raw = (fwd ? fwd.split(",")[0].trim() : null) ?? req.headers.get("host");
    if (!raw) return null;
    // strip port (v4/v6) — Origin comparison stays port-insensitive so the
    // gateway's public port vs the internal app port can never cause a
    // false rejection; a cross-site attacker differs at the hostname level.
    const hostPart = raw.startsWith("[") ? raw.slice(0, raw.indexOf("]") + 1) : raw.split(":")[0];
    return hostPart.toLowerCase();
}
function reject(status, code, message) {
    return __TURBOPACK__imported__module__$5b$project$5d2f$node_modules$2f$next$2f$server$2e$js__$5b$middleware$5d$__$28$ecmascript$29$__["NextResponse"].json({
        error: {
            code,
            message
        }
    }, {
        status
    });
}
function proxy(req) {
    const { pathname } = req.nextUrl;
    // G4: legacy media URL redirect — runs BEFORE anything else so it also
    // covers HEAD/OPTIONS. Only /uploads/* is matched (the config matcher adds
    // the path); /_next/static and all other public assets are untouched.
    if (pathname.startsWith("/uploads/")) {
        if ((process.env.STORAGE_MODE ?? "").trim().toLowerCase() === "r2") {
            return uploadsRedirect(req);
        }
        return __TURBOPACK__imported__module__$5b$project$5d2f$node_modules$2f$next$2f$server$2e$js__$5b$middleware$5d$__$28$ecmascript$29$__["NextResponse"].next(); // local mode: static file handler serves it
    }
    // Only the API surface is gated; page requests are GET-navigations.
    if (!pathname.startsWith("/api/")) return __TURBOPACK__imported__module__$5b$project$5d2f$node_modules$2f$next$2f$server$2e$js__$5b$middleware$5d$__$28$ecmascript$29$__["NextResponse"].next();
    // --- G0.4: CORS allowlist state (dormant when env unset — see header) ---
    const corsList = allowedCorsOrigins();
    const originHeader = req.headers.get("origin");
    const normalizedOrigin = originHeader?.trim().toLowerCase() ?? null;
    const originAllowed = corsList.size > 0 && normalizedOrigin != null && corsList.has(normalizedOrigin);
    // Preflight from an allowlisted origin: answer it HERE (route handlers do
    // not implement OPTIONS — passing through would 405 the preflight and
    // kill every cross-origin custom-header request before it starts).
    if (req.method === "OPTIONS" && originAllowed && normalizedOrigin) {
        const headers = corsHeadersFor(normalizedOrigin, {
            requestMethod: req.headers.get("access-control-request-method"),
            requestHeaders: req.headers.get("access-control-request-headers")
        });
        return new __TURBOPACK__imported__module__$5b$project$5d2f$node_modules$2f$next$2f$server$2e$js__$5b$middleware$5d$__$28$ecmascript$29$__["NextResponse"](null, {
            status: 204,
            headers
        });
    }
    if (SAFE_METHODS.has(req.method)) return withCors(__TURBOPACK__imported__module__$5b$project$5d2f$node_modules$2f$next$2f$server$2e$js__$5b$middleware$5d$__$28$ecmascript$29$__["NextResponse"].next(), originAllowed ? normalizedOrigin : null);
    // Self-authenticated routes (HMAC / shared secret / token / tick).
    const isExempt = SELF_AUTHENTICATED_PREFIXES.some((p)=>{
        const base = p.endsWith("/") ? p.slice(0, -1) : p;
        return pathname === base || pathname.startsWith(`${base}/`);
    });
    if (isExempt) {
        return withCors(__TURBOPACK__imported__module__$5b$project$5d2f$node_modules$2f$next$2f$server$2e$js__$5b$middleware$5d$__$28$ecmascript$29$__["NextResponse"].next(), originAllowed ? normalizedOrigin : null);
    }
    // (1) Bearer bridge — never an ambient-cookie forgery (custom header ⇒
    // preflight-gated cross-origin; no CORS is granted to other origins).
    const auth = req.headers.get("authorization");
    if (auth && auth.toLowerCase().startsWith("bearer ")) {
        return withCors(__TURBOPACK__imported__module__$5b$project$5d2f$node_modules$2f$next$2f$server$2e$js__$5b$middleware$5d$__$28$ecmascript$29$__["NextResponse"].next(), originAllowed ? normalizedOrigin : null);
    }
    // (2) App client marker — same preflight-gated trust class as the Bearer
    // bridge, but available PRE-AUTHENTICATION (login / register / landing
    // beacons). Fixes preview-panel logins even inside sandboxed iframes where
    // the origin is opaque and Fetch Metadata would read "cross-site".
    const marker = req.headers.get(CLIENT_MARKER_HEADER);
    if (marker && marker.trim().toLowerCase() === CLIENT_MARKER_VALUE) {
        return withCors(__TURBOPACK__imported__module__$5b$project$5d2f$node_modules$2f$next$2f$server$2e$js__$5b$middleware$5d$__$28$ecmascript$29$__["NextResponse"].next(), originAllowed ? normalizedOrigin : null);
    }
    // (2.5) G0.4 — explicitly allowlisted origin (split-tier web / Capacitor
    // shell). The allowlist IS the operator's statement that this origin is our
    // own frontend; its requests carry no ambient trust beyond that statement —
    // session auth applies downstream exactly as for same-origin callers.
    if (originAllowed) {
        return withCors(__TURBOPACK__imported__module__$5b$project$5d2f$node_modules$2f$next$2f$server$2e$js__$5b$middleware$5d$__$28$ecmascript$29$__["NextResponse"].next(), normalizedOrigin);
    }
    // (3) Fetch Metadata — the browser's own site classification of this
    // request, computed against the URL it fetches (our real public origin).
    // Proxy chains may rewrite Host, but they cannot rewrite what the browser
    // asserted about the initiator, so this is the authoritative signal.
    const fetchSite = req.headers.get("sec-fetch-site");
    if (fetchSite) {
        const site = fetchSite.trim().toLowerCase();
        if (SAMESITE_FETCH_VALUES.has(site)) return __TURBOPACK__imported__module__$5b$project$5d2f$node_modules$2f$next$2f$server$2e$js__$5b$middleware$5d$__$28$ecmascript$29$__["NextResponse"].next();
        if (site === "cross-site") {
            return reject(403, "CSRF_REJECTED", "Cross-site request detected — the API only accepts same-origin mutations.");
        }
    // Unknown value → fall through to the Origin evidence below.
    }
    // (4) Origin evidence (browsers send Origin on every non-GET).
    const origin = req.headers.get("origin");
    if (origin) {
        if (origin.toLowerCase() === "null") {
            return reject(403, "CSRF_REJECTED", "Request origin is opaque (null) — cross-site form submissions are not accepted on authenticated endpoints.");
        }
        const originHost = hostnameOf(origin);
        const ownHost = requestHost(req);
        if (!originHost || !ownHost || originHost !== ownHost) {
            return reject(403, "CSRF_REJECTED", "Cross-site request detected — the API only accepts same-origin mutations.");
        }
        return __TURBOPACK__imported__module__$5b$project$5d2f$node_modules$2f$next$2f$server$2e$js__$5b$middleware$5d$__$28$ecmascript$29$__["NextResponse"].next();
    }
    // (5) Content-type gate: bodies must be JSON. The ONE sanctioned multipart
    // endpoint is /api/admin/campaign-media (work order 14 banner uploads) —
    // it is unreachable through this gate for cookie-only flows by design: the
    // app's own upload helper always carries the Bearer bridge / client marker
    // (steps 1-2), while a cross-site HTML form post (the classic CSRF vector
    // for file uploads) is 415'd right here before it can touch the route. The
    // route itself then re-checks RBAC (campaigns.manage) + magic bytes.
    const hasBody = (req.headers.get("content-length") ?? "") !== "0" && (Boolean(req.headers.get("content-length")) || Boolean(req.headers.get("transfer-encoding")));
    const contentType = req.headers.get("content-type");
    if (hasBody && contentType && !/^application\/json\b/i.test(contentType.trim())) {
        return reject(415, "UNSUPPORTED_MEDIA_TYPE", "This API accepts JSON bodies only (cross-site form posts are not valid requests).");
    }
    // (6) No Origin and no Sec-Fetch-Site → non-browser client (scripts, PSP
    // deliveries, monitoring). It carries no ambient cookie authority that a
    // forged page could leverage; route guards still apply.
    return __TURBOPACK__imported__module__$5b$project$5d2f$node_modules$2f$next$2f$server$2e$js__$5b$middleware$5d$__$28$ecmascript$29$__["NextResponse"].next();
}
const config = {
    // /uploads/:path* covers the bare /uploads too (path* = zero or more).
    matcher: [
        "/api/:path*",
        "/uploads/:path*"
    ]
};
}),
];

//# sourceMappingURL=%5Broot-of-the-server%5D__1y9og-kb2wvna._.js.map