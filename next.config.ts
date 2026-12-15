import type { NextConfig } from "next";

// ============================================================================
// Phase 2.3 (P2.3-6) — security response headers.
// ----------------------------------------------------------------------------
// LAYER CHOICE: every header below is set HERE (next.config.ts headers()),
// NOT in the Caddyfile. Reasons:
//   • next.config headers() apply to ALL responses this app emits — HTML
//     pages, /_next/static assets, and /api/* JSON — regardless of which
//     proxy fronts us, so the policy travels with the app.
//   • The Caddyfile in this repo listens on :81 in PLAIN HTTP (no tls
//     directive) — it is not the TLS terminator. In the sandbox TLS is
//     terminated upstream at the platform edge, which this repo cannot
//     configure; in a self-hosted deployment Caddy would gain a TLS site
//     block (a commented template is left in the Caddyfile). Setting the
//     headers at the app layer means exactly ONE authoritative source and
//     zero duplicate/conflicting values if the edge changes.
//   • Browsers ignore HSTS delivered over plain HTTP, so emitting it from
//     the app is safe even for the http://127.0.0.1:3000 dev surface — it
//     only takes effect behind the TLS-terminating edge.
// ============================================================================

const isProd = process.env.NODE_ENV === "production";

// --- G3.1 (GROUNDWORK-ROADMAP.md) — dual-target build profiles --------------
// ONE codebase, two artifacts:
//   • BUILD_TARGET=server (default — UNSET behaves identically) → output
//     "standalone": the webhost Node tier (frontend + 290 API routes + chat
//     relay calls). This is the pre-G3 behavior, byte-for-byte.
//   • BUILD_TARGET=static → output "export": the single-route SPA shell for
//     the Capacitor native bundle (G5 webDir = out/) or any static host.
// Static-mode exclusions, all via ONE pageExtensions restriction (dropping
// "ts"/"js" unrecognises every .ts special file):
//   • all src/app/api/**/route.ts handlers (290 routes — the native shell
//     talks to the REMOTE API via G0 config; it must not ship its own),
//   • proxy.ts (middleware is unsupported in export mode anyway),
//   • sitemap.ts / robots.ts (absolute-URL web-tier surfaces; the native
//     shell needs neither).
// Pages/layouts/error/loading are .tsx and unaffected; the client bundle
// imports nothing from the api tree (verified — only server-side libs and a
// test import from "@/app/api/…", none of which the shell bundles), and
// type-checking is tsconfig-driven so it still covers ALL of src/ in both
// targets. Also static-mode-only: headers() is OMITTED (custom headers are
// unsupported with output "export" — CSP etc. are a Node-tier concern) and
// images.unoptimized is forced on (export requirement; every next/image
// usage in this app is already unoptimized — zero behavior change).
const buildTarget = (process.env.BUILD_TARGET ?? "server").trim().toLowerCase();
const isStaticExport = buildTarget === "static";

// --- G0.5 (GROUNDWORK-ROADMAP.md) — parametrized CSP sources ----------------
// Split hosting (G4) moves the API and the chat hub to OTHER origins, and the
// Capacitor shell (G5) loads the app from capacitor://localhost — the browser
// must be allowed to CONNECT to those origins. Sources come from env (read at
// BUILD time — headers() is evaluated when `next build` / `next dev` starts
// and frozen into routes-manifest.json, the standard Next.js posture):
//   • NEXT_PUBLIC_API_BASE_URL / NEXT_PUBLIC_WS_URL — their origins are
//     appended automatically (the same env runtime-config.ts uses).
//   • CSP_CONNECT_EXTRA — comma-separated EXTRA origins (e.g. a future
//     realtime/analytics host).
//   • CSP_FRAME_ANCESTORS — when set (e.g. "'self',https://panel.example.com"),
//     the frame-ancestors directive is EMITTED (closes the "FUTURE HARDENING"
//     TODO: the embedder origin becomes a deployment parameter instead of a
//     code edit). Unset → the directive stays absent, exactly as before.
// When ALL are unset the CSP below is BYTE-IDENTICAL to the pre-G0 policy.
//
// G6 (preview-sandbox fix): the directive STRING itself now lives in ONE
// shared module — src/lib/config/csp.ts — consumed both here (static,
// per-build) and by src/proxy.ts (per-request for the "/" document, where an
// explicit own-origin source is appended next to 'self'). A single authority
// means the two layers can never drift: 'self' alone resolves to nothing for
// OPAQUE-origin documents (sandboxed preview iframes without
// allow-same-origin), which used to block the app's own subresources and left
// the unstyled "top bar only" shell in exactly the preview contexts this app
// is contractually embeddable in (see the csp.ts docblock).
import { buildCsp, originOf, splitCsv } from "./src/lib/config/csp";

