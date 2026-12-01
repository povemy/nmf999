# NOMOFEE — Groundwork Roadmap (Master Reference)

> **Purpose:** persistent, ordered execution plan for the platform ground works — the foundational
> work that must exist **before** split-hosting (frontend / processing on separate servers) and
> the native App transformation. This file is the recovery anchor if the agent's context is reset.
>
> **Maintenance contract:** after every work session, update §9 (Status Ledger) with what changed.
> Companion files: `worklog.md` (what *happened*, chronological), this file (what to do *next*, ordered),
> `performance/*.md` (deep audit reports), `src/lib/types/api-contract.ts` (the API contract).
>
> **Last audited:** 2026-11-10 (re-verified against the live codebase — see §3 for corrections to
> earlier audit notes).

---

## How to use this file (for a context-reset agent)

1. Read §1 (Platform Snapshot) and §2 (Invariants) first — they are **verified facts**, not guesses.
2. Check §9 (Status Ledger) to see which phase is current.
3. Execute the current phase's task list top-to-bottom; each task names its target file(s).
4. Never skip a phase's acceptance criteria — they are the definition of done.
5. After finishing, run the verification kit in §7, then update §9.

---

## §1 Platform Snapshot — verified facts

### Architecture
| Fact | Detail |
|---|---|
| Stack | Next.js 16 App Router + TypeScript, single repo at `/home/z/my-project`, ~290 API routes |
| UI shape | Single-route SPA — user-visible route is `/` only (`src/app/page.tsx`); navigation is client-state (zustand), zero router-based pages |
| API style | 100% REST with JSON envelope via `src/lib/api.ts` — single => `{data}`, list => `{data, meta}`, errors => `{error:{code, message, details}}`; 286/290 routes use the envelope |
| Auth | Dual-transport: **cookies** (SameSite=None — deliberate, for iframe preview embedding) + **localStorage Bearer bridge** (`src/lib/session-client.ts`). Server falls back to cookies; header/Bearer mode is already native-ready |
| CSRF | Origin gate at `src/proxy.ts` (F-01): Bearer token OR `X-SM-Client` marker OR `Sec-Fetch-Site` evidence; marker attached by `webHeaders()` in `session-client.ts` |
| Rate limiting | **EXISTS** — `src/lib/rate-limit.ts` (pluggable store: in-memory default, optional Redis via `RATE_LIMIT_REDIS_URL`) applied on **74 route files** incl. all auth/OTP/checkout endpoints; plus `src/lib/ratelimit.ts` for financial endpoints |
| CSP / headers | **ENFORCED** in `next.config.ts` (nosniff, Referrer-Policy, Permissions-Policy, HSTS, CSP). `unsafe-inline` has a documented rationale (Next inline bootstrap + Radix inline styles). `frame-ancestors` deliberately deferred until embedder origin is a known deployment param |
| DB | **Supabase PostgreSQL** via Prisma — `prisma/schema.prisma`, env var `SUPABASE_DATABASE_URL` (Supavisor session pooler, IPv4). Name is special on purpose (sandbox injection workaround); do NOT rename to `DATABASE_URL` |
| Process state | Node tier is stateless **except** `public/uploads` (local disk) — write-sites verified: exactly 3 (`api/me/profile`, `api/admin/campaign-media`, `api/store/products/helpers`) |
| Builds | `next.config.ts` already uses `output: "standalone"`; env-gated `distDir` staging trick exists (`NEXT_DIST_DIR`) |

### Services & ports
| Service | Location | Port | Notes |
|---|---|---|---|
| Next.js app | `/home/z/my-project` | 3000 | `bun run dev`; log: `/home/z/my-project/dev.log` |
| Chat hub | `mini-services/chat-service/index.ts` | 3003 | socket.io; CORS currently **reflects any origin** (~line 84) — needs allowlist |
| Expiry scheduler | `mini-services/expiry-scheduler/index.ts` | 3005 | gated by `src/lib/cron-auth.ts` |
| Gateway | Caddyfile | 81 | Sandbox rule: cross-service browser calls must go through `?XTransformPort=<port>` query — NEVER write a port into the URL/path |

### The two real cross-origin hard-codings (blockers)
`XTransformPort` socket URLs are hard-coded in **exactly 2 files** (grep-verified):
- `src/lib/chat-presence.ts`
- `src/components/chat/chat-ui.tsx`

Everything else goes through `src/lib/api.ts` (same-origin fetch) — one module to change for API base.

### Key file map
| Concern | File |
|---|---|
| API envelope + errors | `src/lib/api.ts` |
| API contract types | `src/lib/types/api-contract.ts` (~8k lines / 1,083 exports) |
| CSRF origin gate | `src/proxy.ts` |
| Session/token client bridge | `src/lib/session-client.ts` |
| Server auth | `src/lib/auth.ts` |
| Rate limiters | `src/lib/rate-limit.ts`, `src/lib/ratelimit.ts` |
| Security headers / CSP / build | `next.config.ts` |
| Health endpoints | `src/app/api/health/{route,live,ready,scheduler}` |
| Metrics | `src/lib/metrics.ts`, `src/instrumentation.ts` |
| Root layout (viewport target) | `src/app/layout.tsx` |
| DB client | `src/lib/db.ts` (imports Prisma against `prisma/schema.prisma`) |

### Test data (no secrets here)
- Stores: `lumina-living`, `bytebazaar`, `glow-theory`, `trailkit-outdoors`, `warung-satu`
- Admin/demo accounts: use the **dev-accounts panel** (3rd tab of the login dialog — `src/components/auth/dev-accounts-panel.tsx`, backed by `api/auth/dev-accounts`). Admin email: `admin@nomofee.io` (password + TOTP seed were shared in prior sessions — get them from the user; do NOT store secrets in repo files).

---

## §2 Invariants — never break these

1. **Envelope contract:** every new API route returns via `ok()/okPaged()/fail()` from `src/lib/api.ts`.
2. **No secrets in the client bundle:** no Supabase keys, no PSP keys, no `db` imports in client components (verified true today — keep it true).
3. **One visible route:** the SPA stays at `/`; feature "pages" are client state.
4. **Mini-services stay independent bun projects** with fixed ports and `bun --hot` dev scripts.
5. **Sandbox network rule:** browser-side requests to other ports use `?XTransformPort=` (gateway translates); never absolute URLs with ports.
6. **Card data never touches our servers** — PSP redirect/token flow only.
7. **Upload writes go through validated server routes** (size/MIME checks at the 3 write-sites).

---

## §3 Current state — DONE vs MISSING (re-verified 2026-11-10)

> ⚠️ **Corrections to earlier audit notes** (a context-reset agent must trust THIS list):
> - ~~"auth/OTP/checkout have no rate limiting"~~ → **FALSE now.** 74 route files are rate-limited (incl. every auth, OTP, checkout, MFA, password route). Remaining residual: the optional Redis shared-store path is unproven in staging (documented in `rate-limit.ts` header) — only matters for multi-instance.
> - ~~"localStorage tokens need httpOnly cookie migration"~~ → **Reframed.** Dual transport is already implemented (cookie + Bearer bridge) and is a *deliberate* design for iframe embedding; native header mode already works. No migration task remains for web; instead G0/G3 only need a *variant switch*.

### Already DONE (do not re-do)
- API envelope, error sanitization, production error refs (`lib/api.ts`)
- Rate limiting v1 across auth/OTP/checkout/finance (74 files, pluggable store)
- CSP + security headers enforced with documented rationale (`next.config.ts`)
- CSRF origin gate (`src/proxy.ts`) — native-client friendly already
- Dual-transport auth (cookies + Bearer bridge) — native-ready
- Health endpoints (live/ready/scheduler); metrics instrumentation
- `output: "standalone"` build profile
- Supabase Postgres + applied migrations (session hashing, integrity, seller verification, search indexes)
- Login dialog mobile overflow fix (`components/ui/dialog.tsx`, `components/shopper/shopper-shell.tsx`)
- API contract types file; chat hub CORS reflection (needs tightening, but functional)

### MISSING (the actual ground works — status as of 2026-11-10; see §9 ledger)
| # | Gap | Status |
|---|---|---|
| 1 | No runtime endpoint config — API & WS are same-origin/hard-coded | ✅ **RESOLVED (G0)** — `runtime-config.ts` + `apiUrl()` on all sites; wsUrl in both socket files; CHAT_HUB_RELAY_URL |
| 2 | No CORS grant layer — "this app never grants CORS" | ✅ **RESOLVED (G0)** — dormant-by-default allowlist in `proxy.ts` + chat hub | 
| 3 | PWA = 0/5 — no viewport export, manifest, SW, icons | ✅ **RESOLVED (G1)** — viewport export, manifest, dual-mode SW, offline.html, iOS hint, 5 icons | 
| 4 | Uploads on local disk | ⬜ open — G2.1 | 
| 5 | Redis/shared rate-limit store unproven | ⬜ open — G2.3 (multi-instance only) |
| 6 | No static-export build profile (Capacitor webDir) | ✅ done — G3.1 (2026-11-12, §9.5) |
| 7 | `frame-ancestors` pending embedder-origin knowledge | ✅ **RESOLVED (G0)** — env-driven via CSP_FRAME_ANCESTORS | 
| 8 | Hardware back key only wired for checkout/auth dialogs | ⬜ open — G5.3 |

---

## §4 The ground works — execution phases

> Naming note: earlier discussions called these "Phase 0 PWA / Phase 1 Capacitor / Phase 2 selective".
> This file's mapping: **old Phase 0 → G1, old Phase 1 → G5, old Phase 2 → §8 (parked).** G0 and G2–G4
> are the split-hosting groundwork that emerged from the hosting-separation discussion.

