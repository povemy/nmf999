// ============================================================================
// csp.ts — the SINGLE authority for the app's Content-Security-Policy string.
// ----------------------------------------------------------------------------
// Consumed by BOTH emission layers (they must never drift apart):
//   • next.config.ts headers() — static per-build policy for every response
//     (pages, /_next/static assets, /api/* JSON — identical reach to today).
//   • src/proxy.ts — PER-REQUEST override for the single HTML document ("/")
//     that rewrites the SAME policy with an explicit own-origin source (see
//     explicitSelfOrigin below). The document is the only response whose CSP
//     a browser actually enforces (CSP headers on subresources are ignored),
//     so the proxy layer is precisely scoped to it.
//
// POLICY (unchanged from the P2.3-6 design — every directive documented there):
//   • script-src 'unsafe-inline' — Next.js App Router streams its bootstrap
//     payload as INLINE <script> chunks on every page; without 'unsafe-inline'
//     the app renders blank. Dev adds 'unsafe-eval' (React Refresh / HMR).
//   • style-src 'unsafe-inline' — Radix/shadcn position popovers/dialogs via
//     inline style="" attributes; storefront/builder render computed inline
//     heights/radii.
//   • img-src https: — marketplace imagery may live on arbitrary external
//     https hosts; data: covers inline SVG placeholders, blob: covers local
//     File/preview objects.
//   • connect-src ws:/wss: — same-origin gateway websocket forms.
//   • NO frame-ancestors / X-Frame-Options unless CSP_FRAME_ANCESTORS is set:
//     the platform's cross-site preview panel embeds this app by design.
//
// PREVIEW-SANDBOX FIX (the "content lost, only the top bar" bug):
//   The 'self' keyword resolves against the DOCUMENT's origin. Inside a
//   sandboxed iframe WITHOUT allow-same-origin the document origin is OPAQUE
//   — and per the CSP spec 'self' matches NOTHING for opaque origins. The
//   app's own CSP then blocked its own subresources: every /_next chunk,
//   stylesheet, font, image AND /api fetch — leaving the raw unstyled SSR
//   shell (header visible, no content, zero interactivity) in exactly the
//   platform preview contexts the app is contractually embeddable in.
//   Fix: an EXPLICIT scheme://host[:port] source (the request's own origin,
//   computed per request in proxy.ts) is listed next to 'self' in every fetch
//   directive. Explicit URL sources match by URL, NOT by document origin, so
//   opaque-origin documents load their own subresources again. The origin
//   added is the app's own — the security posture is unchanged for every
//   other context ('self' ≡ that same origin).
// ============================================================================

export interface CspOptions {
  /** Production build (no 'unsafe-eval'; mirrors NODE_ENV at emit time). */
  isProd: boolean;
  /**
   * Extra absolute connect-src origins (G0.5: NEXT_PUBLIC_API_BASE_URL /
   * NEXT_PUBLIC_WS_URL origins + CSP_CONNECT_EXTRA). Validated before they
   * get here — this module trusts the caller's list.
   */
  connectExtras: string[];
  /**
   * frame-ancestors sources (G0.5, CSP_FRAME_ANCESTORS). Empty = the
   * directive is omitted — the app stays embeddable by the preview panel.
   */
  frameAncestors: string[];
  /**
   * The request's own origin(s) as explicit CSP sources (preview-sandbox fix —
   * see the module docblock). G6.2: BOTH schemes of the own host are listed
   * (see explicitOwnOrigins). Null/undefined/empty = omit (policy
   * byte-identical to the pre-fix static form).
   */
  explicitSelfOrigins?: string[] | null;
}

/** `'self'` — with the explicit own-origins appended when provided. */
function selfSrc(o: CspOptions): string {
  return o.explicitSelfOrigins && o.explicitSelfOrigins.length > 0
    ? `'self' ${o.explicitSelfOrigins.join(" ")}`
    : "'self'";
}

