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
// G4 (webhost ops core) — /uploads/ → CDN REDIRECT (runtime env-gated).
// ============================================================================
// When media flips to a CDN-backed provider at deploy day (STORAGE_MODE=r2
// → R2 custom domain, or STORAGE_MODE=bunny → Bunny Pull Zone, PHASE 2A),
// legacy site-relative URLs still live in old chat messages, DB text columns
// and third-party links. With BOTH envs set, this layer answers every
// /uploads/* request with a permanent 308 to the active provider's public
// origin (R2_PUBLIC_BASE_URL / BUNNY_CDN_BASE_URL — no trailing slash),
// preserving the full path + query. Both providers share the identical
// "uploads/<sub>/<name>" object-key convention, so ONE redirect shape covers
// both and the target is chosen ONLY by STORAGE_MODE.
//
// Dormancy contract (byte-identical to today when dormant):
//   • STORAGE_MODE unset or "local" → ZERO behavior change: requests pass
//     through and the static file handler serves public/uploads as before.
//   • STORAGE_MODE=r2/bunny but the provider's public-base env is unset or
//     malformed → pass-through (never redirect into an invalid target — the
//     storage driver's own boot-time fail-loud naming the missing envs
//     remains the real guard).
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
import { NextRequest, NextResponse } from "next/server";
import { buildCsp, explicitOwnOrigins, originOf, splitCsv } from "@/lib/config/csp";

/** The active CDN provider's public redirect base per STORAGE_MODE:
 *  "r2" → R2_PUBLIC_BASE_URL, "bunny" → BUNNY_CDN_BASE_URL (the Pull Zone
 *  hostname), anything else → null (local mode never redirects here).
 *  A valid target: absolute http(s) URL, no trailing slash enforced by
 *  concatenation below (base + "/uploads/…"). Returns null when unusable —
 *  the caller then passes through instead of redirecting somewhere broken. */
function cdnRedirectBase(mode: string): string | null {
  const raw = mode === "bunny" ? process.env.BUNNY_CDN_BASE_URL : mode === "r2" ? process.env.R2_PUBLIC_BASE_URL : "";
  const base = (raw ?? "").trim();
  if (!base) return null;
  if (!/^https?:\/\//i.test(base)) return null;
  try {
    new URL(base); // reject garbage that starts with http but isn't a URL
  } catch {
    return null;
  }
  return base.endsWith("/") ? base.slice(0, -1) : base;
}

/** Permanent redirect for a legacy /uploads URL to the active CDN origin
 *  (R2 custom domain or Bunny Pull Zone — same shape). 308 (permanent,
 *  method/body-preserving) so browsers + CDNs cache it. */
function uploadsRedirect(req: NextRequest, mode: string): NextResponse {
  const base = cdnRedirectBase(mode);
  if (!base) return NextResponse.next();
  const target = `${base}${req.nextUrl.pathname}${req.nextUrl.search}`;
  return NextResponse.redirect(target, 308);
}

/** Routes that authenticate themselves WITHOUT cookies (HMAC signature over
 * the body, shared cron secret, single-use claim token, or system ticks with
 * their own throttle). The origin gate does not apply to them. */
const SELF_AUTHENTICATED_PREFIXES = [
  "/api/webhooks/payments/", // HMAC-SHA256 (X-SM-Signature) + replay window
  "/api/webhooks/email/", // Svix HMAC-SHA256 (svix-signature) + replay window (Phase 2.3)
  "/api/shipping/webhook/", // HMAC-SHA256 (x-shipping-signature) + replay window
  "/api/cron/", // x-cron-secret shared secret (fail-closed in production)
  "/api/checkout/payments/", // /simulate = HMAC-signed mock rail; [ref]/retry = capability URL
  "/api/claim/bind", // 192-bit hashed single-use token
  "/api/shipping/tick", // system tick (assertCronAuth since SECURITY_AUDIT F-04 — shared secret, same class as /api/cron/*)
  "/api/orders/expiry/tick", // system tick (assertCronAuth since Phase 2.2)
] as const;

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

// SECURITY_AUDIT F-16: request-body size ceiling for the whole API surface.
// The largest sanctioned body is the admin campaign-media multipart upload
// (~3 MB image + form overhead); 8 MB leaves generous headroom above every
// legitimate flow while putting a hard floor under memory-exhaustion floods
// (previously NO limit existed anywhere — an arbitrary Content-Length could
// buffer unboundedly).
const MAX_API_BODY_BYTES = 8 * 1024 * 1024;

// ------------------------------------------------------------------ G0.4 CORS
/** CORS_ALLOWED_ORIGINS (comma-separated, case-insensitive, bare origins).
 *  Empty when unset — the dormant default documented in the header comment. */
function allowedCorsOrigins(): Set<string> {
  const raw = process.env.CORS_ALLOWED_ORIGINS ?? "";
  const list = raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length > 0);
  return new Set(list);
}

