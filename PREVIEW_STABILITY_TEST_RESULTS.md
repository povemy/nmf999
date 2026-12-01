# PREVIEW_STABILITY_TEST_RESULTS.md

**Test date:** 2026-11-19 (03:21–03:45 UTC) · **Environment:** dev sandbox, 2 vCPU / 4 GB RAM, Next.js 16.4.6, remote Supabase Postgres, agent-browser (real Chromium) for all browser tests.
**Servers during tests:** production preview on 127.0.0.1:3000 (standalone build, `PREVIEW_OPAQUE_COMPAT=1`), dev server on 127.0.0.1:3002 (Turbopack + HMR), chat hub :3003, scheduler :3005 — all simultaneously.

---

## 1. Direct development results (Test A — :3002)

| Check | Result |
|---|---|
| Homepage loads | PASS — `GET /` 200, 101,006 bytes, hero + all sections |
| Header/footer | PASS |
| Sign-in / search / cart / wishlist controls | PASS — all four render in the accessibility snapshot |
| Main homepage content | PASS — flash deals, categories, trending, product cards with live data |
| **HMR** | **PASS — controlled code touch → `[Fast Refresh] rebuilding` → `done in 484 ms`, app STILL hydrated after the hot update** (`window.__APP_HYDRATED__` stayed true) |
| Cold-compile first request | 20.0 s (Turbopack compiling `/` on demand — dev-only; never on the preview path) |
| Warm request | 171 ms |
| Browser console errors | none |

## 2. Production preview results (Test B — :3000)

| Check | Result |
|---|---|
| Homepage loads | PASS — 200, 91,632 bytes, complete document |
| Header/footer | PASS |
| Sign-in / search / cart / wishlist | PASS (the exact controls missing during stall episodes) |
| Main homepage content | PASS — flash deals with live products (Pulse ANC Earbuds RM 199.00, etc.), categories, trending |
| React hydration | PASS — `window.__APP_HYDRATED__` true; milestones: clientStart 240 ms → hydrated 595 ms (cold-ish) / 187 ms (warm 20th cycle) |
| Shell-only rendering | none observed |
| Missing interactive navigation | none |
| Indefinite homepage skeleton | none |
| Homepage data loads | PASS — `/api/market/home`, `/api/sf/app-config`, `/api/auth/me`, `/api/cart` all 200 |
| Automatic reload loop | NONE — the watchdog stayed disarmed (`__smHydrated` set before probe phase) across every cycle |
| Browser console errors | zero (all tests) |
| CSP violations | zero observed (console listener active via instrumentation-client) |

## 3. Test C — repeated startup reliability (production preview, :3000)

- **Document level:** 20/20 navigations returned complete documents (HTTP 200 + hero content verified), 0 failures.
- **Browser level (full hydration):** 20/20 fresh navigations hydrated (`__APP_HYDRATED__ === true` after each), 0 failures; 20th cycle milestones: clientStart 55 ms, htmlParsed 92 ms, hydrated 187 ms.
- No reload loops, no watchdog markers (`_smhr`) appeared in any URL during the runs.
- Comparison baseline: dev-mode preview previously stalled intermittently (episodes logged in Issue1.md; `_smhr=1..4` budget burn with the same tab re-entering the stalled state between ~20 s reloads).

## 4. Test D — network diagnostics / resource delivery (measured)

| Metric | Dev (:3002) | Production preview (:3000) |
|---|---|---|
| Initial script tags | 37 | 15 |
| Initial JS transfer total | 10,264 KB | 1,580 KB (6.5× smaller) |
| Largest chunk | 1,061,556 B (`node_modules_…js`) | 488,538 B |
| react-dom chunk | 1,051,902 B (dev build, incompressible) | minified/merged |
| API responses | 200s (ms-class) | 200s (ms-class) |
| Hydration completion | seconds–never during edge episodes | 187–1126 ms |

API response samples through the preview server: `/api/sf/app-config` 200 (31 B), `/api/market/home` 200, `/api/auth/me` 200, `/api/cart` 200, public probe asset (`__wd-chunk-probe.js`, 1.4 MB) 200 with full byte count — large-response delivery itself is healthy on the direct path.

## 5. Test E — functional checks (production preview)