const extraConnectSources = Array.from(
  new Set(
    [
      originOf(process.env.NEXT_PUBLIC_API_BASE_URL),
      originOf(process.env.NEXT_PUBLIC_WS_URL),
      ...splitCsv(process.env.CSP_CONNECT_EXTRA).filter((s) => /^(https?|wss?):\/\//i.test(s)),
    ].filter((s): s is string => s !== null)
  )
);

const frameAncestors = splitCsv(process.env.CSP_FRAME_ANCESTORS);

// --- Content-Security-Policy ------------------------------------------------
// ENFORCED (not report-only) but deliberately conservative so the documented
// app architecture keeps working (per-directive rationale: src/lib/config/csp.ts).
const csp = buildCsp({
  isProd,
  connectExtras: extraConnectSources,
  frameAncestors,
});

const securityHeaders = [
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  // Verified unused across src/ (no getUserMedia / geolocation / mediaDevices):
  // nothing regresses by disabling these capabilities at the policy level.
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
  { key: "Content-Security-Policy", value: csp },
  // HSTS — meaningful ONLY behind TLS. The repo Caddyfile proxies plain HTTP
  // (:81); TLS is terminated by the fronting edge (sandbox platform edge, or
  // a future Caddy tls site block — see the comment template in the Caddyfile).
  // Browsers ignore this header over plain HTTP, so the dev surface is
  // unaffected; behind https it pins the origin for one year. includeSubDomains
  // and preload are intentionally omitted: the public origin shares host
  // infrastructure with other platform surfaces we do not control.
  { key: "Strict-Transport-Security", value: "max-age=31536000" },
  // NOTE (documented decision): X-Frame-Options is intentionally NOT set, and
  // CSP frame-ancestors is emitted ONLY when CSP_FRAME_ANCESTORS is set (G0.5).
  // The platform preview panel embeds this app as a cross-site iframe (that is
  // why sessions have a localStorage Bearer bridge and cookies use
  // SameSite=None — see src/lib/session-client.ts, src/lib/auth.ts,
  // src/app/api/cart/cart.ts). Locking framing to 'self' would break the
  // mandated preview. Once the embedder origin is a known deployment
  // parameter, set CSP_FRAME_ANCESTORS="'self',https://<embedder-origin>".
];

const nextConfig: NextConfig = {
  // SECURITY_AUDIT F-25: suppress the X-Powered-By: Next.js banner — pure
  // fingerprinting gift to scanners, zero functional value. (The platform
  // already advertises its stack publicly in metadata; that is a choice, the
  // response header is not.)
  poweredByHeader: false,
  // next-upgrade 16.4.3 → 16.4.6 (--agent=security): marks this upgrade as a
  // security-advisory patch performed through the agent-upgrade flow. Supported
  // by the target version (config-shared.d.ts: 'security' | 'latest' |
  // 'experimental-future' | false). No other configuration changed.
  experimental: {
    agentUpgrade: "security",
  },
  // G3.1 dual-target output switch (see the block comment above).
  ...(isStaticExport
    ? {
        output: "export" as const,
        images: { unoptimized: true },
        pageExtensions: ["tsx", "jsx", "mdx"],
      }
    : { output: "standalone" as const }),
  // TURBOPACK TRACE PRUNING (Update Center deployment audit, 2026-12-10):
  // the server code legitimately performs DYNAMIC filesystem access a static
  // tracer cannot resolve — the Update Center reads its runtime state/log
  // files under the deployment root, the storage seam serves public/uploads
  // per request — so Turbopack falls back to "tracing of the whole project"
  // (the build warning about dynamic filesystem access is EXPECTED and
  // stays; it is informational). The fallback's COST was ~106 MB of files
  // provably never read at runtime copied into EVERY standalone bundle
  // (skills 61 MB, upload evidence 15 MB, ios 9.6 MB, docs 8.8 MB,
  // android 7.3 MB, …) — slowing each release build and eating disk under
  // the release retention policy. These globs prune exactly those trees:
  //   • verified (rg over src/) that the only references to them are
  //     COMMENTS — no runtime fs access;
  //   • media is served from public/uploads (never excluded);
  //   • the database is remote Supabase PostgreSQL — no local db files.
  // Patterns are dir-joined to the project root and matched with
  // contains:true, so "upload/**" cannot touch "public/uploads/**" (the
  // literal "/upload/" boundary differs). Static-export builds have no
  // server tracing — the block is inert there.
  outputFileTracingExcludes: {
    "*": [
      "skills/**",
      "docs/**",
      "upload/**",
      "android/**",
      "ios/**",
      "examples/**",
      "tests/**",
      "performance/**",
      "tool-results/**",
      "agent-ctx/**",
      "mini-services/**",
      "native-assets/**",
      "*.md",
      "*.txt",
      "*.log",
    ],
  },
  // Mobile homepage work order 2: the default Next.js dev-tools bubble floats
  // at bottom-left, ON TOP of the fixed mobile bottom navigation (Home tab).
  // It is dev-only chrome (never in production), but it makes the dev preview
  // look like the nav is overlapped — disabled so the preview matches the
  // real, production appearance.
  devIndicators: false,
  // DEV-ONLY (ignored in production builds): allow the loopback IP as a dev
  // origin. Next 16 blocks /_next/hmr + dev fonts for hosts it doesn't
  // recognize (canonical is localhost) — browsing via 127.0.0.1:3000 (or the
  // :81 gateway forwarding that Host) stalled client hydration with only a
  // console warning. localhost always worked; this makes the IP form work
  // too. Public/gateway hostnames are unaffected (same-origin page loads).
  ...(isProd ? {} : { allowedDevOrigins: ["127.0.0.1", "localhost"] }),
  // PHASE 3 / STEP 4 (staging acceptance testing): when NEXT_DIST_DIR is set,
  // this process is the ISOLATED temporary staging instance (separate port,
  // separate database schema, per the authorized staging test plan). Two
  // `next dev` processes MUST NOT share one .next/ directory — they corrupt
  // each other's build artifacts. Default is unchanged (.next) for every
  // other run; the env gate only ever activates for the explicit staging
  // instance launched with NEXT_DIST_DIR=.next-staging.
  ...(process.env.NEXT_DIST_DIR ? { distDir: process.env.NEXT_DIST_DIR } : {}),
  // Type-safety gate: production builds FAIL on type errors instead of
  // silently ignoring them. The build's type program is scoped to
  // tsconfig.ci.json (src/ + next.config.ts + tailwind.config.ts + generated
  // .next/types) — the SAME scope as the CI typecheck gate, so the two gates
  // can never disagree, and the pre-existing out-of-src tsc baseline
  // (tool-results/, scripts/, examples/) cannot fail the build (see
  // .github/workflows/ci.yml header). Phase 2 final remediation (W-1):
  // paired with the removal of the CI build step's continue-on-error flag.
  // ignoreBuildErrors stays false — errors WITHIN src/ still hard-fail the
  // build. Gate repair (2026-11-13): tailwind.config.ts joined the scope —
  // it is compiled into the dev/build module graph but previously sat OUTSIDE
  // every gate (a stale v3 template with an uninstalled plugin import lived
  // there while all gates stayed green — the silently broken hole). The two
  // production mini-services (chat hub, expiry-scheduler) are gated via their
  // OWN tsconfigs (CI step + root `bun run typecheck`).
  //
  // RELEASE-BUILD MEMORY SHAPING (Update Center audit, 2026-12-09): a COLD
  // release build (fresh node_modules + fresh dist dir, no Turbopack cache)
  // running compile + the in-build type checker CONCURRENTLY inside one
  // `next build` process peaks at ~3.2 GB — OOM-killed (exit 137) on this
  // 4 GB sandbox even with every pausable service held. When the deployment
  // runner sets NMF_RELEASE_BUILD_NO_TSC=1 it has ALREADY type-checked the
  // exact release tree in its own bounded process (tsc exits, memory
  // returns) — skipping the in-build re-check shapes the build into two
  // sequential ~2–2.6 GB peaks. Type safety is NOT skipped: the standalone
  // check hard-fails the deployment stage on any src/ error. Local, dev and
  // preview builds never set the flag and keep the full in-build check.
  typescript: {
    ignoreBuildErrors: process.env.NMF_RELEASE_BUILD_NO_TSC === "1",
    tsconfigPath: "./tsconfig.ci.json",
  },
  reactStrictMode: false,
  // G3.1: headers() is a Node-tier concern — output "export" rejects it, so
  // the static shell build omits it entirely (web tier keeps the policy).
  ...(isStaticExport
    ? {}
    : {
        async headers() {
          return [
            // Applies to pages, static assets AND /api/* responses (harmless for
            // JSON, and keeps a single source of truth — the Caddyfile adds none
            // of these).
            { source: "/:path*", headers: securityHeaders },
            // PART 2 / P2-CHG-A4 (2026-12-15) — immutable browser caching for
            // seller-uploaded media. Upload objects are uuid/hash-addressed,
            // create-if-missing and never overwritten (verified in
            // src/lib/storage/index.ts guarantees + the local driver's serving
            // contract), so a given /uploads/<path> byte-content NEVER changes
            // — cache-forever is provably safe and removes a revalidation
            // round-trip per image per shopper (previously served with the
            // default max-age=0 + ETag revalidate). Repo-managed /stores/*
            // assets are deliberately NOT included: their filenames CAN be
            // rewritten in place (rebrand tooling) and must stay revalidating.
            { source: "/uploads/:path*", headers: [{ key: "Cache-Control", value: "public, max-age=31536000, immutable" }] },
          ];
        },
      }),
};

export default nextConfig;