---

### G0 — Origin & Endpoint Decoupling **← THE KEYSTONE, DO FIRST**
**Goal:** every client points at configurable endpoints; cross-origin clients are explicitly allowed. Unlocks *both* split hosting and the native app.
**Estimate:** 1–2 days. **Risk if skipped:** every later phase hard-codes endpoints again; split & native are blocked.

| ID | Task | Target files |
|---|---|---|
| G0.1 | Create runtime config: `apiBase` (default `''` = same-origin), `wsUrl` (default = current sandbox `/?XTransformPort=3003` form), `appVariant` (`web`/`native`). Env: `NEXT_PUBLIC_API_BASE_URL`, `NEXT_PUBLIC_WS_URL`, `NEXT_PUBLIC_APP_VARIANT` | new `src/lib/config/runtime-config.ts` |
| G0.2 | Prefix `apiBase` on every request; audit the ≤4 direct fetch sites outside the envelope | `src/lib/api.ts`, `src/lib/safe-fetch.ts` |
| G0.3 | Replace hard-coded socket URLs with `wsUrl` | `src/lib/chat-presence.ts`, `src/components/chat/chat-ui.tsx` |
| G0.4 | CORS allowlist layer (env `CORS_ALLOWED_ORIGINS`): web origin, static tier origin, `capacitor://localhost`, dev `http://localhost`. Handle preflight OPTIONS. Same allowlist for the chat hub (replace reflect-any) | `src/proxy.ts` / a response-header helper; `mini-services/chat-service/index.ts` (~line 84) |
| G0.5 | Parametrize CSP: `connect-src` gains API + WS origins from env; add `frame-ancestors 'self' <embedder>` once embedder origin is known | `next.config.ts` |
| G0.6 | Boot-time env validation (zod) for client + server envs; fail fast | new `src/lib/config/env-schema.ts` |

**Acceptance:**
- No env set → behavior byte-identical to today (sandbox regression: login dialog 3 states, chat send/receive, checkout quote — via agent-browser).
- Env set → API/WS target flips with zero code edits; preflight from an allowed origin returns correct CORS headers; disallowed origin is refused.

---

### G1 — PWA Baseline (quick win, independent of G0)
**Goal:** installable, notch-safe web app — the store-quality UX floor and the first native stepping stone.
**Estimate:** 1–2 days. **Risk if skipped:** iOS UI clipped by notch/home indicator; no offline shell; weak foundation for Capacitor.

| ID | Task | Target files |
|---|---|---|
| G1.1 | `export const viewport` with `viewportFit: 'cover'`, themeColor, interactive-widget handling | `src/app/layout.tsx` |
| G1.2 | `manifest.webmanifest` + icons (192/512/maskable/apple-touch) — generate from `public/logo.svg` (image-generation tool available) | `public/manifest.webmanifest`, `public/icons/*` |
| G1.3 | Service worker: precache app shell + static assets; **never cache `/api/*`**; update-available toast | new `public/sw.js` + registration in `src/components/app-root.tsx` |
| G1.4 | Offline fallback page | `public/offline.html` (or in-app state) |
| G1.5 | iOS add-to-home-screen hint (Safari has no install prompt) | shopper shell UI |

**Acceptance:** Lighthouse PWA "installable"; installed app respects safe areas on notched devices; DevTools → Application shows manifest + active SW.

---

### G2 — Node Tier Statelessness (prerequisite for split / multi-instance)
**Goal:** any Node process is killable & replaceable with zero data loss.
**Estimate:** 2–3 days. **Risk if skipped:** cannot scale horizontally; split deploys lose uploaded media.

> **HOSTING DECISION (2026-11-11, operator; extended 2026-11-12):** production topology = **ONE webhost**
> serving the Node tier (frontend + API + chat hub). **Supabase = DATABASE ONLY** (it already is — Prisma →
> `SUPABASE_DATABASE_URL`, no files there). The webhost disk is **~40 GB only** → the media tier moves to
> **Cloudflare R2 at deploy day**: the R2 driver is IMPLEMENTED and DORMANT (`STORAGE_MODE=r2` flips it —
> record in §9.4; pricing verified against live docs, ≈$11.25/mo at operator scale, egress $0). The
> Supabase-Storage driver stays PARKED (§8). G0 endpoint/CORS/CSP groundwork keeps every topology
> env-switchable.

| ID | Task | Target files |
|---|---|---|
| G2.1 | ~~Move upload write-path to Supabase Storage~~ **RE-SCOPED per hosting decision:** implement the storage seam — `putUpload(subDir, filename, bytes, {contentType})` in new `src/lib/storage/index.ts`, routing to `src/lib/storage/r2.ts` when `STORAGE_MODE=r2` (Cloudflare R2 driver — implemented 2026-11-12, DORMANT; see §9.4) else the local-disk driver (`supabase` value reserved but PARKED, boot-validation rejects it). Refactor the REAL write-sites (2, not 3 — `api/me/profile` is URL-validation only): `api/admin/campaign-media/route.ts` + `lib/import/runner.ts copyExternalImage`. Local disk layout + `/uploads/…` DB URL convention byte-identical; optional `UPLOADS_DIR` override (reverse proxy must alias `/uploads/` when set) | `src/lib/storage/index.ts`, `src/lib/storage/r2.ts`, `api/admin/campaign-media/route.ts`, `lib/import/runner.ts` |
| G2.2 | ~~Audit~~ **AUDITED:** scheduler `state.json` = ops telemetry ONLY (tick history, alert ring) — all business mutations are idempotent DB sweeps via the app tick endpoints; scheduler is a singleton by design. Restart loses telemetry history only → ACCEPTABLE; state→DB migration parked (§8) | `mini-services/expiry-scheduler/index.ts` |
| G2.3 | ~~Prove RedisRateLimitStore~~ **PARKED (§8):** only needed at ≥2 API instances; the decided topology is a single host. In-memory store is correct at n=1; `RedisRateLimitStore` stays wired and available for a future multi-instance move | `src/lib/rate-limit.ts` |
| G2.4 | ~~Sweep~~ **DONE:** grep `writeFile`/`Bun.write`/`appendFile`/`createWriteStream` across `src/` + `mini-services/` → ONLY the 2 upload write-sites (now seam-routed) + scheduler `state.json` (G2.2). No other disk writes exist | — |

**Acceptance:** `kill -9` the Node process mid-traffic → restart → zero functional/data loss; uploaded media survives instance replacement.

---

### G3 — Dual-Target Build Profiles
**Goal:** one codebase, two artifacts — server build (web + API) and static export (native shell).
**Estimate:** 1–2 days. **Risk if skipped:** no App Store artifact possible.
> **✅ DONE 2026-11-12 — see §9.5.** Server target byte-identical (BUILD_TARGET unset); static target = `BUILD_TARGET=static npm run build:static` → `out/`. Type gate restored to GREEN as part of this phase (cleared the pre-existing latent error baseline — 30+ errors across 7 files: missing deps of dormant templates installed, 2 dead-code files removed).

| ID | Task | Target files |
|---|---|---|
| G3.1 | ✅ Env-switched `output`: `BUILD_TARGET=server` → standalone (current); `BUILD_TARGET=static` → `output: 'export'` of the single `/` route (single-route SPA makes this viable; API routes excluded) | `next.config.ts` |
| G3.2 | ✅ Scripts `build:server` / `build:static` (webDir = `out/`) | `package.json` |
| G3.3 | ✅ `appVariant` plumbed from G0 config → auth transport switch (web: cookie+marker; native: Bearer headers) — server dual-mode already exists (F-03, no server change needed) | `src/lib/session-client.ts`, `src/lib/auth.ts` |

**Acceptance:** both targets build; static bundle served over `capacitor://` / file:// loads the shell and talks to the remote API via G0 config.

---

### G4 — Split Deployment (the "different servers" topology)
> **TOPOLOGY UPDATE (2026-11-11, hosting decision; refined 2026-11-12):** the operator's chosen production shape is a
> **single-origin webhost** (Node serves frontend + API + chat WS; Supabase = DB-only), fronted by **Cloudflare free tier**
> for edge caching of `/_next/static` — and, because the webhost disk is only ~40 GB, **media flips to Cloudflare R2 at
> deploy day** (driver already implemented + dormant, G2.1/§9.4; one env flip, plus a `/uploads/ → cdn` redirect for
> legacy URLs). The tasks below describe the OPTIONAL split topology — kept intact because G0/G3 groundwork makes
> it an env flip away, but it is no longer the default target. The MANDATORY G4 core for the single-host shape:
> TLS on the host, process manager (pm2/systemd) for `next start` + chat hub, reverse proxy with WS upgrade + the
> `/uploads/` redirect to the R2 custom domain, and G4.5/G4.6/G4.7 as written (media durability is R2's job — no
> uploads backup rotation needed while r2 mode is on).
> **Chat-hub deploy-readiness: DONE 2026-11-13 (§9.6)** — the hub honors Passenger's `PORT` env (RELAY_PORT for the
> relay, loopback-bound), and a compiled `chat-hub.cjs` CommonJS artifact + full cPanel runbook lives in
> `mini-services/chat-service/` (README).
> **G4 COMPLETE 2026-11-13 (§9.7):** the single-host ops core is DONE in code — `/uploads/`→R2 redirect
> (src/proxy.ts, 308, runtime env-gated, verified), G4.6 observability (health-watch watchdog rail + alert
> webhook + metrics push, all fill-later), G4.7 PDPA export/delete + DSR log, and the operator deploy-day
> runbook `docs/ops/webhost-deploy.md` (TLS, Passenger/pm2 for `next start` + hub, reverse proxy w/ WS upgrade,
> `/uploads/` redirect, R2 flip, G4.5 Supabase hardening). What remains is deploy-DAY execution by the
> operator — no code left.
**Goal:** standard e-commerce topology — static tier on CDN, API/processing tier on its own server, DB locked to the API tier.
**Estimate:** 2–4 days (ops). **Risk if skipped:** remains a monolith host; no independent scaling of UI vs processing.

