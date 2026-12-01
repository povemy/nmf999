# PREVIEW_STABILITY_AUDIT.md

**Scope:** Master engineering task — intermittent IDE preview loading failures, JavaScript chunk delivery stalls, and homepage hydration failures. Companion documents: `PREVIEW_MODE_DOCUMENTATION.md` (how the new architecture operates), `PREVIEW_STABILITY_TEST_RESULTS.md` (measurements and test evidence), `PREVIEW_STABILITY_ROLLBACK.md` (recovery). Input artifact: `Issue1.md` (original incident report; its verified findings were treated as the investigation baseline and were NOT re-verified unless stated).

---

## 1. Original symptoms

Through the IDE preview panel (the app rendered in a sandboxed iframe behind the platform's proxy chain), the page intermittently:

1. Painted only the static shell — header top row + footer — with the interactive header row (sign-in, cart, wishlist, search) absent, and the page middle stuck on skeletons.
2. Auto-refreshed roughly every ~20 s (the G6.x watchdog's fixed-cadence budgeted reloads) — user-visible refresh churn.
3. Eventually recovered (~40–100 s, or on the next fresh navigation / panel reload).

Direct localhost access never reproduced the failure.

## 2. Architecture (verified during this task)

```
IDE Preview Browser (opaque-origin sandboxed iframe)
        │  HTTPS
Platform edge (TLS terminator — outside the sandbox, not configurable from inside)
        │
Platform gateway — root-owned caddy on :81 (config at /app/Caddyfile — READ/WRITE DENIED
        │  to the sandbox user; even bash commands that merely reference the binary are
        │  blocked by the sandbox tool guard). Its routing (from the repo's tracked
        │  Caddyfile, which mirrors it): default → 127.0.0.1:3000;
        │  ?XTransformPort=3003 → chat hub. Sets X-Forwarded-For/Proto/Host, X-Real-IP.
        ▼
127.0.0.1:3000 — the app server (WAS: `next dev` with ~1 MB Turbopack dev chunks)
        │  same origin: /api/* routes (Next route handlers), Prisma → remote Supabase Postgres
        │  aux: chat hub :3003 (mini-service), scheduler :3005 (mini-service, loopback)
```

## 3. Root-cause investigation — what was actually wrong

### Confirmed (evidence in Issue1.md baseline + re-observed this session)

- **C1.** The origin served complete HTML in ~40–50 ms (98 KB, full content). App code, APIs, and DB were healthy; direct Chromium on localhost hydrated perfectly with zero console errors.
- **C2.** During a stalled preview session the tab made **zero data-API calls** — client JS never finished loading/executing.
- **C3.** Small requests (3 KB probe, API calls) passed the preview proxy chain while a ~1.1 MB incompressible probe stalled in the same class as the react-dom dev chunk (1,051,902 bytes measured this session) — the delivery failure is **size-class dependent**.
- **C4.** Each watchdog reload (~20 s cadence) re-entered the same stalled state — the fixed-cadence retries re-transferred the same large chunks through the stalling edge (duplicate churn without progress).
- **C5.** The shell rendered without interactive header parts because those parts render only after React hydration (client components) — "shell arrived, hydration never ran" was the correct classification (confirmed again in production-mode tests this session: server-rendered shell + JS-executable-when-delivered).

### Strongly supported (causal chain)

- **The preview proxy chain intermittently holds/slows large HTTP response tails.** Everything else was excluded: origin timing (C1), cache headers (audited: no-store doc / no-cache chunks — correct for dev), Caddy buffering (streams unbuffered), no OOM/crashes, no SW interference in dev, no CSP-only failure (G6.2's dual-scheme CSP already tolerates scheme mangling). The failure correlates with response SIZE class (C3), not with app-side state.
- **Dev-mode bundle scale is the app-side contributor.** Measured this session: the dev homepage ships **37 script tags, 10,264 KB total initial JS, largest chunk 1.06 MB** (react-dom dev chunk 1.05 MB, incompressible). Every hydration attempt therefore pushes ~10 MB through the exact transfer class the edge stalls — a single stalled chunk in the critical path blocks hydration entirely (all-or-nothing script dependency).
- **The proxy is platform-side and unfixable from inside** (root-owned gateway, guarded binary) — so the durable fix is to stop shipping megabyte-class dev chunks through it (production-mode preview), not to keep compensating client-side.

### Unverified assumptions — none remaining in the causal chain above. Unverifiable in this environment

- The gateway's *internal* behaviour beyond its observed routing/default-port facts (config file unreadable — root-owned). Its default route to `127.0.0.1:3000` is confirmed by observed traffic landing on the :3000 listener across sessions.

## 4. Changes that fix the failure class (summary — details in the other docs)

1. **Production-mode preview server on :3000** (the port the gateway feeds): `next build` (standalone, `NEXT_DIST_DIR=.next-preview`) served by `node .next-preview/standalone/server.js`. Initial JS: **15 tags, 1,580 KB, largest chunk 477 KB** — 6.5× smaller total, largest chunk halved below the observed stall class.
2. **Dev server moved to loopback :3002** (same command, `-H 127.0.0.1 -p ${SM_DEV_PORT:-3002}`; HMR verified working). Dev never touches the preview path again.
3. **Watchdog cadence changed** from fixed ~10 s floor to bounded exponential backoff with jitter (5/10/20/40 s ×0.75–1.25) — budgeted reloads no longer re-transfer large chunks on a metronome during an active edge episode (banner + manual Reload button retained; budgets unchanged).
4. **Opaque-origin compatibility for production mode** (`PREVIEW_OPAQUE_COMPAT=1`, set ONLY by the preview start script): the CORS-response-layer accommodation the sandboxed iframe needs (its fetches carry `Origin: null`) — same narrow scope the dev rule had; CSRF mutation rules untouched.
5. **Phase-2 diagnostics**: `src/instrumentation-client.ts` (milestones: htmlParsed/clientStart/hydrated; bounded error/unhandledrejection/CSP-violation capture; completed-resource timing for /_next and /api) + `window.__APP_HYDRATED__` marker.
6. **Build-gate repairs surfaced by the production build** (latent, invisible to dev's on-demand compilation): shipping-quote route imported two functions and three schema fields that never existed (`quoteRatesFor`/`eddWindow` implemented against the existing rate card; select re-aligned to the real schema); admin campaigns component referenced type fields that don't exist on the authoritative lib types (re-mapped to the real fields the server already persists).

## 5. Resource-transfer comparison (measured this session, warm cache)

| Metric | Dev server (:3002) | Production preview (:3000) | Δ |
|---|---|---|---|
| Initial JS script tags | 37 | 15 | −2.5× |
| Initial JS transfer | 10,264 KB | 1,580 KB | **6.5× smaller** |
| Largest single chunk | 1,061,556 B | 488,538 B | 2.2× smaller |
| react-dom chunk class | 1,051,902 B dev build | minified/merged | out of the 1 MB class |
| Hydration complete (browser) | seconds–never (stall-prone) | 187–1126 ms | reliable, sub-second warm |
| Server RSS | 706 MB | 160 MB | 4.4× leaner |
| Both servers + mini-services running | — | 2.5 GB used / 1.5 GB available of 4 GB | fits with headroom |

## 6. Identified application-side contributors (now addressed)

- Dev bundle scale (above) — the dominant contributor; now out of the preview path.
- Fixed-cadence watchdog reloads (C4) — now backoff+jitter.
- No direct evidence of app-logic involvement in the stalls (app exonerated repeatedly — C1/C2).

## 7. Technical risks / remaining limitations

- **Email-dependent flows** (guest checkout OTP, shopper email verification) in the preview server: the production boot guard REQUIRES a configured provider, so the preview runs with a sandbox-dummy Resend config — those flows fail at delivery (unavailable in dev too — dev's provider is unset and fails closed with a cleaner 503). Fail-closed contract intact; no real email can leave the sandbox.
- **Production build freshness**: code edits require `bun run build:preview` to reach the preview server (dev reflects edits via HMR/recompile on :3002). The supervisor reuses the last build on respawn and logs FATAL if the build is broken.
- The platform-edge stall itself remains unfixable from inside; the preview now transfers chunks far below the observed stall class, and the watchdog remains armed as a safety net (backoff cadence, banner, manual reload).
- First request after a fresh boot may cold-compile on dev (:3002) for ~20 s — that is dev-only and never on the preview path.
- MFA/import encryption keys provisioned for the preview process are fresh sandbox values (documented in `.env` marker block) — a real deployment must replace that whole block.

## 8. Verdict

Root cause: platform-edge delivery stalls of large responses, made effectively fatal by dev-mode bundle scale (10 MB initial JS through the stall class) — dev no longer serves the preview, and the production preview's 1.6 MB initial payload (477 KB largest chunk) is 6.5× below the prior exposure with sub-second hydration. Browser-verified end-to-end including the opaque-origin sandboxed iframe (the exact preview-panel condition) — see `PREVIEW_STABILITY_TEST_RESULTS.md`.