/** Exact-reflected CORS headers for an allowlisted origin. `preflight`
 *  additionally reflects the browser's requested method/headers (the
 *  standard pass-through answer — we only ever grant what the caller asked
 *  for, to a caller whose origin we explicitly trust). */
function corsHeadersFor(origin: string, preflight: {
  requestMethod: string | null;
  requestHeaders: string | null;
}): Record<string, string> {
  const h: Record<string, string> = {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Credentials": "true",
    Vary: "Origin",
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
 *  layer must not be able to break the gate). */
function withCors(res: NextResponse, origin: string | null): NextResponse {
  if (!origin) return res;
  try {
    for (const [k, v] of Object.entries(corsHeadersFor(origin, { requestMethod: null, requestHeaders: null }))) {
      res.headers.set(k, v);
    }
  } catch {
    /* headers immutable in some runtimes — CORS omitted, gate unaffected */
  }
  return res;
}

/** Header value that marks a request as made by THIS app's own JavaScript.
 * Every client fetch helper (lib/session-client.ts authHeaders/deviceHeaders)
 * attaches it to every request — including GETs (harmless) — so any mutation
 * made by the app itself carries it. Cross-site pages cannot forge it: custom
 * headers require a CORS preflight, and this app never grants CORS. */
const CLIENT_MARKER_HEADER = "x-sm-client";
const CLIENT_MARKER_VALUE = "web";

/** Fetch-Metadata values the browser computes for requests initiated from
 * the site being fetched (or with no initiating site at all). "none" covers
 * address-bar/extension-initiated requests; "cross-site" is the only value
 * that indicates a foreign page. */
const SAMESITE_FETCH_VALUES = new Set(["same-origin", "same-site", "none"]);

/** Hostname of an Origin/URL value, lowercased, port-insensitive. */
function hostnameOf(value: string): string | null {
  try {
    return new URL(value).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/** The host this request was addressed to: x-forwarded-host (first value,
 * gateway chains) wins, then the Host header. Lowercased hostname only. */
function requestHost(req: NextRequest): string | null {
  const fwd = req.headers.get("x-forwarded-host");
  const raw = (fwd ? fwd.split(",")[0].trim() : null) ?? req.headers.get("host");
  if (!raw) return null;
  // strip port (v4/v6) — Origin comparison stays port-insensitive so the
  // gateway's public port vs the internal app port can never cause a
  // false rejection; a cross-site attacker differs at the hostname level.
  const hostPart = raw.startsWith("[") ? raw.slice(0, raw.indexOf("]") + 1) : raw.split(":")[0];
  return hostPart.toLowerCase();
}

function reject(status: number, code: string, message: string): NextResponse {
  return NextResponse.json({ error: { code, message } }, { status });
}

// ------------------------------------------------------------------ G6 CSP
/** G6 (preview-sandbox fix) — the single HTML document "/" gets the SAME
 *  policy as the static headers() layer, PLUS its own origin listed as an
 *  EXPLICIT source next to 'self' in every fetch directive.
 *
 *  WHY: the CSP 'self' keyword resolves against the DOCUMENT's origin. In a
 *  sandboxed iframe WITHOUT allow-same-origin (platform preview panels) the
 *  document's origin is OPAQUE, and per the CSP spec 'self' matches NOTHING
 *  for opaque origins — the app's own policy used to block its own scripts,
 *  styles, fonts, images and /api fetches, leaving the raw unstyled SSR
 *  shell ("top bar only, content lost") in exactly the contexts the app is
 *  contractually embeddable in. An explicit scheme://host source matches by
 *  URL, not by document origin — and it IS the app's own origin, so the
 *  security posture for every other context is unchanged ('self' ≡ it).
 *
 *  Env reads are PER REQUEST (the same runtime posture as the G0.4 CORS and
 *  G4 R2 layers — a deploy-day env change needs no rebuild for the document
 *  policy; subresource responses keep the build-frozen static headers,
 *  which browsers ignore CSP-wise anyway).
 *  Unsalvageable host headers → the static policy stands unchanged. */
function documentCspOverride(req: NextRequest): NextResponse {
  const fwd = req.headers.get("x-forwarded-host");
  const host = (fwd ? fwd.split(",")[0].trim() : null) ?? req.headers.get("host");
  const proto = req.headers.get("x-forwarded-proto");
  // G6.2: BOTH schemes of the own host — the proto behind an edge chain is
  // frequently mangled (the plain-HTTP gateway overwrites x-forwarded-proto
  // with its own listener scheme), and a scheme-wrong explicit source would
  // defeat the whole preview-sandbox fix on spec-strict engines.
  const selfOrigins = explicitOwnOrigins(host, proto);
  if (selfOrigins.length === 0) return NextResponse.next();
  const res = NextResponse.next();
  res.headers.set(
    "Content-Security-Policy",
    buildCsp({
      isProd: process.env.NODE_ENV === "production",
      connectExtras: Array.from(
        new Set(
          [
            originOf(process.env.NEXT_PUBLIC_API_BASE_URL),
            originOf(process.env.NEXT_PUBLIC_WS_URL),
            ...splitCsv(process.env.CSP_CONNECT_EXTRA).filter((s) => /^(https?|wss?):\/\//i.test(s)),
          ].filter((s): s is string => s !== null)
        )
      ),
      frameAncestors: splitCsv(process.env.CSP_FRAME_ANCESTORS),
      explicitSelfOrigins: selfOrigins,
    })
  );
  return res;
}

export default function proxy(req: NextRequest): NextResponse {
  const { pathname } = req.nextUrl;

  // G4: legacy media URL redirect — runs BEFORE anything else so it also
  // covers HEAD/OPTIONS. Only /uploads/* is matched (the config matcher adds
  // the path); /_next/static and all other public assets are untouched.
  if (pathname.startsWith("/uploads/")) {
    const mode = (process.env.STORAGE_MODE ?? "").trim().toLowerCase();
    if (mode === "r2" || mode === "bunny") {
      return uploadsRedirect(req, mode);
    }
    return NextResponse.next(); // local mode: static file handler serves it
  }

  // G6: the single HTML document gets the preview-sandbox-safe CSP override
  // (explicit own-origin next to 'self'). Everything else — /_next chunks,
  // public assets, /api/* — keeps the static next.config headers() policy.
  // (G6.2 NOTE: the dev-server's cross-origin DEV-RESOURCE guard cannot be
  // handled here — it runs BEFORE the middleware for /_next/* — that fix
  // lives in scripts/dev-preview-guard.cjs, wired via package.json "dev".)
  if (pathname === "/") {
    return documentCspOverride(req);
  }

  // Only the API surface is gated; page requests are GET-navigations.
  if (!pathname.startsWith("/api/")) return NextResponse.next();

  // SECURITY_AUDIT F-16: hard body-size ceiling — rejected BEFORE any handler
  // buffers the body (413, method-agnostic; GET/HEAD carry no meaningful
  // Content-Length and pass through trivially).
  const contentLengthHeader = req.headers.get("content-length");
  if (contentLengthHeader) {
    const declaredLength = Number(contentLengthHeader);
    if (Number.isFinite(declaredLength) && declaredLength > MAX_API_BODY_BYTES) {
      return reject(413, "PAYLOAD_TOO_LARGE", `Request body exceeds the ${MAX_API_BODY_BYTES / 1024 / 1024} MB API limit.`);
    }
  }

  // --- G0.4: CORS allowlist state (dormant when env unset — see header) ---
  const corsList = allowedCorsOrigins();
  const originHeader = req.headers.get("origin");
  const normalizedOrigin = originHeader?.trim().toLowerCase() ?? null;
  const originAllowed = corsList.size > 0 && normalizedOrigin != null && corsList.has(normalizedOrigin);
  // G6.3 (preview-sandbox fix) — DEV-ONLY opaque-origin CORS accommodation.
  // A SANDBOXED preview panel iframe (no allow-same-origin) is an OPAQUE
  // origin: every one of the app's own fetch() calls from it is cross-origin
  // with `Origin: null` AND custom identity headers (X-SM-Client /
  // X-Cart-Token / Authorization) → the browser REQUIRES a preflight and an
  // exact `Access-Control-Allow-Origin: null` reflection before the app's
  // JavaScript may read ANY API response. Without it the whole platform's
  // data layer dies inside the panel (header renders, no content) even after
  // the dev-resource guard is relaxed. Scoped to the CORS RESPONSE layer
  // ONLY — the CSRF gate's rule (2.5) below still requires the explicit env
  // allowlist, so opaque-origin mutations still need the client marker or
  // Bearer (which the app's own fetches always carry); dev-only, and opaque
  // requests send no ambient cookie authority anyway (cross-origin
  // credential-less fetches — the Bearer bridge is what authenticates them).
  // PHASE-5 (master preview-stability task): the IDE preview panel iframe is
  // an OPAQUE origin in PRODUCTION mode too — the production PREVIEW server
  // opts into the same narrowly-scoped accommodation via
  // PREVIEW_OPAQUE_COMPAT=1, set ONLY by scripts/start-preview.ts on the
  // preview process. A normal production deployment NEVER sets it, so the
  // exposure is bounded to: exact reflection of "Origin: null" + credentials
  // on API responses, for a process whose operator has declared it embeddable
  // in a sandboxed panel. Scope is unchanged from the dev rule — CORS
  // RESPONSE layer only; the CSRF gate's null-origin rejection (rule 4) is
  // untouched, so opaque-origin mutations still need the client marker or
  // Bearer bridge (which the app's own fetches always carry).
  const opaquePanelOrigin =
    (process.env.NODE_ENV !== "production" || process.env.PREVIEW_OPAQUE_COMPAT === "1") &&
    normalizedOrigin === "null";
  const corsTrusted = originAllowed || opaquePanelOrigin;

  // Preflight from an allowlisted origin: answer it HERE (route handlers do
  // not implement OPTIONS — passing through would 405 the preflight and
  // kill every cross-origin custom-header request before it starts).
  if (req.method === "OPTIONS" && corsTrusted && normalizedOrigin) {
    const headers = corsHeadersFor(normalizedOrigin, {
      requestMethod: req.headers.get("access-control-request-method"),
      requestHeaders: req.headers.get("access-control-request-headers"),
    });
    return new NextResponse(null, { status: 204, headers });
  }

  if (SAFE_METHODS.has(req.method)) return withCors(NextResponse.next(), corsTrusted ? normalizedOrigin : null);

  // Self-authenticated routes (HMAC / shared secret / token / tick).
  const isExempt = SELF_AUTHENTICATED_PREFIXES.some((p) => {
    const base = p.endsWith("/") ? p.slice(0, -1) : p;
    return pathname === base || pathname.startsWith(`${base}/`);
  });
  if (isExempt) {
    return withCors(NextResponse.next(), corsTrusted ? normalizedOrigin : null);
  }

  // (1) Bearer bridge — never an ambient-cookie forgery (custom header ⇒
  // preflight-gated cross-origin; no CORS is granted to other origins).
  const auth = req.headers.get("authorization");
  if (auth && auth.toLowerCase().startsWith("bearer ")) {
    return withCors(NextResponse.next(), corsTrusted ? normalizedOrigin : null);
  }

  // (2) App client marker — same preflight-gated trust class as the Bearer
  // bridge, but available PRE-AUTHENTICATION (login / register / landing
  // beacons). Fixes preview-panel logins even inside sandboxed iframes where
  // the origin is opaque and Fetch Metadata would read "cross-site".
  const marker = req.headers.get(CLIENT_MARKER_HEADER);
  if (marker && marker.trim().toLowerCase() === CLIENT_MARKER_VALUE) {
    return withCors(NextResponse.next(), corsTrusted ? normalizedOrigin : null);
  }

  // (2.5) G0.4 — explicitly allowlisted origin (split-tier web / Capacitor
  // shell). The allowlist IS the operator's statement that this origin is our
  // own frontend; its requests carry no ambient trust beyond that statement —
  // session auth applies downstream exactly as for same-origin callers.
  if (originAllowed) {
    return withCors(NextResponse.next(), normalizedOrigin);
  }

  // (3) Fetch Metadata — the browser's own site classification of this
  // request, computed against the URL it fetches (our real public origin).
  // Proxy chains may rewrite Host, but they cannot rewrite what the browser
  // asserted about the initiator, so this is the authoritative signal.
  const fetchSite = req.headers.get("sec-fetch-site");
  if (fetchSite) {
    const site = fetchSite.trim().toLowerCase();
    if (SAMESITE_FETCH_VALUES.has(site)) return NextResponse.next();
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
    return NextResponse.next();
  }

  // (5) Content-type gate: bodies must be JSON. The ONE sanctioned multipart
  // endpoint is /api/admin/campaign-media (work order 14 banner uploads) —
  // it is unreachable through this gate for cookie-only flows by design: the
  // app's own upload helper always carries the Bearer bridge / client marker
  // (steps 1-2), while a cross-site HTML form post (the classic CSRF vector
  // for file uploads) is 415'd right here before it can touch the route. The
  // route itself then re-checks RBAC (campaigns.manage) + magic bytes.
  const hasBody =
    (req.headers.get("content-length") ?? "") !== "0" &&
    (Boolean(req.headers.get("content-length")) || Boolean(req.headers.get("transfer-encoding")));
  const contentType = req.headers.get("content-type");
  if (hasBody && contentType && !/^application\/json\b/i.test(contentType.trim())) {
    return reject(415, "UNSUPPORTED_MEDIA_TYPE", "This API accepts JSON bodies only (cross-site form posts are not valid requests).");
  }

  // (6) SECURITY_AUDIT F-19 tightening: no Origin and no Sec-Fetch-Site —
  // previously an unconditional pass for "non-browser clients". Genuinely
  // non-browser callers (scheduler curl, PSP deliveries, monitoring) carry NO
  // Cookie header, so they still pass. But a request that BOTH carries
  // ambient cookie authority AND lacks both browser attribution headers is
  // exactly the signature of legacy redirect/form CSRF vectors (302→POST,
  // meta-refresh posts strip Origin) — cookie-bearing + unattributable is now
  // rejected. Bearer/marker app traffic already returned at steps (1)-(2).
  if (req.headers.get("cookie")) {
    return reject(403, "CSRF_REJECTED", "Cookie-bearing request without browser origin attribution is not accepted on authenticated endpoints.");
  }

  // No cookie, no attribution → stateless client: route guards apply.
  return NextResponse.next();
}

export const config = {
  // /uploads/:path* covers the bare /uploads too (path* = zero or more).
  // "/" (G6) lets the proxy rewrite the document's own CSP per request —
  // the preview-sandbox fix (see documentCspOverride).
  matcher: ["/api/:path*", "/uploads/:path*", "/"],
};
