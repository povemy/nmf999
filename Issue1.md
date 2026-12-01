# Issue Prompt — Preview Panel Stalls on JS Chunk Delivery; Page Shows Shell (Header/Footer) and Keeps Auto-Refreshing

> **How to use this file:** Copy everything below the line and paste it to an AI model (or attach to a ticket). It is fully self-contained: environment, exact symptoms, verified evidence with logs, what has already been tried, and the specific questions we need answered. No access to the system is required to reason about it.

---

## 1. Summary

A Next.js 16 app runs perfectly when accessed directly, but when viewed through a hosted **preview panel** (the app rendered inside a sandboxed iframe behind a managed reverse-proxy chain), the page intermittently:

1. Shows only the **static shell** — the site header and footer paint, but the page middle stays empty/skeleton.
2. The header is **partially rendered** — its static top row (logo, basic nav links) appears, but the **interactive row (sign-in icon, cart, wishlist, search box) never renders**, because those parts require JavaScript hydration.
3. The tab **auto-refreshes repeatedly over time** (~every 20 seconds for a while, then periodically) — this is our own client-side watchdog attempting recovery, not the user refreshing.

Eventually (typically 40–100 seconds, sometimes after a manual reload) the page recovers and renders fully. The stall is **intermittent episode-based**, not constant.

We need suggestions for anything we have not yet tried, or corrections to our diagnosis.

## 2. Environment

- **App:** Next.js 16.4.6 (App Router, Turbopack dev mode, React 19), TypeScript, Tailwind 4. Single route `/` serving a marketplace SPA-style experience; data comes from `/api/*` routes on the same origin.
- **Hosting topology (dev sandbox):**
  - Next dev server on `127.0.0.1:3000` (localhost only).
  - A local **Caddy** instance on port 81 fronts it (plain HTTP; TLS is terminated upstream at the platform edge).
  - Above Caddy sits an **opaque-origin sandboxed iframe** (the "preview panel") served by the hosting platform's own proxy chain, which we do **not** control and cannot inspect or reconfigure.
  - The preview iframe has `Origin: null` (opaque origin) due to sandbox attributes.
- **Dev-mode specifics:** JS chunks in dev are large and incompressible (e.g. the react-dom dev chunk is ~1 MB). The document is served `Cache-Control: no-store` (normal for dev).
- **Constraint:** we cannot change the platform's edge/proxy behavior, and we cannot switch the preview mechanism. We can only change things inside the app / the local Caddy / the dev process.

## 3. Exact symptom sequence (what a user sees during an episode)