/** Build the full CSP directive string. */
export function buildCsp(o: CspOptions): string {
  const self = selfSrc(o);
  return [
    `default-src ${self}`,
    `script-src ${self} 'unsafe-inline'${o.isProd ? "" : " 'unsafe-eval'"}`,
    `style-src ${self} 'unsafe-inline'`,
    `img-src ${self} data: blob: https:`,
    // G0.5: 'self' + ws/wss keep covering the same-origin gateway forms; the
    // env-derived origins (API base / WS URL / CSP_CONNECT_EXTRA) extend the
    // policy ONLY when a split/native deployment sets them.
    `connect-src ${self} ws: wss:${o.connectExtras.length > 0 ? ` ${o.connectExtras.join(" ")}` : ""}`,
    `font-src ${self} data:`,
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    `frame-src ${self} blob:`,
    ...(o.frameAncestors.length > 0 ? [`frame-ancestors ${o.frameAncestors.join(" ")}`] : []),
  ].join("; ");
}

// ---------------------------------------------------------------------------
// Env helpers shared by both emission layers (single implementations).
// ---------------------------------------------------------------------------

/** Origin ("scheme://host[:port]") of an absolute http(s)/ws(s) URL, or null. */
export function originOf(raw: string | undefined): string | null {
  const v = (raw ?? "").trim();
  if (!/^(https?|wss?):\/\//i.test(v)) return null;
  try {
    return new URL(v).origin;
  } catch {
    return null;
  }
}

/** Comma-separated list → trimmed non-empty entries. */
export function splitCsv(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/**
 * The app's OWN origin for a request, as an explicit CSP source — used by
 * proxy.ts as `explicitSelfOrigins` (preview-sandbox fix). Host comes from
 * x-forwarded-host (gateway chains keep the browser-facing host there), then
 * the Host header; scheme from x-forwarded-proto (the TLS-terminating edge),
 * defaulting to http. The port is KEPT when present (e.g. http://localhost:81
 * — CSP sources without a port only match default ports). Returns null when
 * the headers are missing/unsalvageable — the caller then leaves the static
 * policy alone rather than inventing an origin.
 */
export function explicitOwnOrigin(host: string | null, proto: string | null): string | null {
  if (!host) return null;
  const scheme = (proto ?? "").split(",")[0].trim().toLowerCase();
  const protoOk = scheme === "https" || scheme === "http" ? scheme : "http";
  const candidate = `${protoOk}://${host.trim()}`;
  try {
    const u = new URL(candidate);
    // Only bare origins — reject anything that smuggled a path/credentials in.
    if (u.pathname !== "/" || u.search || u.hash || u.username || u.password) return null;
    return u.origin;
  } catch {
    return null;
  }
}

/**
 * G6.2 (scheme-mismatch hardening): BOTH http:// and https:// forms of the
 * request's OWN host, as explicit CSP sources.
 *
 * WHY: the proto this app sees is frequently WRONG behind real preview
 * chains — verified live: the sandbox gateway (Caddy, plain-HTTP :81) sets
 * `header_up X-Forwarded-Proto {scheme}`, which OVERWRITES the https the
 * TLS-terminating platform edge originally sent, so the app computes an
 * `http://host` explicit self-origin for an `https://host` document. In
 * Chromium that mismatch is masked ('self' is URL-computed for opaque-origin
 * documents, so subresources still match), but per the CSP spec 'self'
 * matches NOTHING for opaque origins — on engines that follow the spec
 * strictly (WebKit), a scheme-wrong explicit source means the app's own
 * policy blocks EVERY script/style/font/fetch → the raw SSR shell
 * ("top bar only, content lost") exactly in the preview panels this app is
 * contractually embeddable in.
 *
 * Listing BOTH schemes closes the hole for every edge/proxy shape without
 * inventing origins: both are the app's own host (the scheme is the only
 * difference), so the posture stays equivalent to 'self' in every
 * non-opaque context, and identical-host scheme-twinning cannot widen the
 * attack surface (an attacker controlling the other scheme of the SAME host
 * is already a same-host compromise).
 */
export function explicitOwnOrigins(host: string | null, proto: string | null): string[] {
  const primary = explicitOwnOrigin(host, proto);
  if (!primary) return [];
  const mirror = primary.startsWith("https://")
    ? `http://${primary.slice("https://".length)}`
    : `https://${primary.slice("http://".length)}`;
  return Array.from(new Set([primary, mirror]));
}