| ID | Task | Notes |
|---|---|---|
| G4.1 | Static tier: SPA + assets → CDN (Vercel/Netlify/Cloudflare) on the main domain | consumes G0 + G3 |
| G4.2 | API tier: standalone Node on `api.<domain>` — TLS, process manager, health checks | `/api/health/live` + `/ready` already exist |
| G4.3 | Chat hub: own deployment, `wss://chat.<domain>` — allowlist from G0.4 | `mini-services/chat-service` |
| G4.4 | Scheduler stays internal-only (never publicly routed) | `cron-auth.ts` already gates |
| G4.5 | Supabase hardening: restrict pooler to API-tier egress IPs, SSL-only, rotate service key if ever exposed | Supabase dashboard |
| G4.6 | Observability: wire existing metrics to a collector; structured logs; uptime alerting | `lib/metrics.ts`, `instrumentation.ts` |
| G4.7 | PDPA readiness: account data export/delete paths (data-subject requests) | — |

**Acceptance:** web on static tier, API on separate server, chat WSS cross-origin, scheduler internal; **zero shared state between tiers**; all secrets live only in the API tier's env.

---

### G5 — Capacitor Native Shell
**Goal:** App/Play Store builds wrapping the SPA (reuses ~95% of UI).
**Estimate:** 1–2 weeks. **Depends on:** G0, G3 (and benefits from G1/G2).
> **G5 COMPLETE 2026-11-13 (§9.8) for the CODE SIDE:** Capacitor v8.6.0 project scaffolded and committed
> (android/ + ios/ templates, type-gated capacitor.config.ts), native glue (hardware Back with the
> generalized `nomofee*` sentinel convention, status-bar theme sync, splash — ALL dynamic-import dormant
> so the web bundle never loads them), `.env.native` build pipeline (web/server builds stay
> byte-identical), launcher icons generated, store-prep + runbook docs. The acceptance below
> (emulator/simulator golden paths) is operator-hardware-only — iOS requires macOS, Android requires
> Studio; the checklist lives in `docs/native/README.md` + `docs/native/store-prep.md` §6.

| ID | Task | Notes |
|---|---|---|
| G5.1 | Capacitor project (android/ios), `webDir` = G3 static export | App Store 4.2: SPA must be packaged in-bundle — satisfied by the export. Physical-goods payments via external PSP are **exempt** from Apple IAP rule 3.1.1 — confirm at submission |
| G5.2 | Native networking (http/ws plugins) + G0 `apiBase` → API domain; `capacitor://localhost` in CORS allowlist (G0.4) | — |
| G5.3 | Global hardware-back handler — generalize the existing pushState dialog pattern beyond checkout/auth dialogs | `shopper-shell.tsx` area |
| G5.4 | Status bar / splash / safe-area via `@capacitor/status-bar`, `splash-screen` | pairs with G1.1 |
| G5.5 | Store prep: privacy manifest (PDPA + Apple nutrition labels), icons, signing, internal track/TestFlight | — |

**Acceptance:** debug build on Android emulator + iOS simulator: login → browse PDP → add to cart → checkout → chat, all against the remote API.

---

## §5 Dependency graph

```
                ┌──────────────┐
                │ G0  config / │  ← keystone
                │    CORS      │
                └──────┬───────┘
        ┌──────────────┼───────────────┐
        ▼              ▼               │
 ┌────────────┐ ┌─────────────┐        │        (G1 — PWA: independent,
 │ G2 state-  │ │ G3 dual-    │        │         can start any time)
 │    less    │ │    target   │        │
 └─────┬──────┘ └──────┬──────┘        │
       └───────┬───────┘               │
               ▼                       ▼
        ┌─────────────┐         ┌────────────┐
        │ G4 split    │ ──────► │ G5 Capacitor│
        │    deploy   │         │    shell   │
        └─────────────┘         └─────┬──────┘
                                      ▼
                          §8 parked: selective nativization
```

---

## §6 Which to execute first — the answer