1. Open preview panel → page navigates, HTML begins to arrive.
2. Header (static top row only) and footer paint. **No sign-in icon, no cart icon, no search box** — i.e., everything that depends on React hydration or client-side rendering is absent.
3. Page middle stays a skeleton/spinner indefinitely.
4. After ~20 s the page visibly reloads itself (our watchdog attempt #1). Same degraded shell returns. ~20 s later it reloads again (attempt #2), then again (attempt #3).
5. Some time later (or after the edge unblocks), one more automatic reload lands fully hydrated — all icons, search, market content present — and everything works normally until the next episode.

## 4. Verified evidence (all measured on the real system)

**The server and the app are healthy:**

- `curl http://127.0.0.1:3000/` → HTTP 200, **complete 98 KB HTML document in ~50 ms**, containing ALL content: hero copy, full navigation, the sign-in button, cart/wishlist buttons, and 23 server-rendered SVG icons. TTFB ≈ total time (~40–50 ms) over repeated loads.
- A real Chromium via Playwright hitting `http://127.0.0.1:3000/` directly (bypassing the preview chain): page fully hydrates, all interactive elements work, **zero console errors, zero page errors**. Same for navigating to other views and the product detail page.
- All `/api/*` endpoints return 200 quickly; the database (remote Postgres) is fine; dev.log shows no errors, no compile failures. Turbopack compiles normally.

**What the server log shows during a user's stalled episode (key excerpt):**

```
GET /?_smhr=1&_smt=1795056942771  200 in 50ms   ← watchdog reload attempt 1
GET /api/sf/app-config             200 in 9ms
GET /?_smhr=2&_smt=1795056963363  200 in 54ms   ← attempt 2, ~20 s later
GET /api/sf/app-config             200 in 11ms
GET /?_smhr=3&_smt=1795056984081  200 in 119ms  ← attempt 3, ~20 s later
GET /api/sf/app-config             200 in 9ms
GET /?_smrc=1795057004752         200 in 40ms   ← recovery reload when edge unblocked
GET /api/auth/me                   200 in 679ms  ← hydration COMPLETED here
GET /api/cart                      200
GET /api/market/home              200 in 1503ms  ← full content fetched, page alive
```

Reading: every document request returns 200 fast at the origin. The `_smhr=1..3` markers are our watchdog's budgeted reloads (20 s apart) — each reload **re-enters the same stalled state**. The `_smrc` marker is a recovery reload fired when delivery recovered; afterwards the app's normal API call cluster proves hydration succeeded. So: origin fine, small requests fine — **large JS chunk delivery to the iframe is what stalls**.

**Forensics done across 7 prior episodes:**

- A tab that received the full HTML + ran our inline watchdog made **ZERO data-API calls** — the app's JS never finished loading/executing.
- Small assets and API calls (a few KB) pass the proxy chain fine while a ~1 MB chunk is in flight (confirmed by probe experiments: a 3 KB icon probe passes; a 1.1 MB probe file stalls in the same class as the react-dom dev chunk).
- `document.write`-style recovery into the stalled document does NOT work (modules never re-execute, stale RSC flight state corrupts the payload). Only a genuinely fresh document/realm recovers.
- Network traces from inside the sandbox show the dev server emitting the chunks promptly; the stall is introduced between our Caddy and the iframe (the platform edge we don't control).
- No OOM, no process crashes, no compile errors, no cache misconfigurations found in an extensive audit (origin cache headers are correct: no-store doc, no-cache chunks; Caddy streams unbuffered; no service-worker interference in dev).

## 5. Root-cause hypothesis

The platform's preview proxy chain intermittently **holds or drastically slows the tail of large HTTP responses** (the ~1 MB dev JS chunks) while continuing to pass small ones. Since hydration waits for all scripts (and in App Router, for the RSC Flight stream to close), the page never boots; the server-rendered shell that already arrived is what the user sees. Our watchdog then reloads on a budget, and the user perceives "the page keeps refreshing by itself" until an episode ends.

We cannot reproduce it at will; episodes correlate with time (recurrence over days) rather than with any app-side change. Direct localhost access never shows it.

## 6. Mitigations already implemented (all verified working, none eliminate the episodes)

1. **Inline pre-hydration watchdog** in the document head (runs before React): classifies stalls (API-dead vs delivery-stall vs genuinely-stuck), uses a dual probe (small API + small static asset + a 1.1 MB "chunk-class" probe file), budgeted reloads (`_smhr` markers), recovery reload on stall→healthy transition, terminal self-heal with stale-episode reset, and an on-screen banner with actionable guidance during stalls.
2. **Write-recovery:** if all probes pass but the navigation stream never closes, the watchdog fetches a complete validated document and mounts it in a **fresh same-origin iframe** (fresh JS realm) filling the viewport — the only client-side recovery that provably re-boots hydration.
3. **`NODE_OPTIONS --require` preload** patching Next 16's `block-cross-site-dev.js` so the opaque-origin sandboxed iframe is allowed to load dev-resources at all (without it the iframe gets 403s on dev chunks).
4. **CSP fixes:** explicit dual-scheme (http+https) self-origin CSP (the edge overwrites `X-Forwarded-Proto`, producing scheme-wrong sources), plus dev-only opaque-origin CORS reflection (`Origin: null`).
5. **Dev supervision:** local supervisor + watchdog scripts keep the dev server warm (cold compiles were an early red herring), one-shot warmer after respawns.
6. **Chunk-retry loader** on the client (`importWithRetry` with backoff) and a render-error recovery boundary.
7. Keeping the dev server's compiled-route warmth (sticky while the process lives) so first-byte latency is never a factor.

These convert the failure from "blank forever" into "auto-recovers within ~40–100 s" — but the episodes still occur and the visible reload churn is itself a bad experience.

## 7. Questions for you (the AI being consulted)

1. **Diagnosis check:** given the evidence (origin fast/complete; small requests pass; ~1 MB chunk delivery stalls inside a proxy we don't control; zero reproduction on direct localhost) — do you agree the fault is in the intermediate proxy/edge delivery path, or is there any plausible app-side cause we have not excluded? Please be specific about what else to test.
2. **Detection:** is there a more reliable or faster way to detect "scripts loaded but never executed / Flight stream never closed" than polling probes + timeouts? (E.g. reliable events, PerformanceObserver strategies that work inside sandboxed iframes.)
3. **Recovery UX:** during the ~40–100 s stall window, is there a better pattern than budgeted reloads + a fresh-realm iframe mount? (Consider: preload hints, `<script>` re-injection, Speculation Rules, streaming Suspense tricks, service-worker-assisted shell — noting dev SW is a no-op for us and the iframe is opaque-origin/sandboxed.)
4. **Chunk-size angle:** dev chunks are inherently huge (react-dom dev ~1 MB, incompressible). Would reducing dev chunk count/size (e.g. experimental webpack/turbopack chunking options, lazy-loading more of the tree, or a production-style build for preview) realistically reduce stall frequency — i.e., is this stall class size-dependent (we have evidence it is: 3 KB passes, 1.1 MB stalls) and if so what is the most practical way to get dev-mode bundles much smaller without losing dev-mode diagnostics?
5. **Alternative serving mode:** for a preview environment specifically, would you recommend serving a lightweight production build (standalone next start) instead of `next dev` behind the preview chain — accepting slower iteration — as the pragmatic fix? What pitfalls would that introduce (HMR loss, env parity, `next dev`-only patches we rely on)?
6. **Anything about the "header renders but interactive parts never appear" detail** that contradicts or refines the "shell arrived, hydration never ran" explanation?

## 8. Hard constraints (please respect in suggestions)

- The platform edge/proxy chain and the preview iframe mechanism are **fixed**; suggestions must work from inside the app, the local Caddy config, or the dev process.
- The app must keep working on direct localhost for development (HMR desired there, but HMR inside the preview panel is negotiable).
- Single externally-exposed port; the preview panel is the only way end users see the app in this environment.
- No ability to install custom infrastructure (no Redis/CDN/etc.); Node/bun tooling only.

---
*System context if useful: Next.js 16.4.6, React 19, Turbopack dev server on 127.0.0.1:3000, Caddy :81 (HTTP) behind a TLS-terminating platform edge, preview = opaque-origin sandboxed iframe. Verified healthy: full HTML in ~50 ms, complete content, all APIs 200, zero console errors on direct browser access. Evidence log excerpt included in section 4.*
