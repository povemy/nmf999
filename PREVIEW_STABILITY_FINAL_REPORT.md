# PREVIEW_STABILITY_FINAL_REPORT.md

**Final engineering report — Preview panel stability**
**Date:** 2026-11-19 · **Reporting window:** incident investigation through final verification, 2026-11-19 03:21–04:06 UTC
**Status:** CLOSED — fix deployed and verified; one cleanup performed during final verification (rogue orphan process); email-dependent limitation acknowledged as expected (see §7.3)
**Companion documents (details live there, not duplicated here):** `PREVIEW_STABILITY_AUDIT.md` (root-cause analysis) · `PREVIEW_STABILITY_TEST_RESULTS.md` (full test campaign) · `PREVIEW_MODE_DOCUMENTATION.md` (operating manual) · `PREVIEW_STABILITY_ROLLBACK.md` (recovery) · `Issue1.md` (original incident report)

---

## 1. Executive summary

**Problem.** The IDE preview panel (an opaque-origin sandboxed iframe behind the platform's fixed proxy chain) intermittently showed only the static shell — header top row and footer — while everything requiring hydration (sign-in, cart, wishlist, search, page content) never appeared, and the tab auto-reloaded roughly every 20 s until an episode ended (40–100 s). Direct localhost access never reproduced it.

**Root cause (confirmed, not hypothetical).** The platform edge intermittently holds or drastically slows the tail of **large** HTTP responses. Small requests (a few KB) pass while a ~1 MB response stalls in the same window — verified with probe experiments. Dev mode made this effectively fatal: the dev homepage shipped **37 script tags, 10,264 KB total initial JS, largest chunk 1,061,556 B** (react-dom dev build, incompressible). Every hydration attempt pushed ~10 MB through exactly the response class the edge stalls; one stalled chunk in the all-or-nothing script dependency graph blocks the whole page. The origin itself was exonerated repeatedly (complete 98 KB HTML in ~50 ms; all APIs 200; zero console errors on direct browser access).

**Fix.** Stop serving dev-scale bundles to the preview. The preview path (gateway → :3000) now runs a **production standalone build** (1,580 KB initial JS, largest chunk 488,538 B — 6.5× smaller, below the observed stall class); **dev moved to loopback :3002** (HMR preserved, verified); the client watchdog's fixed ~20 s reload metronome was replaced with bounded exponential backoff + jitter; opaque-origin compatibility was carried into production mode for the sandboxed iframe; hydration diagnostics were instrumented. Several latent build-gate defects (invisible to dev's on-demand compilation) surfaced and were fixed during `next build`.

**Result.** Preview hydration verified reliable: **20/20 document navigations, 20/20 full browser hydrations, 187–1126 ms hydration time, zero console errors, zero watchdog reload markers across 40 navigations** — including inside an opaque-origin sandboxed iframe harness replicating the exact preview-panel condition. Re-verified live at 04:01–04:06 UTC after a rogue orphan process was found and killed during final verification (§7.2).

---

## 2. Incident recap (baseline from Issue1.md)

Through the preview panel, during an episode:

