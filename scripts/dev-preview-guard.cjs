// ============================================================================
// dev-preview-guard.cjs — DEV-SANDBOX ONLY (never loaded in production builds).
// ----------------------------------------------------------------------------
// NODE_OPTIONS preload (wired in package.json "dev") that relaxes Next.js's
// cross-origin DEV-RESOURCE guard (next/dist/server/lib/router-utils/
// block-cross-site-dev.js) for the platform's SANDBOXED PREVIEW PANEL.
//
// THE BUG IT FIXES ("content lost, only the top bar/header"):
//   Next 16's dev server 403-blocks every /_next/* chunk/style/HMR request
//   whose source host cannot be validated. A preview panel iframe sandboxed
//   WITHOUT allow-same-origin is an OPAQUE origin: its script/style loads send
//   NO Referer (and CORS-mode loads send `Origin: null`), so the guard reads
//   "unknown source"/"opaque origin" and denies the ENTIRE dev bundle. The app
//   then degrades to its raw unstyled SSR shell — header visible, no styles,
//   no interactivity, no data. (Reproduced deterministically: an iframe with
//   sandbox="allow-scripts" renders the broken shell; adding
//   allow-same-origin renders the full app; the dev log shows the 403 block
//   warnings in exactly the broken case.)
//
// WHY A PRELOAD PATCH (and not config/middleware):
//   • allowedDevOrigins cannot express "allow the opaque case": the guard's
//     no-cors branch REQUIRES an allowlisted Referer — opaque documents send
//     none — and the matcher rejects bare "*" patterns by design. The platform
//     preview's host is also dynamic/unknowable at config time.
//   • The middleware (src/proxy.ts) runs AFTER the guard — the dev-server
//     pipeline serves /_next/* from the hot reloader BEFORE routes resolve,
//     so no app-level layer can intercept these requests first.
//   • The module hook is durable across `bun install` runs (no vendored-file
//     edits) and scoped to the dev command only.
//
// THE RELAXATION (dev bundle only — /api/ is untouched by that guard):
//   • Source host allowlisted (or absent in the non-cross-site case) → the
//     ORIGINAL guard decides (unchanged behavior).
//   • Source host KNOWN and foreign (a real cross-site page) → the ORIGINAL
//     guard still blocks it (unchanged behavior — the anti-DNS-rebinding
//     posture is preserved for every identifiable foreign host).
//   • Source host UNVALIDATABLE (no Origin, no Referer, or `Origin: null`) →
//     ALLOWED. Only opaque/sandboxed documents and non-browser clients
//     produce this signature in practice, and the platform preview panel is
//     a contractual embed context for this app. The dev bundle carries no
//     session authority (auth is /api/* + cookies/Bearer, unaffected).
// ============================================================================
"use strict";

/* eslint-disable @typescript-eslint/no-require-imports -- a Node CJS preload:
   require() is the ONLY module system available at --require time. */

const Module = require("module");
const path = require("path");

const TARGET_FILE = path.join("next", "dist", "server", "lib", "router-utils", "block-cross-site-dev.js");
const PATCH_FLAG = "__nomofeePreviewGuardPatched";

/** First value of a possibly-array header. */
function firstHeader(headers, name) {
  const v = headers && headers[name];
  return Array.isArray(v) ? v[0] : v;
}

/** Hostname of an Origin/Referer URL value; null for unusable values. */
function hostOf(value) {
  if (!value || value === "null") return null;
  const m = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]+)/i.exec(value);
  if (!m) return null;
  let host = m[1].toLowerCase();
  if (host.includes("@")) host = host.split("@").pop();
  host = host.replace(/:\d+$/, "");
  return host || null;
}

/** Approximation of the guard's allowlist matching (exact + '**.' suffix). */
function hostAllowed(host, allowedList) {
  if (!host) return false;
  for (const entry of allowedList) {
    if (!entry) continue;
    if (entry === host) return true;
    if (entry.startsWith("**.")) {
      const suffix = entry.slice(3);
      if (host === suffix || host.endsWith("." + suffix)) return true;
    }
  }
  return false;
}

/** The relaxed guard — see the module docblock for the case analysis. */
function makeRelaxedGuard(originalGuard) {
  return function relaxedGuard(req, res, allowedDevOrigins, hostname) {
    try {
      const allowedList = ["**.localhost", "localhost", ...(allowedDevOrigins ?? [])];
      if (hostname) allowedList.push(hostname);

      const origin = firstHeader(req && req.headers, "origin");
      const referer = firstHeader(req && req.headers, "referer");
      const originHost = hostOf(origin);
      const refererHost = hostOf(referer);

      // A KNOWN foreign source keeps the original (blocking) behavior — the
      // anti-DNS-rebinding posture is preserved for identifiable hosts.
      if ((originHost && !hostAllowed(originHost, allowedList)) || (refererHost && !hostAllowed(refererHost, allowedList))) {
        return originalGuard.call(this, req, res, allowedDevOrigins, hostname);
      }
      // OPAQUE-origin signal: `Origin: null` (or unparseable) with no
      // allowlisted Referer — the sandboxed preview panel signature on
      // CORS-mode loads and the HMR websocket upgrade. ALLOW.
      if (origin != null && !originHost && !(refererHost && hostAllowed(refererHost, allowedList))) {
        return false;
      }
      // Allowlisted source present, or a no-origin non-cross-site load: the
      // original guard already allows these — delegate for exact semantics.
      const noCorsCrossSite =
        req && req.headers && req.headers["sec-fetch-mode"] === "no-cors" && req.headers["sec-fetch-site"] === "cross-site";
      if (originHost || refererHost || !noCorsCrossSite) {
        return originalGuard.call(this, req, res, allowedDevOrigins, hostname);
      }
      // No Origin, no Referer on a cross-site no-cors load (script/style tags
      // inside an opaque document) — the preview panel signature: ALLOW.
      return false;
    } catch {
      return originalGuard.call(this, req, res, allowedDevOrigins, hostname);
    }
  };
}

const origLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  const exports = origLoad.apply(this, arguments);
  try {
    // Match on the exported symbol: the internal require string is a RELATIVE
    // path ("./router-utils/block-cross-site-dev"), so a suffix test on
    // `request` never fires — only the target module exports this function.
    if (exports && typeof exports === "object" && typeof exports.blockCrossSiteDEV === "function" && !exports[PATCH_FLAG]) {
      let resolved = null;
      try {
        resolved = Module._resolveFilename(request, parent);
      } catch {
        resolved = null;
      }
      if (typeof resolved === "string" && resolved.endsWith(TARGET_FILE)) {
        exports[PATCH_FLAG] = true; // mark the ORIGINAL so a later require of
        // the cached module never double-wraps.
        // The module exposes its export through a getter-only,
        // non-configurable defineProperty — neither assignment nor
        // redefinition can replace it. Instead, hand the CALLER a shallow
        // copy whose blockCrossSiteDEV is the relaxed guard (every call site
        // lives in router-server.js, which requires this module exactly once).
        const copy = {};
        for (const key of Object.keys(exports)) copy[key] = exports[key];
        copy[PATCH_FLAG] = true;
        copy.blockCrossSiteDEV = makeRelaxedGuard(exports.blockCrossSiteDEV);
        return copy;
      }
    }
  } catch {
    /* never break module loading for a dev-only relaxation */
  }
  return exports;
};