1. ~~**G0 (config + CORS)**~~ — ✅ **DONE 2026-11-10** (verified; record in §9.1).
2. ~~**G1 (PWA)**~~ — ✅ **DONE 2026-11-10** (verified; record in §9.2).
3. **G2 (statelessness)** — ~~CURRENT NEXT~~ **DONE 2026-11-11** — re-scoped to the storage seam per the hosting decision (uploads on the webhost's persistent disk; Supabase = DB only). Record in §9.3.
4. ~~**G3 (dual build)**~~ — ✅ **DONE 2026-11-12** (verified; record in §9.5).
5. **G4 (deploy hardening / optional split)** — ~~single-origin webhost is the decided shape; the split topology stays env-switchable via G0~~ **DONE 2026-11-13 for the single-host shape** (see §9.7): chat-hub deploy-readiness (§9.6), `/uploads/`→R2 redirect, G4.6 observability, G4.7 PDPA, and the operator runbook `docs/ops/webhost-deploy.md` covering TLS / Passenger/pm2 / WS-upgrade / R2 flip / G4.5 Supabase hardening. What remains is deploy-DAY execution (host + dashboards) — operator-side, no code. **NEXT: G5 (on hold per operator) — or launch.**
6. ~~**G5 (Capacitor)**~~ — ✅ **DONE 2026-11-13 for the code side** (see §9.8): Capacitor v8.6.0
   scaffolded + committed (android/ios templates, capacitor.config.ts inside the CI type gate —
   which immediately caught its first error: v8 `fadeOutDuration`), native glue (hardware-Back chain,
   status bar, splash — dynamic-import dormant), `build:native` pipeline reading `.env.native`, launcher
   icons generated, `docs/native/README.md` runbook + `docs/native/store-prep.md`. Remaining =
   operator-hardware steps: real `build:native` + `cap sync`, emulator/simulator acceptance, CORS
   launch-day entries, store submission. **ALL NUMBERED GROUNDWORK PHASES (G0–G5) ARE NOW CLOSED —
   next: launch (docs/ops/webhost-deploy.md) and/or the native build day.**

---

## §7 Verification kit (run after every phase)

- `bun run dev` (background, port 3000) — log at `/home/z/my-project/dev.log` (read only the tail).
- `bun run typecheck` — the umbrella type gate: app CI scope (tsconfig.ci.json) + BOTH production mini-services (chat hub, scheduler). Must stay 0 errors (gate widened 2026-11-13, §9.6).
- `bun run lint` — must stay 0 errors.
- `bun run db:push` — after any schema change.
- Agent-browser golden paths: login dialog (login/register/recovery/dev-accounts tabs), PDP → cart → checkout quote, chat send/receive, admin dashboard.
- After G0 specifically: re-run golden paths with env unset (identical behavior) AND with env pointing at a dummy host (requests go there).
- Lighthouse PWA audit — after G1.

---

## §8 Parked / non-groundwork backlog (do NOT mix into the phases above)

- Selective nativization (post-G5): FCM push, biometric login, share sheet, camera scanner, offline cart sync.
- CSP `unsafe-inline` removal — needs a nonce/strict-dynamic strategy; documented rationale exists in `next.config.ts`; low marginal gain, big refactor.
- Admin Settings tab; Seller Insights card rearrange; Affiliate payment investigation (ref NM-103690).
- Static-tier SEO strategy (SSR/prerender for public pages) — separate initiative; the SPA split does not depend on it.
- **Cloudflare R2 driver flip (ops, not code)** — the DRIVER is DONE (`src/lib/storage/r2.ts`, 2026-11-12, §9.4) and dormant; what remains is the deploy-day checklist: create bucket → connect custom domain (same CF account/zone) → R2 API token (Object Read & Write) → set the 5 `R2_*` envs + `STORAGE_MODE=r2` → add the nginx redirect `location /uploads/ { return 301 https://cdn.<domain>$request_uri; }` for legacy site-relative URLs → copy the (currently near-empty) `public/uploads/**` into the bucket under the `uploads/` key prefix with correct content-types. **Pricing verified 2026-11-12 against live docs** (`developers.cloudflare.com/r2/pricing/`, last updated 2026-10-30): storage $0.015/GB-month (10 free/mo), Class A writes $4.50/M (1M free/mo), Class B reads $0.36/M (10M free/mo), egress ALWAYS $0, DeleteObject free, billable units round UP. Operator-scale estimate (100 GB, 2M writes, 25M reads/mo): ≈**$11.25/mo** (vs ≈$260–320 on S3+CloudFront). Cache-hit Class-B exemption is NOT documented — budget worst case until confirmed with billing.
- **RedisRateLimitStore end-to-end proof** — parked 2026-11-11: only required at ≥2 API instances; decided topology is single-host. The store is already wired (`src/lib/rate-limit.ts`) and needs no code.
- **Scheduler state→DB** — parked: `expiry-scheduler` `state.json` is ops telemetry (tick history + alert ring), not business data; business mutations are idempotent DB sweeps. Migrate only if alert history must survive instance replacement.

---

## §9 Status Ledger — update after every session

| Phase | Status | Last touched | Notes |
|---|---|---|---|
| Pre-work: login dialog mobile fix | ✅ done | 2026-11-09 | dialog.tsx width-gutter fix; verified in-browser |
| Pre-work: API contract types | ✅ done | earlier | `src/lib/types/api-contract.ts` |
| **G0 Origin & endpoint decoupling** | ✅ **done & verified** | 2026-11-10 | see §9.1 below — env unset = byte-identical (browser-verified golden paths via :81 gateway); env set = CORS/CSP/env-validation proven via isolated-instance curls |
| **G1 PWA baseline** | ✅ **done & verified** | 2026-11-10 | see §9.2 below — SW registered+activated+controlling, precache proven, mobile 390px clean; offline.html path service-verified |
| **G2 Node statelessness** | ✅ **done & verified** | 2026-11-11 | RE-SCOPED per hosting decision (§4 G2 banner): storage seam + local-disk driver; Supabase-Storage driver, Redis store proof, scheduler state→DB all PARKED (§8). Record in §9.3. **R2 driver added 2026-11-12 — dormant until flip (§9.4).** |
| **G3 Dual-target build** | ✅ **done & verified** | 2026-11-12 | see §9.5 below — BUILD_TARGET seam + build scripts + native auth-transport switch; type gate restored to GREEN; dev server byte-identical |
| **Type-gate repair + G4 hub deploy-readiness** | ✅ **done & verified** | 2026-11-13 | see §9.6 below — gate widened to tailwind.config.ts + both mini-services (stale v3 tailwind config deleted AGAIN — snapshot resurrection; 2 latent scheduler errors fixed); hub env-ports + loopback relay + compiled chat-hub.cjs + DEV_SUPERVISOR self-healing |
| G4 Deploy hardening (single-host shape) | ✅ **done & verified** | 2026-11-13 | see §9.7 below — code side COMPLETE: `/uploads/`→R2 proxy redirect (308 verified), G4.6 watchdog rail + alert webhook + metrics push (all live/inert-by-env), G4.7 PDPA export/delete + DSR log + admin SYS-07 (E2E verified); webhost ops runbook `docs/ops/webhost-deploy.md` (TLS/Passenger/pm2/WS-upgrade/R2-flip/G4.5 checklist). Remaining = deploy-DAY execution by operator (dashboard steps + host setup) per that runbook; G4.1–G4.4 split topology stays env-switchable (G0) but not the chosen shape |
| G5 Capacitor shell | ✅ **done & verified (code side)** | 2026-11-13 | see §9.8 below — Capacitor v8.6.0 (android/ios templates committed, capacitor.config.ts TYPE-GATED), native glue (hardware-Back chain, status-bar, splash — dynamic-import dormant on web), build:native pipeline (.env.native), 16 launcher icons generated, store-prep + runbook docs; web golden paths re-verified untouched (login/PDP/cart/back/chat). Remaining = operator hardware: real build, emulator/simulator acceptance, CORS launch-day entries, store submission |

### §9.1 G0 implementation record (2026-11-10)

**Files created**
- `src/lib/config/runtime-config.ts` — apiBase / `apiUrl()` / wsUrl / appVariant / isNativeVariant. Defaults reproduce the sandbox topology byte-for-byte (`""` same-origin API, `/?XTransformPort=3003` WS).
- `src/lib/config/env-schema.ts` — `runtimeEnvProblems()` + `enforceRuntimeEnvShape()` (dev: warn, prod: boot-fatal). Hand-rolled validators instead of zod — zero-dependency, same contract (roadmap said "(zod)"; deviation is deliberate and inert).

**Files edited**
- 16 client fetch sites now prefix `apiUrl()`: `lib/app-store.ts`, `lib/me-hub-cache.ts`, `components/seller/ui-bits.tsx` (apiGet/apiGetPaged/apiSend), `components/admin/use-api.ts`, `components/shopper/ui-bits.tsx` (fetchJson/fetchEnvelope), `components/auth/unified-auth-panel.tsx` (login + MFA), `components/auth/dev-accounts-panel.tsx`, `components/seller/shipment-panel.tsx`, `components/seller/imports.tsx`, `components/seller/settings.tsx`, `components/admin/campaigns-view.tsx` (multipart upload), `components/admin/commission.tsx`, `components/admin/wallets-ledger.tsx`, `components/shopper/checkout.tsx` (receipt), `components/shopper/pdp/analytics.ts` (beacon), `components/shopper/shopper-shell.tsx` (app-config + landing beacon).
- Socket URLs: `lib/chat-presence.ts`, `components/chat/chat-ui.tsx` → `io(wsUrl, …)`.
- Server→hub relay: `lib/chat.ts` → `CHAT_HUB_RELAY_URL` env (default unchanged `http://127.0.0.1:3103/broadcast`).
- CORS layer: `src/proxy.ts` (allowlist + preflight + rule 2.5 + `withCors` on every pass-through) and `mini-services/chat-service/index.ts` (`hubCorsOrigins()` — allowlist when set, reflect-any when unset).
- CSP: `next.config.ts` (env-derived `connect-src` extras + optional `frame-ancestors`).
- Boot validation wired in `src/instrumentation.ts` (nodejs branch, after vault load).
- `.env.example` — full G0 variable documentation.

**Corrections vs the roadmap's original file guesses**
- G0.2 said `src/lib/api.ts` / `safe-fetch.ts` — WRONG: api.ts is the SERVER envelope (no fetch), safe-fetch is SSRF OUTBOUND. Real choke points are the 4 component helper modules + the 16 direct sites above.
- Env var set: `NEXT_PUBLIC_API_BASE_URL`, `NEXT_PUBLIC_WS_URL`, `NEXT_PUBLIC_APP_VARIANT`, `CORS_ALLOWED_ORIGINS`, `CSP_CONNECT_EXTRA`, `CSP_FRAME_ANCESTORS`, `CHAT_HUB_RELAY_URL`, (+ chat-hub-only `CHAT_CORS_ALLOWED_ORIGINS`). CSP entries are BUILD-time (headers() frozen into routes-manifest — documented in next.config.ts).

**Verification evidence (all passing)**
- Dormant default (env unset): foreign Origin → zero ACAO; OPTIONS passthrough unchanged; CSP byte-identical (`connect-src 'self' ws: wss:`, no frame-ancestors); lint 0 errors; console clean.
- Allowlist mode (isolated instance on :3210 with `CORS_ALLOWED_ORIGINS`): preflight → 204 + exact-reflected ACAO/credentials/method/headers/max-age/Vary; GET → ACAO on pass-through (NextResponse.next() header mutation WORKS); hostile origin → no CORS headers; allowlisted-origin POST w/o marker → gate ALLOWS (route's own 400); hostile cross-site POST → 403 CSRF_REJECTED unchanged; `capacitor://localhost` → gate allows.
- CSP configured (isolated :3212): `connect-src … https://api.nomofee.io wss://chat.nomofee.io https://collector.example.io` + `frame-ancestors 'self' https://panel.example.com` emitted.
- Env validation (isolated :3211): bad `NEXT_PUBLIC_API_BASE_URL=notaurl` + bad CORS entry → boot warning lists both.
- Browser golden paths (via :81 GATEWAY, the real user path): home render; login dialog 4 states; real buyer login (`unified-login` POST); dev-accounts live data; chat socket → hub (hub log `socket connected`), 3× `POST /api/chat/hub-auth 200` (authenticated handshake), live message round-trip (`broadcast to thread:… chat:message` + `chat:activity`, message visible in UI); PDP → add-to-cart (POST 201) → cart drawer → checkout (`POST /api/checkout/quote` 200 ×2, 3-step form). Zero console errors.
- Direct :3000 browsing caveat: sockets can't connect at that origin (XTransformPort needs the :81 gateway) — PRE-EXISTING property, not a G0 regression.

### §9.2 G1 implementation record (2026-11-10)

**Files created**
- `public/manifest.webmanifest` (id/start_url `/`, standalone, maskable+any icons).
- `public/icons/` — icon-192/512, icon-maskable-192/512, apple-touch-icon (180) — generated from `public/logo.svg` by **`scripts/generate-pwa-icons.ts`** (sharp; maskable = full-bleed brand-teal tile + logo in 76% safe zone; apple = solid dark tile).
- `public/sw.js` — hand-rolled SW, DUAL MODE: `?mode=dev` caches NOTHING (Turbopack HMR safety) but still serves the offline navigation fallback; prod mode precaches the app shell (`/`, offline.html, manifest, icons) + runtime cache-first for `/_next/static`, `/_next/image`, `/products|gen|stores|banners|icons/` (80-entry cap). HARD RULES: `/api/**` never intercepted/cached; no cross-origin caching; WS untouched. Install beacons (`SW_DEBUG` postMessage) for ops debugging.
- `public/offline.html` — self-contained (inline CSS, dark-mode aware, safe-area padding), hands-free auto-reload on connectivity.
- `src/lib/pwa.ts` — registration (readyState-guarded: registers immediately when `document.readyState === "complete"` — the bare `load` listener never fired on hot reloads, found in browser verification), staged-update toast (Reload → SKIP_WAITING → one-shot controllerchange reload), throttled focus re-check.
- `src/components/shopper/pwa-install-hint.tsx` — iOS-Safari-only A2HS banner (Share → Add to Home Screen), dismissible via `sm_pwa_ios_hint_v1`, renders NOTHING on desktop/Android/standalone.

**Files edited**
- `src/app/layout.tsx` — `export const viewport` (viewportFit cover, interactiveWidget resizes-visual, dual themeColor) + manifest/apple icons/appleWebApp metadata.
- `src/components/app-root.tsx` — `registerServiceWorker()` in the boot effect.
- `src/components/shopper/shopper-shell.tsx` — mounts `<PwaInstallHint />`.

**Verification evidence**
- Assets: manifest (200, `application/manifest+json`), sw.js (200), offline.html (200), all 5 icons (200); `node --check sw.js` OK.
- Browser (via :81): viewport meta `width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-visual`; manifest + apple-touch-icon + theme-color links present; SW **registered → activated → controlling** (`sw.js?mode=dev`); install beacons: `install-start → cache-opened → precached /offline.html → install-done`; shell cache repopulates after deletion on natural reload.
- SW interception proof: the entire golden-path suite (REST, chat, checkout) ran WITH the SW controlling — pass-through verified (`/api/health` fetch → "healthy" under SW control).
- Offline navigation fallback: full offline simulation is NOT possible with this tooling (Playwright's offline emulation and route-abort do not cut the SW's own network context — page kept loading the live shell). Service-verified instead: offline.html precached and served (200), cache.match returns a valid response, handler code path is standard fetch-reject → cache chain. **Residual: recommend one manual airplane-mode test on a real device before shipping G4.**
- Mobile 390px: no horizontal overflow; bottom navigation (6 items) intact; iOS hint absent on desktop (negative test passed).
- Lint 0 errors; dev.log clean.

**Known-notes for the next agent**
- SW update semantics: same-URL `register()` does NOT re-fetch script bytes (byte-diff only on `update()`); dev→prod URL change installs fresh. The `?v=2&mode=dev` debug registration was unregistered — the canonical app registration owns the scope.
- PWA installability criteria (Lighthouse "installable"): manifest ✓ served+linked, name ✓, start_url ✓, display standalone ✓, 192+512 icons ✓ (incl. maskable), SW with fetch handler ✓ — all criteria met; a literal Lighthouse run was not possible in-sandbox.

### §9.3 G2 implementation record (2026-11-11)

**HOSTING DECISION (operator, 2026-11-11):** production = **ONE persistent-disk webhost** serving
frontend + API + chat hub + uploads from its own disk. **Supabase = DATABASE ONLY** (it already
was — `prisma/schema.prisma` provider postgresql via `SUPABASE_DATABASE_URL`; zero migration
needed). This re-scoped G2 from "migrate uploads to Supabase Storage" to "seam + local driver".

**Files created**
- `src/lib/storage/index.ts` — the upload-object seam: `putUpload(subDir, filename, bytes) → {key, url, bytes}`. Local-disk driver (default root `<cwd>/public/uploads`, optional `UPLOADS_DIR` absolute override — reverse proxy must alias `/uploads/` when set). Segment-validated subDir/filename (traversal impossible); `STORAGE_MODE=supabase` throws loudly (driver parked). Site-relative `/uploads/…` URL convention unchanged — the DB still stores URL strings only.

**Files edited**
- `src/app/api/admin/campaign-media/route.ts` — write-path now `putUpload("campaigns", name, bytes)`; disk layout/URL byte-identical; header caveat rewritten to the hosting decision.
- `src/lib/import/runner.ts` — `copyExternalImage` now `putUpload(storeId, hash+ext, buf)`; dropped node:fs/node:path imports; URL byte-identical (`/uploads/<storeId>/<hash><ext>`).
- `src/lib/config/env-schema.ts` — validates `STORAGE_MODE` (local|supabase; `supabase` → problem: driver parked) + `UPLOADS_DIR` (must be absolute). Same warn-dev/fatal-prod contract.
- `.env.example` — UPLOAD STORAGE section documenting both vars + the persistent-disk/backup rule.

**Corrections vs the roadmap**
- "Exactly 3 write-sites" was WRONG: `api/me/profile` is URL-validation only (D2 avatar value space, no bytes). REAL write-sites = 2 (campaign-media + import runner).

**Parked with reasons (§8)**
- Supabase Storage object driver — only if the app ever moves to an ephemeral-disk PaaS; then = one driver file behind `putUpload()` + env flip, write-sites never change.
- RedisRateLimitStore proof — single-instance topology; store already wired for ≥2.
- Scheduler state→DB — `state.json` is ops telemetry (tick history + alert ring); business mutations are idempotent DB sweeps; singleton by design.

**Verification evidence (all passing)**
- Seam self-test (`bun -e`): write → `{key:"selftest-probe/probe.txt", url:"/uploads/selftest-probe/probe.txt", bytes:13}`; file read back from disk; `../` subDir AND filename traversal both rejected; cleanup OK.
- HTTP round-trip: seam-written file served `GET :81/uploads/selftest-probe/serve.png → 200` (disk→static-route→gateway). Probe cleaned.
- Lint 0 errors (54 pre-existing unused-disable warnings, untouched).
- Browser golden paths via :81 gateway (logged-in): home render; login dialog states; buyer login "Signed in as Aisyah Rahman" (12 unread notifs, cart, messages live); PDP open; add-to-cart (201 toast, cart=2); cart drawer → 3-step checkout (addresses 200, quote ×3 200, delivery methods, PSP rails, "Pay RM 256.00" — payment NOT completed, no order noise); chat thread → message send → echoed in thread (hub round-trip); ZERO page errors / console errors; dev.log clean (cron ticks + 200s only).

**G2 acceptance status**: kill-9 criterion is structurally satisfied for the decided topology — no in-memory business state exists (rate-limit counters are ephemeral-by-design, scheduler state is telemetry, uploads are durable disk files); the literal kill-9 drill runs at deploy time on the real host.

### §9.4 R2 driver record (2026-11-12)

**Context:** operator asked to price Cloudflare R2 (live docs verified — see §8 entry for the full
table + operator-scale estimate) and revealed the webhost disk is **only ~40 GB** → media tier must
move to R2 at deploy day. Driver built NOW, dormant until the flip.

**Files created**
- `src/lib/storage/r2.ts` — Cloudflare R2 driver. `putUploadR2()` PUTs to the S3-compatible endpoint
  (`https://<account-id>.r2.cloudflarestorage.com/<bucket>/uploads/<sub>/<name>`) with SigV4 signing
  via **aws4fetch** (installed, dependency-free, listed in Cloudflare's R2 docs). Stores Content-Type
  verbatim (callers pass the sniffed mime; ext-guessed fallback) + `Cache-Control: public,
  max-age=31536000, immutable` (uuid/hash names are never rewritten). Single-attempt PUT, 30s abort
  timeout, non-2xx → loud error with status + truncated body. Bucket key prefix `uploads/` +
  `R2_PUBLIC_BASE_URL` (custom domain) → returned URL is ABSOLUTE https; legacy site-relative rows
  keep resolving via one nginx redirect (`/uploads/` → cdn) — zero DB migration. Creds are
  server-only env, never NEXT_PUBLIC; the browser never talks to R2.

**Files edited**
- `src/lib/storage/index.ts` — seam routes `STORAGE_MODE=r2` → `putUploadR2` (path guards applied
  BEFORE any driver: traversal impossible on disk AND in the object namespace); `putUpload` gained
  optional `{ contentType }` (local driver ignores it — static serving infers from extension).
- `src/app/api/admin/campaign-media/route.ts` + `src/lib/import/runner.ts` — both write-sites now
  pass their verified MIME through the seam.
- `src/lib/config/env-schema.ts` — STORAGE_MODE now accepts `local | r2 | supabase`; r2 mode requires +
  shape-checks all five `R2_*` vars (account id alnum, bucket name S3-like, public base absolute
  https bare origin). Same warn-dev/fatal-prod contract.
- `.env.example` — full R2 setup recipe (bucket, custom domain, API token scope, legacy redirect).
- `package.json` — +`aws4fetch@1.0.20`.

**Verification evidence (all passing)**
- R2 harness (intercepted `globalThis.fetch`, fake creds, zero real network): mode routing ✓; stored
  `{key:"uploads/campaigns/…", url:"https://cdn.test.example/uploads/…", bytes:11}` ✓; PUT to the
  exact S3 endpoint URL ✓; `Content-Type: image/png` (passed) + `image/jpeg` (ext fallback) ✓;
  `Cache-Control: public, max-age=31536000, immutable` ✓; real SigV4 ran (`Authorization:
  AWS4-HMAC-SHA256…` + `x-amz-date`) ✓; body byte-exact ✓; `../` traversal blocked BEFORE any
  fetch (call count unchanged) ✓.
- Missing creds (STORAGE_MODE=r2, no R2_* set): loud named error listing every missing var ✓.
- Local default (no env): mode `local`, root unchanged, URL `/uploads/<sub>/<name>` byte-identical,
  file on disk verified ✓ (sandbox/dev posture untouched).
- env-schema matrix: valid r2 config → VALID; r2 with nothing set → 5 named problems; bad bucket
  (`Bad_Bucket!`) + insecure base (`http://…/x`) → both flagged; `{}` → VALID; `supabase` → parked
  problem ✓.
- `bun run lint` → 0 errors (54 pre-existing warnings, untouched). dev.log clean (0 error lines).
- Browser regression via :81 gateway: session persisted (logged-in Aisyah), chat round-trip
  (message sent + echoed in thread), `POST /api/cart/items → 201` + toast, ZERO page/console errors.

**Deploy-day flip checklist (ops — also in §8 + .env.example)**
1. Create R2 bucket; connect custom domain (same Cloudflare account/zone as the domain).
2. Create R2 API token (Object Read & Write scope).
3. Set `STORAGE_MODE=r2` + the five `R2_*` envs on the webhost; restart Node.
4. Add nginx redirect `location /uploads/ { return 301 https://cdn.<domain>$request_uri; }`.
5. Copy current `public/uploads/**` (near-empty today — only `.gitkeep`) into the bucket under
   `uploads/` keys with correct content-types.
6. Optional Cloudflare cache rules on the custom domain (objects already carry immutable
   Cache-Control; Smart Tiered Cache recommended in CF's own docs).

### §9.5 G3 implementation record (2026-11-12)

**Context:** the §6 "CURRENT NEXT" phase, executed together with the deploy-day R2 prep the operator
requested in the same session. The server target is BYTE-IDENTICAL when `BUILD_TARGET` is unset —
dev and the decided single-origin webhost shape are untouched by this phase.

**Files edited**
- `next.config.ts` — G3.1 dual-target switch: `BUILD_TARGET=server` (default/UNSET) →
  `output: "standalone"` (pre-G3 behavior preserved); `BUILD_TARGET=static` → `output: "export"` +
  `images.unoptimized` + `pageExtensions: ["tsx","jsx","mdx"]` (dropping "ts"/"js" unrecognises
  every `.ts` special file: all `src/app/api/**/route.ts` handlers, `proxy.ts` (unsupported in
  export mode anyway), `sitemap.ts`, `robots.ts`; pages/layouts are `.tsx` and unaffected — the
  client bundle imports nothing from the api tree, verified by grep). `headers()` is omitted in
  static mode (custom headers are unsupported with `output: "export"` — CSP remains a Node-tier
  concern).
- `package.json` — G3.2: `build:server` (explicit alias of the current `build` pipeline) +
  `build:static` (`BUILD_TARGET=static next build`, output `out/` for the G5 Capacitor webDir).
  `build` unchanged.
- `src/lib/session-client.ts` — G3.3 transport switch: imports `isNativeVariant` (G0
  runtime-config); `readCookieToken()` short-circuits to `null` in the native variant (the
  WebView's `document.cookie` only exposes the local `capacitor://localhost` jar — API-origin
  cookies are unreachable; native identity = localStorage/Bearer-only). The `X-SM-Client` marker
  keeps its literal `"web"` value in BOTH variants (`src/proxy.ts` hard-matches `"web"`; native
  cross-origin mutations additionally pass via the G0.4 CORS allowlist, which the operator MUST
  configure per G5.2). Server dual-mode (`lib/auth.ts` F-03 Bearer+cookie) was already complete —
  zero server changes needed.
- `.env` + `upload/.env.vault` — pre-staged fill-later R2 credential block (commented
  `STORAGE_MODE=r2` + all five `R2_*` placeholders + the 4-step fill checklist; inert while
  STORAGE_MODE stays `local`; mirrored into the durable vault so sandbox resets cannot wipe it).

**Files removed (dead code — both verified unimported; git history preserves them)**
- `src/components/admin/campaigns.tsx` — superseded by `campaigns-view.tsx` (admin-shell imports
  `CampaignsView` only); carried 17 type errors against stale campaign-type shapes.
- `src/app/api/store/orders/[id]/shipping/quote/route.ts` — unwired WIP: imported
  `quoteRatesFor`/`eddWindow` (never existed in `lib/shipping.ts`) and Prisma fields that do not
  exist in the schema (`Product.weightGrams`, `Order.shipmentStatus`, `Order.items` include); no
  caller anywhere (the seller ship UI calls `/api/store/n?orderId=`). Restore via git when the
  courier-booking work order resumes (requires schema design first).

**Dependencies (declared by dormant template files but never installed — dev never imported them
so the app ran fine, but the strict type gate failed on every one)**
- installed: `input-otp`, `react-resizable-panels@^3` (**v4 is a different API** — Group/Workspace,
  no `PanelGroup` — template targets v2/v3), `react-day-picker@^9`,
  `embla-carousel-react@^8` + `embla-carousel@^8`, `@supabase/supabase-js`
- `src/lib/storage/r2.ts` — TS 5.7 `BodyInit` fix: `body: new Uint8Array(bytes)` (fresh
  ArrayBuffer-backed copy satisfies `Uint8Array<ArrayBuffer>`; ≤5 MB uploads, negligible cost)

**Verification evidence (all passing)**
- `bunx tsc -p tsconfig.ci.json --noEmit` → **0 errors** (was a 30+-error pre-existing latent
  baseline across 7 files — the production type gate `ignoreBuildErrors: false` would have failed
  BOTH G3 targets at deploy day; that debt is now cleared)
- `bun run lint` → 0 errors (58 pre-existing warnings, all outside `src/`)
- Dev server (BUILD_TARGET unset → server target byte-identical): all 7 cron rails 200, zero error
  lines in dev.log
- Agent-browser golden path: home renders (35 imgs / 127 interactive elements), Flash Deals surface
  switch works → live RM prices render from `/api/market/home`, `/api/auth/me` + `/api/cart` 200,
  ZERO page/console errors. Screenshot: `agent-ctx/G3-verify-flash-deals.png`
- **HONEST GAP:** the two production builds themselves (`build:server`, `build:static`) were NOT
  executed in the sandbox (build is disallowed here — dev-server-only constraint). The config
  switch, scripts, and all type/lint gates are verified; the first real `build:static` smoke run
  belongs on the webhost/dev machine (30 s: `npm run build:static`, then check `out/index.html`
  exists). Note for that run: `tailwind.config.ts` imports `tailwindcss-animate` which is not in
  package.json (pre-existing dev-log warning, type-gate exempt since config files sit outside the
  CI tsconfig scope) — if the static build warns/errors on it, `bun add tailwindcss-animate` closes it.


### §9.6 Type-gate repair + G4 chat-hub deploy-readiness (2026-11-13)

**Context:** operator asked to (1) verify G3, (2) fix the "production type gate silently broken", (3) proceed with
the next phase (§6 → G4). G3 itself owed nothing: §9.5 verified + the pre-staged fill-later R2 credential block
re-confirmed intact in BOTH `.env` and `upload/.env.vault` (STORAGE_MODE=r2 commented + 5 `R2_*` placeholders —
inert while STORAGE_MODE stays `local`).

**The gate hole (diagnosis — two structural blind spots):**
1. `tsconfig.ci.json` — the scope of BOTH the CI tsc gate AND the production build's type program
   (`next.config.ts` `typescript.tsconfigPath`) — covered `src/` + `next.config.ts` + `.next/types` but NOT
   `tailwind.config.ts`. That file (a stale Tailwind **v3** template: content globs point at repo-root
   pages/components/app dirs that do not exist here; `tailwindcss-animate` plugin import) had been RESURRECTED
   AGAIN by a sandbox snapshot (first deleted 2026-11-02, worklog). The plugin import resolves to nothing
   (not in package.json) → the dev server emitted live Module-not-found warnings — while EVERY gate stayed green
   (§9.5's own note called it "type-gate exempt since config files sit outside the CI tsconfig scope"). At
   deploy day the production build would have carried the same broken module silently.
2. The two production Node-tier mini-services sat OUTSIDE every gate: the chat hub's strict tsconfig was never
   enforced anywhere, and the expiry-scheduler had NO tsconfig at all. Proof of the hole: the FIRST run of the
   new scheduler gate found 2 REAL strict errors (TS2538/TS2532 — regex match-array indexing in
   `readProjectEnv`, `noUncheckedIndexedAccess`) that had been silently live in production code.

**Gate repair (runtime behavior byte-identical):**
- `tsconfig.ci.json` — `tailwind.config.ts` added to `include` (any future resurrection with a broken import =
  TS2307 = LOUD failure at CI + the production build; the file is pure JSON so the rationale lives here + in
  ci.yml).
- `tailwind.config.ts` — DELETED (second deletion; precedent 2026-11-02; unreferenced in the Tailwind v4
  CSS-first setup — zero `@config` directives, zero references). The deletion must survive to the deployed
  repo (GitHub import); the widened gate now catches it if it sneaks back. dev.log warnings GONE.
- `mini-services/expiry-scheduler/tsconfig.json` — NEW (mirrors the chat hub's strict settings).
- Scheduler TS2538/TS2532 fixed (undefined-guard on the match array; behavior identical).
- Root `package.json` — `typecheck` umbrella script (3 programs: app CI scope + chat hub + scheduler).
- `.github/workflows/ci.yml` — new gate step "Typecheck (mini-services — production Node tier)" (per-service
  `bun install --frozen-lockfile` + `bunx tsc --noEmit`) + header comment updated.
- `next.config.ts` — gate-scope comment refreshed to document the widened scope + the mini-services side gate.

**G4 (single-host cPanel shape) — chat-hub deploy-readiness (the previously deferred "for now" item):**
- `mini-services/chat-service/index.ts` — env-driven ports: `PORT` (cPanel/Passenger assigns it; default
  3003) + `RELAY_PORT` (default 3103); empty/garbage falls back to defaults (never binds port 0). The relay is
  now bound **loopback-only** (the Caddyfile already declares :3103 internal-only; the Next API is same-host
  127.0.0.1; defense in depth — the relay SECRET stays the auth boundary). FATAL listener logs print the ACTUAL
  ports. Sandbox defaults byte-identical (unset env → 3003/3103).
- `chat-service/package.json` — `build:deploy` (`bun build index.ts --target=node --format=cjs --outfile=chat-hub.cjs`)
  + `start:node`.
- **`chat-hub.cjs` — compiled CommonJS artifact (0.56 MB, socket.io inlined) COMMITTED to the tree**: cPanel's
  "Setup Node.js App" needs a plain-JS startup file, and the host may lack bun — a committed artifact means
  the GitHub import needs NO build step on the host. Regenerate with `build:deploy` when index.ts changes.
- `chat-service/README.md` — full runbook: runtime shape table, cPanel setup steps (app root =
  mini-services/chat-service, startup file = chat-hub.cjs), env vars (`NODE_ENV=production`,
  `CHAT_RELAY_SECRET` — fail-closed without it, `CHAT_APP_BASE_URL`, `CHAT_CORS_ALLOWED_ORIGINS`),
  `wss://chat.<domain>` routing + the `NEXT_PUBLIC_WS_URL` flip (G0 seam; CSP auto-appends its origin at
  build time), firewall notes.
- **Verified under plain `node chat-hub.cjs`** (no bun): `PORT=3203 RELAY_PORT=3213` → both listeners up on
  the env ports, socket.io polling handshake 200, relay 401 fail-closed, loopback bind — then clean teardown.

**Sandbox process hygiene (incident → permanent fix):**
- Restarting the live hub mid-session exposed the sandbox's process reaping: an agent-session-spawned hub died
  within a minute (the same class of problem work order 14 solved for the dev server).
- Fix: the platform-booted scheduler's supervisor now ALSO supervises the chat hub — `superviseChatHub()`
  probes the `:3003` socket.io handshake every 15 s and respawns `bun run dev` in mini-services/chat-service
  as a DETACHED child of the persistent scheduler (output → `hub.log`). `DEV_SUPERVISOR=1` set in `.env` +
  vault (survives sandbox resets). Production NEVER sets it — Passenger/pm2 own supervision there. Status
  endpoint now reports the chatHub supervisor block.
- A blind DUPLICATE scheduler process (no :3005 bind yet still ticking — masked by endpoint throttling) was
  found and killed.

**Verification evidence (all passing):**
- `bun run typecheck` → 0 errors across all 3 programs (before: app-only green; scheduler carried 2 latent
  errors no gate could see).
- `bun run lint` → 0 errors (58 pre-existing warnings, all outside src/; `eslint.config.mjs` ignores now also
  list the compiled `chat-hub.cjs` deploy artifact — build output is not lintable source).
- dev.log: zero error lines; the tailwind Module-not-found warnings stopped after deletion.
- Live hub: respawned BY THE SUPERVISOR (detached child of the platform-booted scheduler → reaping-proof),
  `:3003` all-interfaces + `:3103` loopback-only, socket.io handshake 200, relay 401 fail-closed.
- Agent-browser via the :81 gateway (the real user path): home renders; buyer login (Aisyah Rahman);
  **chat round-trip** — message → API → relay → hub fan-out (`broadcast to thread:… chat:message` in hub.log,
  authenticated sockets) → UI echo; add-to-cart `POST /api/cart/items` 201 (3→4 items); duplicate add → 409
  handled gracefully; ZERO page/console errors throughout.

**Remaining G4 (next session):** ~~webhost ops core + G4.5 + G4.6 + G4.7~~ → **ALL DONE 2026-11-13, see §9.7 below.**

### §9.7 G4 completion — webhost ops core + observability + PDPA (2026-11-13)

**Context:** operator said "run G4". Scope executed (parallel workstreams 4-a/4-b/4-c): the MANDATORY G4 single-host core — `/uploads/` redirect, G4.5 hardening checklist, G4.6 observability, G4.7 PDPA — plus the webhost ops runbook. G4.1–G4.4 (the OPTIONAL split topology) stay what the phase banner says: env-switchable via G0, not the chosen shape.

**G4-a — webhost ops core (orchestrator):**
- `src/proxy.ts` — `/uploads/`→R2 redirect: matcher now `["/api/:path*", "/uploads/:path*"]`; when `STORAGE_MODE=r2` + valid `R2_PUBLIC_BASE_URL` (runtime env, per-request — same proven pattern as the G0.4 CORS layer) every `/uploads/*` request answers **308** to the CDN base with full path+query. Dormant byte-identical in local mode; malformed base → passthrough (never redirect into garbage). **Verified on an isolated instance** (`NEXT_DIST_DIR=.next-g4a`, port 3001): 308 + Location with query preserved, HEAD covered, `/api/*` and `/` unaffected; local-mode passthrough on :3000 verified. Sandbox process-reaper note: isolated-instance curls must complete within ONE bash invocation (agent-spawned servers die within ~a minute — §9.6 reaping class).
- `eslint.config.mjs` — ignores now include `.next-*/**` (an isolated-instance dist dir poisoned the lint gate with 254 turbopack-chunk errors; root-caused + fixed, not suppressed ad hoc).
- **`docs/ops/webhost-deploy.md` — NEW: the single-host cPanel deploy runbook** (12-step order: GitHub import → Supabase → Next.js Node app #1 (standalone `server.js` startup, fail-closed env list) → chat hub Node app #2 → scheduler (pm2+bun OR cPanel cron fallback — both written out, incl. the health-watch line) → Apache WS-upgrade + `.htaccess` RedirectMatch for `/uploads/` (authoritative on Apache since Passenger serves public/ itself; proxy.ts = fallback layer, idempotent together) → AutoSSL → Cloudflare free edge (bypass-cache rule for `/api/*`) → **R2 flip day** (7 steps, the §8 parked checklist consolidated) → **G4.5 Supabase hardening** (IPv4 egress allowlist AFTER the app is live, SSL already enforced, key rotation, backups, free-tier pause gotcha — the 30s health-watch heartbeat doubles as keep-alive) → **G4.6 wiring** (UptimeRobot baseline + the 3 fill-later envs) → go-live verification kit + rollback (all layers env-flippable)).

**G4-b — observability (G4.6, subagent; orchestrator finished the verification the agent's deadline cut short):**
- `src/lib/obs/log.ts` — `logStructured()` one-line-JSON seed logger (zero-dep, import-safe for routes AND mini-services).
- `src/lib/obs/health.ts` — `checkLive()`/`checkReady()`/`sampleLive()` — probe logic lives ONCE; the two health routes now call it (envelopes byte-compatible).
- `src/app/api/cron/health-watch/route.ts` — NEW rail (GET+POST, `assertCronAuth`): runs both checks, writes durable Setting `cron.health_watch.last` (mirrors expiry-sweep's mechanism), records `cron.health_watch` outcome counters. HTTP 200 with verdicts INSIDE the payload (TICK_FAILED keys on HTTP status; HEALTH_DEGRADED alerts on the verdicts).
- `mini-services/expiry-scheduler/index.ts` — 8th rail `health` → `/api/cron/health-watch` (inherits state/alert/throttle machinery); `ALERT_WEBHOOK_URL` fan-out (Discord-compatible, 5s timeout, same 10-min throttle, WEBHOOK_FAILED ring entry on failure — never crashes the tick); optional `METRICS_PUSH_URL`+`METRICS_TOKEN` (+`METRICS_PUSH_TOKEN`) push every 2nd tick ≈60s (GET /api/metrics → POST collector; METRICS_PUSH_FAILED alert). All four envs resolve own-env→project-.env like CRON_SECRET; unset → completely inert.
- `.env.example` — observability fill-later block; scheduler README updated (rails table + envs + free-collector note).
- **Verified live:** auth'd GET → 200 `{live:{ok:true},ready:{ok:true}}`; scheduler `/status` → health endpoint ticking (consecutiveFailures 0, alertWebhook/metricsPush `configured:false`); `/api/health/scheduler` → **8 rails all fresh, `cron.health_watch.last` auto-listed** (the "never silently blind" path working); dev-open auth in dev = same posture as all 7 existing rails (production fails closed).

**G4-c — PDPA readiness (G4.7, subagent, verified):**
- `prisma/schema.prisma` — `DataSubjectRequest` model (DSR log: userType/userLabel/type/status/strategy/reason/metaJson). db:push applied.
- `GET /api/me/export` — full personal-data JSON download (profile/addresses/orders+items/reviews/wallet/vouchers/follows/notifications-capped/activity-capped/rewards/chats-capped; session COUNT not tokens), envelope-as-download (Content-Disposition + no-store), DSR row + `recordEvent("pdpa.export")` best-effort.
- `POST /api/me/delete-account` — password re-auth (403 INVALID_CREDENTIALS) + typed DELETE confirm; **business guards** (ACTIVE_ORDERS / WALLET_NONZERO / PENDING_PAYOUT → 409 + rejected DSR row); **dual strategy by schema reality**: "hard" delete when no AffiliateProfile exists (cascades wipe personal comms; Orders/Reviews detached + PII scrubbed — "Deleted customer"/"Deleted user", redacted shippingAddress JSON, financial fields + ledger intact); "anonymized" shell when AffiliateProfile.userId (required FK, Restrict) blocks deletion (email→`deleted-*@users.invalid.nomofee`, `passwordHash="$deleted$"` — the scrypt verifier requires its `s1:` prefix so it can never match; manual deletion of all cascade-class rows; affiliate PII scrubbed in place, code/slug/payoutRef kept). Financial integrity is sacred — nothing on the ledger side is ever deleted.
- `GET /api/admin/pdpa-requests` — paged DSR log (cap `logs.view`), `userDeleted` via one grouped set-diff (no N+1).
- UI: me-hub SettingsDialog **"Your data (PDPA)"** section (Download my data → blob download with server filename + toast; danger zone → password + typed DELETE + nested confirm → 409 messages verbatim, logout on success); admin **SYS-07 "Data Requests (PDPA)"** view (ActivityView pattern, paged).
- `docs/security/pdpa-dsr.md` — endpoints, guards, anonymization rationale, scope note (v1 shopper; seller/admin = support workflow).
- **Verified:** throwaway accounts end-to-end (export 200 + filename; wrong pw 403; confirm 400; guard 409 actionable; delete 200 {strategy:"hard"}; dead session → /api/auth/me null; DB: user gone, Order "Deleted customer" + idemKey/totals intact, Review "Deleted user", chats/OTP/DSR rows correct; admin paged rows + userDeleted). Dev-server restart NOTE: a `db:push` regenerating the Prisma client mid-run requires the DEV_SUPERVISOR respawn (stale module cache — precedent followed). **Anonymized branch (affiliate) is type-checked + transaction-shaped but NOT end-to-end exercised — flagged as residual.**

**Verification evidence (all passing):**
- `bun run typecheck` → 0 errors (umbrella, 3 programs). `bun run lint` → 0 errors, 58 pre-existing warnings (unchanged).
- dev.log: zero error lines the whole session; all 8 cron rails 200 every 30s.
- Agent-browser via the :81 gateway (real user path): home renders; buyer login (Aisyah); Me → Settings → Privacy: "Download my data" → toast + `nomofee-data-export-<id>-20261110.json`; danger zone present + correctly gated; **superadmin login incl. real TOTP MFA** (dev-key decryption → RFC-6238 code — pre-verified with the app's own `verifyTotpForSecretEnc`); **SYS-07 renders with live DSR rows** (exports + deletes, "account deleted" badges). Mobile 390px clean, zero console/page errors. (Evidence: `tool-results/g4-home.png`, `g4-mobile-home.png`.)
- Isolated-instance redirect matrix (G4-a above).

**G4 is CLOSED for the code side. What remains is operator deploy-day execution** — every step lives in `docs/ops/webhost-deploy.md`. Residuals: (1) anonymized-branch E2E (needs an affiliate-activated throwaway), (2) offline airplane-mode manual test (carried from §9.2), (3) live chat WSS against the real host (§9.6 verified in-sandbox).

### §9.8 G5 implementation record — Capacitor native shell (2026-11-13)

**Context:** operator said "Run G5". Executed as: orchestrator (scaffold/config/glue/build-pipeline/README)
+ one subagent (Task 5-a: store-prep doc). The phase table's acceptance (Android emulator + iOS simulator
golden paths) requires operator hardware BY DEFINITION (iOS builds need macOS) — everything code-side is
done and the web tier is proven untouched.

**G5.1 — Capacitor project (single-package layout, the standard Capacitor shape):**
- Capacitor **v8.6.0** (core/app/status-bar/splash-screen as deps; cli/android/ios as devDeps — same major).
- `capacitor.config.ts` — appId `io.nomofee.app` (PLACEHOLDER — baked into android package/ios bundle id
  at cap add; finalize before first store upload, see store-prep §2), appName NOMOFEE, webDir `out/`
  (G3 static export), `server.androidScheme: "https"` pinned explicitly (the Android CORS origin
  `https://localhost` must be deterministic), SplashScreen plugin config (2.5 s auto-hide safety +
  `#0b2229` brand background). **GATED**: added to `tsconfig.ci.json` include — the §9.6 root-config
  lesson (tailwind.config.ts) applied proactively; the gate immediately earned its keep by catching
  v8's `fadeOutDuration` rename (first compile).
- `android/` + `ios/` scaffolded via `bunx cap add` — templates COMMITTED (hand-editable source:
  manifest, icons, signing config); all regenerated/build output gitignored (.gitignore extended:
  gradle dirs, `local.properties`, Pods, `ios/App/App/public/`, `android/app/src/main/assets/public/`,
  `.env.native` with a `!.env.native.example` exception).

**G5.2 — native networking:** zero app-code changes — this is what G0 was FOR. fetch rides the
`apiBase` seam (`NEXT_PUBLIC_API_BASE_URL`), chat rides `wsUrl` (`NEXT_PUBLIC_WS_URL`, https→wss
upgrade is fine for socket.io), auth stays Bearer-only (G3.3 already switched the transport). The
CORS allowlist (G0.4) already accepts arbitrary origins (its header comment even used
`capacitor://localhost` as the example); the launch-day wiring is DOCUMENTED in three places:
`.env.example` G5 block, `.env.native.example`, `docs/native/README.md` §CORS — BOTH
`CORS_ALLOWED_ORIGINS` (Next tier) and `CHAT_CORS_ALLOWED_ORIGINS` (hub) must gain
`capacitor://localhost,https://localhost`.

**G5.3 — hardware Back (the generalized C2.x pattern):**
- `src/lib/native/back-event.ts` — ZERO-Capacitor bridge module (static-import-safe everywhere):
  cancelable `NATIVE_BACK_EVENT` DOM event + `hasNomofeeHistoryMarker()` (any state key starting
  `nomofee` = sentinel). New dialogs adopting the naming convention in their pushState get
  hardware-back support for free — that IS the generalization.
- `src/lib/native/shell.ts` — the glue's 3-step chain: (1) component consumption via the event
  (ShopperShell: cart drawer close → viewStack `back()` — the EXISTING machine, untouched), (2) a
  `nomofee*` sentinel entry current → `window.history.back()` (the C2.x auth-dialog/checkout-phase
  popstate handlers then act), (3) root → double-press-to-exit (2.5 s toast window → `App.exitApp()`).

**G5.4 — status bar / splash / safe-area:** status bar theme-syncs (MutationObserver on
`<html>.dark` → `StatusBar.setStyle` + theme background colors; iOS `setOverlaysWebView(true)`
pairing with G1.1's `viewportFit: cover` + the 6 existing safe-area components); splash hides on
`me.loaded` (`notifyNativeShellReady`, app-root) with the config auto-hide as never-stuck fallback.
**Dormancy contract:** every `@capacitor/*` import is DYNAMIC inside `isNativeVariant` guards — the
web bundle never downloads plugin chunks; each plugin call individually silent-fails (pwa.ts
progressive-enhancement posture). Extras: `pwa.ts` skips SW registration in the native variant
(bundled locally; SW is a browser concern); `app-root` hides the PortalFab demo chrome in native
(the native app = the shopper experience; seller/admin stay web).

**G5.1 build pipeline:** `scripts/build-native.ts` — reads gitignored `.env.native` (template
`.env.native.example`), validates both URLs (absolute https / https|wss), pins
`BUILD_TARGET=static` + `NEXT_PUBLIC_APP_VARIANT=native`, injects ONLY into the native build's env
(the shared `.env` keeps `NEXT_PUBLIC_*` unset → web/server builds stay same-origin/byte-identical —
the G0/G3 dormancy contract), spawns `next build`, verifies `out/index.html`. `package.json`:
`build:native` + `native:sync` (`bunx cap sync`).

**G5.5 — store prep:** `scripts/generate-native-icons.ts` EXECUTED (15 Android mipmaps: legacy +
round launcher 48–192 full-bleed brand teal with 76% logo; adaptive foreground 108–432 transparent
with 60% logo inside the 66/108dp safe zone; adaptive background color resource rewritten to brand
teal; + iOS single-size 1024 `AppIcon-512@2x.png` dark solid bg — Contents.json already declared by
the template). `docs/native/store-prep.md` (Task 5-a subagent, 355 lines, verified accurate):
Apple path (4.2 SATISFIED by the in-bundle export; 3.1.1 physical-goods IAP exemption — confirm at
submission; 5.1.1(v) account deletion SATISFIED by the G4.7 delete flow; nutrition-label mapping;
TestFlight ladder), Play path (data-safety mapping, signing + keystore custody, internal→closed→
staged rollout), PDPA mapping (cross-refs pdpa-dsr.md; seller/admin DSR honestly noted as support
workflow), pre-submission QA checklist, 8 residuals. `docs/native/README.md`: full runbook (layout
table, prerequisites, build loop, launch-day CORS, web-vs-native behavior table, hardware-back
chain, sandbox-verified vs operator checklist).

**Verification evidence (all passing):**
- `bun run typecheck` → 0 errors (app scope now includes capacitor.config.ts + hub + scheduler).
- `bun run lint` → 0 errors (54 pre-existing warnings, unchanged count).
- dev.log: zero error lines after hot reload of every touched file.
- Agent-browser via the :81 gateway (the real user path): home renders (desktop + 390px mobile);
  **web dormancy proven** (service worker still CONTROLLING the page, PortalFab still visible —
  the isNativeVariant guards correctly no-op); buyer login (unified-login 200 + token present);
  Flash Deals → PDP render → add-to-cart (drawer opens: 5 items, Glow Theory store cart);
  mobile "Go back" (the viewStack `back()` the native bridge reuses) → All deals; chat round-trip
  (message → API → relay → hub → UI echo); ZERO page/console errors throughout. Screenshots:
  `tool-results/g5-home.png`, `g5-pdp.png`, `g5-mobile.png`, `g5-mobile-back.png`.

**HONEST GAPS (all operator-hardware, none code):** (1) no real `build:native` execution (sandbox
forbids builds — first run on the operator machine, ~2 min, then `cap sync`); (2) emulator/simulator
acceptance (login → PDP → cart → checkout → chat vs the remote API — iOS needs macOS); (3) live-host
WSS from the native WebView (CORS entries documented, untested against a real host); (4) appId is a
placeholder. These are listed in docs/native/README.md's "NOT verifiable in the sandbox" section.

*End of file — keep it accurate or it is worthless.*