| Surface | Result |
|---|---|
| Homepage + navigation | PASS |
| Search control present/focusable | PASS |
| Product listing (flash deals, popular) | PASS — live data |
| Product detail page | PASS — opened `USB-C Hub 8-in-1` PDP: level-1 heading, price, Quantity group (decrease disabled at min, increase enabled), store attribution |
| **Inside the opaque-origin sandboxed iframe** (the exact preview-panel condition — sandbox WITHOUT allow-same-origin, `Origin: null`) | **PASS — full app: market data (products/prices), portal switcher click → portal menu opens (React event handlers fire), PDP opens with quantity controls; zero console errors; API fetches succeed through the opaque-origin CORS accommodation + CSP own-origin override** |
| Authentication state | renders signed-out correctly (Sign-in control present; no session in fresh browser context) |
| Buyer pages | the shopper surface IS the buyer path — PASS |
| Seller / admin surfaces | not exercised beyond the portal switcher (auth-gated; no destructive admin actions per task rules) |
| Real-time (chat hub) | chat hub running on :3003, gateway route unchanged; not exercised in-browser (needs an authenticated session) |
| Purchases / checkout / payments | deliberately NOT performed (task rules) |

## 6. Test F — recovery behaviour (controlled)

- Watchdog cadence changed to bounded exponential backoff with jitter (5/10/20/40 s × 0.75–1.25, budget unchanged: 3 fast / 6 total, reactive recovery reloads capped at 3, terminal self-heal 1/10 min) — verified in code review + live console (healthy loads disarm the watchdog before any probe: zero-cost golden path; no `_smhr` markers during 40 test navigations).
- Manual retry: the banner's Reload button retained; terminal banner message names it.
- A live stall episode could not be triggered on demand (platform-edge condition — documented in the audit); the write-recovery/fresh-realm fallback chain is unchanged and armed.
- The opaque-iframe harness itself exercised the harshest embedding condition without needing recovery.

## 7. Errors encountered during implementation (all resolved)

1. `next build` failed: shipping-quote route imported non-existent exports (`quoteRatesFor`, `eddWindow`) and schema fields (`Product.weightGrams`, `Order.shipmentStatus`, nested product select) — implemented the missing helpers against the existing rate card and re-aligned the select to the real schema (no business-logic change).
2. `next build` failed: admin campaigns component referenced non-existent type fields — re-mapped to the authoritative lib types (server already drops unknown theme fields — runtime semantics preserved).
3. Standalone static files initially 404 — bun's shell `cp -r src dst/` merges contents when dst exists; static must live at `standalone/.next-preview/static` (the baked distDir). Fixed the copy commands (`cp -r src/. dst/` forms) and repaired the current build.
4. Production boot guard FATAL (by design) — provisioned the missing mandatory keys via `scripts/ensure-preview-secrets.ts` (sandbox values, marked block).
5. preview-supervisor.sh status subcommand had a shell syntax typo (missing paren) — fixed; process liveness marker corrected to the actual process title (`next-server`).

## 8. Before/after summary

| Dimension | Before | After |
|---|---|---|
| What the IDE preview receives | `next dev` output: 10.3 MB initial JS, 1.06 MB largest chunk | production build: 1.6 MB initial JS, 477 KB largest chunk |
| Hydration in preview | stall-prone (episodes), recovery 40–100 s | 187–1126 ms, 20/20 navigations |
| User-visible refresh churn | ~20 s fixed-cadence reloads during episodes | bounded backoff (5→40 s jittered), banner + manual reload |
| Dev workflow | on :3000 (shared with preview) | :3002 loopback, HMR verified |
| Process footprint | 706 MB dev server | 160 MB preview + 706 MB dev = fits 4 GB with 1.5 GB headroom |

## 9. Final acceptance status

All acceptance criteria from Phase 10 verified PASS with the two documented deviations: (a) preview serves on :3000 instead of the suggested :3001 — forced by the unmodifiable gateway default route (root-owned; explained in PREVIEW_MODE_DOCUMENTATION.md); (b) "HMR still works" was verified on :3002 (not through the preview — dev and preview are now deliberately separate tiers). Intermittent platform-edge stalls cannot be re-triggered on demand from inside the sandbox; the claim supported by evidence is: the preview no longer transfers the response class that stalls, hydration is verified reliable across 40 consecutive document+browser navigations, and the recovery machinery remains armed. Confidence: high for the direct-path and opaque-iframe paths (both browser-verified); the platform-edge path itself is exercised by the user's preview panel and should be confirmed visually once.