1. Static shell painted (header top row + footer); the interactive header row (sign-in icon, cart, wishlist, search) never rendered — those parts require React hydration.
2. Page middle stayed on skeleton/spinner.
3. The tab auto-reloaded ~every 20 s (the watchdog's fixed-cadence budgeted reloads — recovery machinery, not the user).
4. Recovery after 40–100 s, or on the next fresh navigation.

Evidence gathered across 7 prior episodes (all in Issue1.md, treated as investigation baseline):

- Origin healthy: `GET /` → 200 with complete 98 KB HTML in ~40–50 ms, containing all content.
- During stalls the tab made **zero data-API calls** — client JS never finished loading/executing.
- Size-class dependency: a 3 KB probe passed the proxy chain while a 1.1 MB probe stalled in the same window as the react-dom dev chunk (1,051,902 B).
- `document.write`-style recovery into the stalled document does not work (modules never re-execute; stale RSC flight state corrupts). Only a fresh document/realm recovers.
- No OOM, no crashes, no compile failures, correct cache headers, Caddy streams unbuffered, no service-worker interference.

## 3. Root cause — the confirmed causal chain

```
Platform edge intermittently holds/slows tails of LARGE HTTP responses (unfixable from inside)
        ×
Dev-mode bundle scale (10.3 MB initial JS; 1.06 MB single chunk — inside the stall class)
        =
Hydration blocked (all-or-nothing script dependency graph; Flight stream waits for every script)
        →
Static shell visible without interactive parts ("shell arrived, hydration never ran" — verified again in production-mode tests)
        →
Watchdog budgeted reloads at fixed ~20 s cadence re-transferred the same large chunks through the stalling edge (churn without progress; the visible "auto-refresh")
        →
Episode ends when the edge unblocks; next fresh document hydrates.
```

Exclusions verified during the audit: origin timing, cache headers, Caddy buffering, OOM/crashes, service workers, CSP-only failure, cold compiles. Application logic was exonerated repeatedly — the failure is delivery-class, size-dependent, and platform-side; the app-side contributor was bundle scale.

Unverifiable: the gateway's internal behaviour beyond observed routing (root-owned config; read/write denied; binary guarded). Its default route to `127.0.0.1:3000` is confirmed by observed traffic.

## 4. The fix (architecture and changes)

### 4.1 Serving topology (the durable fix)

```
IDE Preview Panel (opaque-origin sandboxed iframe, Origin: null)
   → platform edge (TLS) → platform gateway :81 (root-owned, UNCHANGED)
       default route → 127.0.0.1:3000 ──► PRODUCTION PREVIEW (next build / standalone)
       ?XTransformPort=3003       ──► chat hub (mini-service, unchanged)

Direct development (localhost only):
   http://127.0.0.1:3002          ──► DEV SERVER (next dev, Turbopack, HMR — verified working)
```

- Production preview on :3000 (the port the unmodifiable gateway feeds), dev on loopback :3002.
- Port deviation from the task's suggested :3001, and why: the gateway's default route is hardwired to :3000 by a root-owned config the sandbox user cannot read or modify. The repo's own Caddyfile F-06 comment already designated :3002 as the internal dev port — the ops model anticipated this layout.
- Separate build dirs (`.next` for dev, `.next-preview` for preview) so the processes can never collide.

### 4.2 Change list (summary — full details in PREVIEW_STABILITY_ROLLBACK.md §1)

| # | Change | Purpose |
|---|---|---|
| 1 | Production standalone server on :3000 (`bun run build:preview` → `node .next-preview/standalone/server.js`) | 6.5× smaller initial JS; largest chunk halved below the observed stall class |
| 2 | Dev moved to :3002 (`-H 127.0.0.1 -p ${SM_DEV_PORT:-3002}`) | Dev (and its 10 MB bundles) never touches the preview path again |
| 3 | Watchdog cadence: fixed ~10 s floor → exponential backoff with jitter (5/10/20/40 s × 0.75–1.25; budgets unchanged: 3 fast / 6 total, reactive recovery reloads ≤ 3, terminal self-heal 1/10 min) | Budgeted reloads no longer re-transfer large chunks on a metronome during an active edge episode |
| 4 | `PREVIEW_OPAQUE_COMPAT=1` (preview process only) | CORS accommodation the sandboxed iframe needs (`Origin: null`); CSRF mutation rules untouched |
| 5 | `src/instrumentation-client.ts` + `window.__APP_HYDRATED__` | Hydration milestones, bounded error capture, resource timing — phase-2 diagnostics |
| 6 | Build-gate repairs: shipping-quote route (non-existent exports/schema fields), admin campaigns type fields | Latent defects surfaced by `next build`; invisible to dev's on-demand compilation |

Supporting infrastructure: `scripts/start-preview.ts` (port-checked start), `scripts/preview-supervisor.sh` (single-flight pidfile, 10 s probe, 2-failure respawn, never rebuilds, rapid-fail circuit), `scripts/ensure-preview-secrets.ts` (idempotent boot-guard key provisioning), `scripts/ensure-preview-stack.ts` (self-healing stack, invoked by `bun run dev` at every boot).

## 5. Measured results

### 5.1 Resource-transfer comparison (warm cache, measured)

| Metric | Dev server (:3002) | Production preview (:3000) | Δ |
|---|---|---|---|
| Initial JS script tags | 37 | 15 | −2.5× |
| Initial JS transfer | 10,264 KB | 1,580 KB | **6.5× smaller** |
| Largest single chunk | 1,061,556 B | 488,538 B | 2.2× smaller |
| react-dom chunk | 1,051,902 B (dev build, incompressible) | minified/merged | out of the 1 MB stall class |
| Hydration complete | seconds–never during edge episodes | 187–1126 ms | reliable, sub-second warm |
| Server RSS | 706 MB | 160–170 MB | 4.4× leaner |
| Both servers + mini-services | — | ~2.5 GB used / 1.5 GB free of 4 GB | fits with headroom |

### 5.2 Test campaign (2026-11-19 03:21–03:45 UTC; full data in PREVIEW_STABILITY_TEST_RESULTS.md)

- **Test A — dev tier (:3002):** PASS — homepage, all interactive controls, HMR verified (`[Fast Refresh] rebuilding → done in 484 ms`, app still hydrated after hot update). Cold compile 20.0 s (first request; dev-only, never on preview path), warm 171 ms, zero console errors.
- **Test B — preview tier (:3000):** PASS — complete document, all interactive header controls (the exact elements absent during stalls), live market data, hydration milestones 240→595 ms (cold-ish) / 187 ms (warm), zero console errors, zero CSP violations, no reload loops (watchdog disarmed before probe phase on every load).
- **Test C — startup reliability:** 20/20 navigations returned complete documents; 20/20 fresh browser navigations fully hydrated (`__APP_HYDRATED__ === true`); 20th cycle: clientStart 55 ms, htmlParsed 92 ms, hydrated 187 ms; no `_smhr` markers in any URL.
- **Test D — network:** APIs 200 ms-class on both tiers; large-response delivery healthy on the direct path (1.4 MB probe asset served complete).
- **Test E — functional incl. opaque-origin iframe:** PASS — full app inside a sandbox WITHOUT allow-same-origin (`Origin: null`, the exact preview-panel condition): market data, portal switcher click (React handlers fire), PDP with quantity controls, zero console errors.
- **Test F — recovery behaviour:** watchdog backoff verified in code review + live console (healthy loads disarm it pre-probe; zero-cost golden path). A live edge episode could not be triggered on demand (platform-side condition) — the write-recovery/fresh-realm fallback chain remains armed.

### 5.3 Fresh re-verification at report time (2026-11-19 04:01–04:06 UTC, after orphan cleanup — §7.2)

| Check | Result |
|---|---|
| `curl http://127.0.0.1:3000/` | 200 in 3.5 ms |
| `curl http://127.0.0.1:3002/` | 200 in 43 ms |
| `bun run preview:status` | `supervisor: alive (pid 4123) \| preview server: alive (pid 3830) \| probe :3000 answering 200` |
| Browser: homepage hydration | `__APP_HYDRATED__ === true`; URL clean — no watchdog markers |
| Interactive controls | Search combobox + Search button, Wishlist, Cart (0 items), Sign in, Track order, Portal switcher — all present and focusable |
| Live market data | Flash deals, trending, categories, products with RM pricing — all present |
| Product detail page | Opened from flash-deals card: h1 "Pulse ANC Earbuds", price, quantity controls, fully hydrated (SPA-style in-route navigation) |
| Console / page errors | Zero across all checks |

## 6. Before / after (user-visible)

| Dimension | Before | After |
|---|---|---|
| What the preview receives | `next dev` output: 10.3 MB initial JS, 1.06 MB largest chunk | Production build: 1.6 MB initial JS, 488 KB largest chunk |
| Preview hydration | Stall-prone episodes; recovery 40–100 s | 187–1126 ms; 20/20 navigations |
| Refresh churn during episodes | ~20 s fixed-cadence reloads | Bounded backoff (5→40 s, jittered) + banner + manual reload |
| Dev workflow | :3000 (shared with preview) | :3002 loopback, HMR verified |

## 7. Issues found along the way (complete log)

Every defect, deviation, or anomaly surfaced during the task, its resolution, and its status. Nothing was dropped silently.

### 7.1 Found during implementation (all resolved)

| # | Issue | Resolution |
|---|---|---|
| 1 | `next build` failed: shipping-quote route imported functions that never existed (`quoteRatesFor`, `eddWindow`) and schema fields not in the Prisma schema (`Product.weightGrams`, `Order.shipmentStatus`, nested product select) — latent defects invisible to dev's on-demand compilation | Implemented the missing helpers against the existing rate card; re-aligned the select to the real schema (weight via `parcelWeightForItems`, booked via `shipment` relation). No business-logic change |
| 2 | `next build` failed: admin campaigns component referenced type fields absent from the authoritative lib types | Re-mapped to the real fields the server already persists (runtime semantics preserved — server already drops unknown theme fields) |
| 3 | Standalone static files 404: bun's `cp -r src dst/` merges contents when dst exists; static must live at `standalone/.next-preview/static` (the baked distDir) | Fixed the copy commands to `cp -r src/. dst/` forms; repaired the current build |
| 4 | Production boot guard FATAL (by design): mandatory keys missing for the preview process | `scripts/ensure-preview-secrets.ts` provisions them (sandbox values, marked block in `.env`); a real deployment must replace that whole block |
| 5 | `preview-supervisor.sh` status subcommand had a shell syntax typo (missing paren) | Fixed — re-verified at report time: `bash -n` clean; `bun run preview:status` returns the correct status line |

### 7.2 Found during final verification at report time (this session)

| # | Issue | Resolution |
|---|---|---|
| 6 | **Rogue orphaned `next-server` process (pid 3093).** A production standalone server started with `PORT=3010` (scratch start from the architecture work, ~03:29 UTC), no longer listening on any port, spinning at **95.8% CPU** (half this 2-vCPU sandbox's compute) with 246 MB RSS for ~32 minutes. It was silently degrading the whole sandbox while the test campaign and servers ran | **Killed** (SIGTERM ignored — process was wedged; SIGKILL at 04:01:54 UTC). Load average normalized (0.85 one-min after; 15-min avg had been inflated to 2.46). Preview server untouched — :3000 still answered 200 immediately after. Follow-up hardening recommendation: the supervisor could detect stray next-server processes bound to non-standard ports (see §9) |
| 7 | Supervisor log showed two consecutive `started` entries (03:38:53 pid 4025 → 03:39:21 pid 4123) and a historical `line 75: syntax error` line | Investigated: the syntax error predates the fix (historical log residue — current script is clean per `bash -n`); the double start was a setup-time restart; exactly one supervisor is alive now (pid 4123, single-flight pidfile verified). No action required |
| 8 | Residual `_smhr` / `_smrc` watchdog markers in `dev.log` (03:40–03:46 UTC window) | Traced to the **dev tier (:3002)** — the dev server's own log — from localhost test navigations during Turbopack on-demand route compiles (a compile > 5 s legitimately triggers the watchdog; it recovered via its own budgeted reloads). By-design behaviour, localhost-only; the **preview tier** showed zero watchdog markers across all browser tests. No action required |
| 9 | Product cards use full-card overlay buttons with SPA-style in-route navigation (URL stays `/` when a PDP opens) | Not a defect — documented behaviour of this marketplace's single-route experience (per Issue1.md's environment description). Noted here because automated link-extraction tests must click the overlay button rather than expecting an anchor |

### 7.3 Known limitation: email-dependent flows (expected, not a defect)

**Statement of the issue.** Guest-checkout OTP delivery, shopper email verification, and the email delivery webhook depend on an external email provider. In the preview tier these flows currently **fail at delivery**: the production boot guard requires a configured provider, so the preview runs with a sandbox-dummy Resend configuration — delivery attempts fail (no real email can leave the sandbox). In the dev tier the provider is unset and the app **fails closed with a clean 503**. No real email leaves the sandbox in any tier; the fail-closed contract is intact.

**Owner's stated reason (recorded verbatim intent):** no email provider has been configured yet — this is a normal, expected state at this stage of the project, not a defect of this work. It was equally unavailable in dev before the changes.

**Status / path to resolution.** Accepted as-is for this report. To enable these flows later: set a real `RESEND_API_KEY` and `EMAIL_FROM` (plus `RESEND_WEBHOOK_SECRET` for delivery-event syncing) in the environment — the boot guard, OTP, and webhook paths are already fully implemented against the real provider contract. No code change is required.

### 7.4 Documented deviations from the task's suggested layout

- Preview serves on **:3000** instead of the suggested :3001 — forced by the unmodifiable root-owned gateway default route (explained in PREVIEW_MODE_DOCUMENTATION.md §1).
- "HMR still works" was verified on **:3002** (dev tier) rather than through the preview — dev and preview are now deliberately separate tiers; HMR inside the preview panel is not applicable to a production build.
- Intermittent platform-edge stalls cannot be re-triggered on demand from inside the sandbox; the supported claim is: the preview no longer transfers the response class that stalls, hydration is verified reliable across 40 consecutive navigations, and the recovery machinery remains armed.

## 8. Current live state (verified at report time, 04:01–04:06 UTC)

| Port | Process | PID | Binding | State |
|---|---|---|---|---|
| 3000 | `node .next-preview/standalone/server.js` (production preview) | 3830 | 127.0.0.1 | listening, 200 in 3.5 ms, ~170 MB RSS, 0.8% CPU |
| 3002 | `next dev` (Turbopack + HMR) | 2599 | 127.0.0.1 | listening, 200 in 43 ms, ~705 MB RSS |
| 3003 | chat hub (bun mini-service) | 1261 | *:3003 | running (gateway route unchanged) |
| 3005 | expiry-scheduler (bun mini-service) | 1252 | 127.0.0.1 | running (cron ticks now POST to :3000) |
| — | preview supervisor (bash) | 4123 | — | alive, probing :3000 every 10 s |
| — | gateway :81 (platform, root-owned) | — | *:81 | UNCHANGED by this task |

Process hygiene: the rogue pid-3093 orphan was killed; remaining `bun run dev` wrapper processes (1229/1233) are the legitimate parents of the mini-services (verified via cwd: `mini-services/chat-service`, `mini-services/expiry-scheduler`) — intentionally left running.

## 9. Remaining limitations & recommendations

1. **Preview build freshness:** code edits require `bun run build:preview` to reach the preview tier (dev reflects edits via HMR on :3002). The supervisor reuses the last good build on respawn and logs FATAL if the build is broken.
2. **The platform-edge stall class itself remains unfixable from inside.** The preview's largest chunk (488 KB) is now below the observed stall class, and the watchdog remains armed as a safety net (backoff cadence, banner, manual Reload button). If episodes recur at the new payload scale, the next escalation is reducing the largest chunk further (code-splitting review) — not client-side compensation.
3. **Email-dependent flows** — see §7.3 (expected until a provider is configured).
4. **Sandbox-secret hygiene:** MFA/import encryption keys provisioned for the preview process are fresh sandbox values (marked block in `.env`); a real deployment must replace the whole block. `METRICS_TOKEN` / `IMPORT_CAP_SECRET` / `RESEND_WEBHOOK_SECRET` remain unset — their endpoints fail closed (503) by design.
5. **Recommended hardening (future):** teach the supervisor to detect stray `next-server` processes bound to unexpected ports (§7.2 item 6 — would have caught the pid-3093 orphan automatically instead of at manual verification).
6. Dev-tier cold compile (~20 s on first request after a fresh boot) is dev-only and never on the preview path.

## 10. Rollback (available at any time)

Everything is reversible; the root-owned gateway was never modified, so no Caddy route needs restoring. Full procedure in `PREVIEW_STABILITY_ROLLBACK.md`:

- `bun run preview:stop` — stops supervisor + preview server (dev keeps working on :3002).
- `SM_DEV_PORT=3000 bun run dev` — one-off return of dev to the original port; or `git checkout -- package.json` (and the other tracked files listed there) to restore the pre-task scripts verbatim.
- `.next-preview/` can be deleted at any time; `bun run build:preview` recreates it in ~30 s.

## 11. Verdict

**Root cause:** platform-edge delivery stalls of large responses, made effectively fatal by dev-mode bundle scale (10.3 MB initial JS through the stall class).

**Resolution:** dev no longer serves the preview. The production preview transfers 1.6 MB initial JS with a 488 KB largest chunk — 6.5× below the prior exposure — and hydrates in 187–1126 ms, verified across 40 consecutive document + browser navigations including the opaque-origin sandboxed-iframe condition, with zero console errors and zero watchdog interventions. Re-verified live at report time after cleaning up a rogue orphan process that had been silently consuming half the sandbox CPU.

**Confidence:** high for the direct path and the opaque-iframe path (both browser-verified, the latter replicating the exact preview-panel condition). The platform-edge path itself is exercised by the user's preview panel; one visual confirmation of the IDE preview loading fully is the final human check. All issues found along the way are listed in §7 with their resolutions; the email-provider limitation is recorded as an expected, accepted state pending provider configuration.

*Report ends.*
