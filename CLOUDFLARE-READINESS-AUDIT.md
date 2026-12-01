# Cloudflare Deployment Readiness & Architecture Compatibility Audit — "Vibecoded" (NOMOFEE codebase)

**Audit date:** 2026-11-10 (all Cloudflare/Prisma documentation fetched live on this date; retrieval list in Appendix E)
**Auditor method:** read-only static analysis of the actual codebase (package.json, all core lib/route files, both mini-services, Prisma schema, gateway config) + live official-doc verification. Per the execution rules: **no source code modified, no dependencies installed/removed/upgraded, no schema changes, no migrations run, no Cloudflare resources created, nothing deployed, no configuration overwritten.** The only artifact created by this audit is this report file.
**Scope note:** "Vibecoded" = the application in this repository (internally branded NOMOFEE): Next.js 16.4.3 App Router, React 19, Tailwind 4/shadcn, 290 API route handlers, 1 page route (SPA), Prisma 6.11.1 → Supabase PostgreSQL, socket.io chat hub mini-service, cron-tick scheduler mini-service, PWA, dormant R2 storage driver.

---

## A. Executive Summary

**Overall readiness: NOT deployable to Cloudflare today — but far closer than a typical Node monolith, with a small number of concentrated, well-seamed blockers.**

Current architecture: a single Node "webhost" tier (Next.js SSR + 290 API routes + static uploads on local disk) + two sidecar processes (socket.io chat hub on :3003/:3103, cron scheduler on :3005) + Supabase PostgreSQL as the only durable state. Everything assumes one long-lived Node process (`output: "standalone"`, `node:fs`, `node:crypto`, in-process rate limiters / admission gates / metrics, undici-pinned SSRF guard, `/proc` telemetry).

**Most suitable deployment strategy: Cloudflare Workers + the OpenNext Cloudflare adapter (`@opennextjs/cloudflare`), with Hyperdrive fronting the existing Supabase PostgreSQL, R2 for media, and Cron Triggers replacing the scheduler mini-service.** The chat hub cannot move to Workers as-is (socket.io has no official Cloudflare adapter — verified 404 on npm/GitHub today) and should stay on a small always-on host in the first production phase (the G0 seam `NEXT_PUBLIC_WS_URL` / `CHAT_HUB_RELAY_URL` / `CORS_ALLOWED_ORIGINS` was built for exactly this split), with a Durable-Objects rewrite as the follow-up.

**`@cloudflare/next-on-pages` is eliminated** — deprecated, its GitHub repo is archived, its npm peer range caps at `next <=15.5.2`, and it requires the Edge runtime for all routes. This app's 290 Node-runtime handlers were never deployable on it.

**Biggest technical blockers (in order):**
1. **Next.js version gate:** installed `next@16.4.3` falls outside the OpenNext adapter's supported range (`>=15.5.29 <16 || >=16.4.5`) — a patch bump to ≥16.4.5 is required before anything builds.
2. **Prisma client construction:** `src/lib/db.ts` instantiates a plain `PrismaClient` (Rust query engine + `SUPABASE_DATABASE_URL` connection string). On workerd it must become a driver-adapter client (`@prisma/adapter-pg` over a Hyperdrive binding), instantiated per-request per OpenNext guidance.
3. **Chat hub:** socket.io server on raw `node:http` — no Workers equivalent exists; hybrid hosting or Durable-Objects rewrite required.
4. **Node-isms in ~10 lib files:** local-disk storage driver default, `/proc` metrics, module-load-time `fs` scan (marketplace fixture), undici/DNS-pinned SSRF guard, fs-based env vault loader, in-process security state (MFA challenges, rate limiters, checkout admission gate).

**Estimated refactoring extent: small-to-moderate and concentrated.** Of ~290 route files, **~275 need zero changes** (they are thin `handle()`-wrapped Prisma handlers using only Web APIs + `node:crypto`, which Workers fully supports). The real work is ~15 infrastructure files (`src/lib/*`), the Prisma client setup, deployment config, and the two sidecars. Honest estimate: Phase 1–2 (deployable hybrid on Workers) is a 1–2 week change-set for this codebase; the full endgame (chat on Durable Objects) is a separate project. **No rewrite is required, and no part of the application's SQL, schema, or API contract needs to change** if Hyperdrive (not D1) fronts the database.

---

## B. Deployment Strategy Comparison

Based on the actual application features and official documentation fetched 2026-11-10.

| Criteria | `@cloudflare/next-on-pages` (Pages) | Workers + vinext | Workers + OpenNext (`@opennextjs/cloudflare`) |
|---|---|---|---|
| Current status | **Deprecated; GitHub repo archived; npm deprecation notice points to OpenNext** (repo README: "deprecated and this repository is archived"). Pages positioned for static exports only. | **Beta.** Cloudflare's stated *default recommendation for new apps* ("Cloudflare recommends vinext as the default way to run Next.js applications on Cloudflare Workers"). Self-described: "known compatibility gaps and has not yet been battle-tested." | **Mature, actively shipped.** npm 1.20.16 (2026-11-03); Cloudflare docs position it for "an existing OpenNext application that cannot yet migrate to vinext because of a compatibility gap" — i.e., existing apps. |
| Next.js compatibility | peer `next >=14.3.0 <=15.5.2` — **cannot run this app (16.4.3)** | Targets Next.js 16.x (compat dashboard last run vs 16.2.6; "aims to support Next.js 14 and later" per migration guide — README/docs disagree) | peer `next >=15.5.29 <16 \|\| >=16.4.5` — **supports this app after a patch bump to ≥16.4.5**; 16.4.3 itself is out of range |
| SSR / streaming | Edge-runtime only; this app's Node handlers unsupported | Supported (reimplements Next API on Vite) | Supported ("Response streaming — Supported") |
| API routes (290 × Node runtime) | **Not usable** — Edge runtime only | Supported — and it *ignores* `runtime` route options ("Every route runs on Workers") | **Supported — Node-runtime route handlers are the adapter's primary mode** |
| Server Actions | — | Supported | Supported (app uses none — 0 `"use server"` occurrences; nothing to validate) |
| Middleware / `proxy.ts` (Next 16) | Edge middleware only | Supported (`middleware.ts` and `proxy.ts` listed) | Supported; **Node.js `proxy.ts` support shipped in adapter 1.20.3 changelog (2026-08-26)** even though the docs feature table still says "Not yet supported" — flagged doc-vs-code conflict; `src/proxy.ts` uses only Web APIs so it is compatible either way |
| Node.js compatibility (`node:crypto` scrypt/AES-GCM, `async_hooks`, `fs`) | Edge-only — **no** | Node compat on by default from compat date ≥2026-08-04 | Requires `nodejs_compat` + compat date ≥2024-09-23 — **`node:crypto` fully supported** (incl. `createCipheriv` AES-GCM, `scrypt`, `timingSafeEqual`), `AsyncLocalStorage` supported |
| D1/R2/KV/Hyperdrive bindings | Pages Functions bindings (subset) | Bindings via `cloudflare.config.ts` + `cf` CLI (new toolchain) | Bindings via `getCloudflareContext().env`; documented D1 + **Hyperdrive + Prisma wiring guides exist** (opennext.js.org/cloudflare/howtos/db) |
| Migration complexity for Vibecoded | **N/A (eliminated)** | Re-enters the toolchain: `vinext init`, `cloudflare.config.ts` replacing wrangler config, beta compat gaps (native-module packages "can fail", incomplete Cache Components/PPR) | Lowest: consumes standard `next build`; `npx @opennextjs/cloudflare migrate` scaffolds wrangler config; documented Prisma/Hyperdrive/env-vars/image paths |
| Suitability for Vibecoded | **NOT SUITABLE** | **Not yet** — beta, money-path app, self-admitted gaps; revisit at GA (watch item) | **RECOMMENDED** — existing mature app, Node-runtime routes, Prisma+Postgres via Hyperdrive documented, Next 16.4.5+ supported |

**Noted doc conflicts (reported, not resolved):** (1) OpenNext docs feature table says Node.js middleware "not yet supported" while the 1.20.3 changelog says `proxy.ts` (Next 16, always Node runtime) is supported — the changelog is the shipped code. (2) Cloudflare's OpenNext page says "Wrangler automatic configuration uses vinext for Next.js projects" while the newer vinext migration guide says automatic config "configures OpenNext, not vinext." (3) vinext's README ("Next.js 16.x") vs migration guide ("14 and later"). None of these change the recommendation; all three are cited in Appendix E.

---

## C. Overall Compatibility Matrix

| Component | Current Status | Cloudflare Compatibility | Required Action | Priority |
|---|---|---|---|---|
| Next.js framework (App Router, 1 page + 290 route handlers) | next 16.4.3, `output: "standalone"` | **READY WITH CONFIGURATION** (via OpenNext, after version bump) | Bump `next`/`eslint-config-next` to ≥16.4.5; add adapter + wrangler config; remove `output: "standalone"` from the Workers build path (keep for the Node webhost target — see G3 note) | P0 |
| `src/proxy.ts` (CSRF gate + CORS allowlist, Next 16 proxy convention) | Pure Web APIs (`NextRequest/NextResponse`) | **READY** | None (adapter ≥1.20.3 supports Node `proxy.ts`; code has zero Node imports) | — |
| API route handlers (~275 of 290) | `handle()` wrapper + Prisma + Web APIs + `node:crypto` | **READY** (`node:crypto` fully supported on Workers) | None beyond the shared `db` fix | — |
| Prisma + Supabase PostgreSQL (98 models, 0 enums, 0 `Json` fields — JSON is `String` columns) | Plain `PrismaClient`, Rust engine, direct connection string | **READY WITH CONFIGURATION** via **Hyperdrive + `@prisma/adapter-pg`** (documented pattern) | Re-shape `src/lib/db.ts` client construction; add Hyperdrive binding; keep SQL/schema byte-identical | P0 |
| D1 as replacement database | — | **REQUIRES REFACTORING** (see §Task Three) — rejected for this workload | Not recommended; Hyperdrive instead | P2 (declined) |
| Local-disk upload storage (`STORAGE_MODE=local`) | `node:fs` under `public/uploads` | **NOT SUPPORTED** (Workers VFS is per-request ephemeral; no persistent disk) | Flip `STORAGE_MODE=r2` at deploy (driver already implemented) | P0 |
| R2 storage driver (`src/lib/storage/r2.ts`, aws4fetch SigV4) | Implemented, dormant | **READY** — aws4fetch is Cloudflare's own recommended Workers signer; driver is fetch-based | Set R2_* env vars; optionally later swap to native R2 binding | P0 (config only) |
| socket.io chat hub (mini-service :3003/:3103) | Node/Bun process, socket.io 4.8.4 | **NOT SUPPORTED** on Workers (no official Cloudflare adapter — npm/GitHub 404 today) | Keep on always-on host (hybrid; G0 seams exist) → later Durable Objects rewrite | P1 (hybrid) / P3 (DO) |
| Cron scheduler (mini-service :3005 ticking 7 `/api/cron/*` endpoints) | Bun process, 30s sweep, state in DB `Setting` rows + `state.json` | **READY WITH CONFIGURATION** → Cloudflare Cron Triggers (min interval 1 min) | Replace sidecar with cron triggers + `x-cron-secret`; cadence 30s→60s acceptable; `state.json` telemetry already mirrored in DB | P1 |
| Sessions & auth (DB-backed hashed tokens, scrypt passwords, TOTP MFA, AES-GCM) | `node:crypto` throughout | **READY** (`node:crypto` fully supported; scrypt ~100 ms CPU ⇒ requires Workers **Paid** plan — Free plan's 10 ms CPU limit would fail logins) | None functionally; verify CPU budget | P0 (plan) |
| In-process security state (MFA challenge `Map`, 2 rate-limit maps, checkout admission gate) | `globalThis` singletons, single-process by design | **REQUIRES REFACTORING** (per-isolate on Workers ⇒ inconsistent across isolates) | Move MFA challenges to DB/KV-with-TTL; rate limiters to KV or Durable Objects; admission gate per-isolate is acceptable (DB serializable transactions are the correctness backstop) | P1 |
| Metrics & telemetry (`src/lib/metrics.ts`, `/proc` reads, event-loop samplers, `/api/metrics`) | Node process introspection | **REQUIRES REFACTORING** (degrades to per-isolate/no-op) | Accept degraded mode initially; later Workers Analytics Engine / Logpush | P2 |
| SSRF guard (`src/lib/safe-fetch.ts`: `dns.lookup` pinning + undici Agent) | Node-only (`node:dns`, `node:net`, `createRequire("undici")`) | **REQUIRES REFACTORING** (no undici/DNS pinning on Workers) | Workers branch: keep URL/IP-literal/scheme checks + `redirect: "manual"` loop; DNS pinning becomes DoH check or accepted residual risk | P1 |
| Env handling (`process.env` in 49 server files, 13 module-load-time) | Node env + fs vault loader | **READY WITH CONFIGURATION** — `nodejs_compat_populate_process_env` (default for compat dates ≥2025-04-01) populates `process.env` from wrangler vars/secrets | Vars+secrets in wrangler/CF dashboard; gate the fs vault loader; `SUPABASE_DATABASE_URL` superseded by Hyperdrive binding | P0 |
| PWA (static `sw.js`, manifest, offline.html) | Hand-rolled SW, never intercepts `/api/**` | **READY** (served as static assets; CDN-safe by construction) | None | — |
| Image pipeline | No sharp usage; SVG route; all `next/image` usages `unoptimized` | **READY** (no `/_next/image` optimizer dependency; no Images binding needed) | None | — |
| Import runner (in-request, sequential, resumable-in-DB) | Global fetch + storage seam | **READY WITH CONFIGURATION** but bounded by Workers subrequest budget (1,000/request paid) | Chunk via existing resume seam (client-driven or Queues); 25-page × 50-product discovery fits only if batched | P2 |
| Webhook delivery (HMAC + cron sweep retries) | `safeRequestJson` + `/api/cron/webhook-delivery` | **READY WITH CONFIGURATION** (cron sweep works; 15-min cron wall time fits the 35 s deadline) | None beyond safe-fetch refactor | P1 |
| Payments (mock PSP only, no external PSP HTTP yet) | Simulated rails | **READY** | Future real PSP adapter must be fetch-based (they all are) | — |
| Email (Resend via global fetch) | fetch + Svix HMAC verify (`node:crypto`) | **READY** | None | — |
| Gateway (Caddy :81, `XTransformPort`) | Sandbox-only artifact | N/A — replaced by Cloudflare's edge | Set `NEXT_PUBLIC_WS_URL` to the chat host's public wss:// origin (G0 seam) | P0 (config) |

---

## D. File-by-File Findings (actionable, with line references)

Legend: P0 = deployment blocker · P1 = required for correct operation · P2 = degradation/later hardening · P3 = endgame optimization.

| # | File:line | Current implementation | Why it breaks/degrades on Workers | Cloudflare compatibility explanation & fix | Pri |
|---|---|---|---|---|---|
| 1 | `package.json:59` — `"next": "16.4.3"` | Next 16.4.3 | OpenNext peer range is `>=15.5.29 <16 \|\| >=16.4.5` (npm `@opennextjs/cloudflare@1.20.16`); 16.4.3 is excluded — build refuses or misbehaves | Patch bump `next` + `eslint-config-next` to ≥16.4.5 (same minor). Approved-dependency change only | P0 |
| 2 | `src/lib/db.ts:7-11` | `new PrismaClient()` singleton on `globalThis.prisma`; Rust query engine; `SUPABASE_DATABASE_URL` datasource | Rust engine + direct TCP Postgres socket cannot run on workerd; datasource URL env won't exist as a plain connection (Hyperdrive owns it) | Replace construction with driver-adapter client: `new PrismaClient({ adapter: new PrismaPg({ connectionString: env.HYPERDRIVE.connectionString, maxUses: 1 }) })` per OpenNext's documented pattern (opennext.js.org/cloudflare/howtos/db); Prisma 6.11 supports driver adapters (`previewFeatures = ["driverAdapters"]`) + engine-free client for Workers (Prisma v6 edge docs); generate with `serverExternalPackages: ["@prisma/client", ".prisma/client"]` and no output dir (OpenNext patches the client). Keep the `$extends` timing hook (works on adapter clients). Per-request instantiation per OpenNext guidance instead of `globalThis` singleton | P0 |
| 3 | `src/lib/storage/index.ts:52-53, 68-74, 121-125` | `STORAGE_MODE=local` default: `fs.mkdir`/`fs.writeFile` under `public/uploads`; `process.cwd()` at module load | Workers VFS (`node:fs` on workerd) is in-memory, per-request-ephemeral `/tmp`, 128 MB counting toward isolate memory; `public/` ships as static assets, not a writable directory | Flip `STORAGE_MODE=r2` in the Workers environment (driver exists); local driver remains valid for the Node webhost target — gate via env, not code changes | P0 |
| 4 | `src/lib/storage/r2.ts:40-137` | aws4fetch `AwsClient` SigV4 PUT to `https://<account>.r2.cloudflarestorage.com`, `AbortSignal.timeout(30_000)` | Nothing breaks — aws4fetch is fetch+SubtleCrypto based and is Cloudflare's documented option for signing from Workers ("aws4fetch, a small library built on fetch and SubtleCrypto") | Works as-is on Workers. Optional P3 upgrade: swap the AwsClient for the native R2 binding via `getCloudflareContext().env.UPLOADS` — `bucket.put(key, bytes, { httpMetadata: { contentType, cacheControl } })` — removing SigV4 credentials entirely | P0 (config) / P3 |
| 5 | `src/instrumentation.ts:14-15` + `src/instrumentation-node.ts:26, 44-89` | `register()` → nodejs branch → fs vault loader (`upload/.env.vault`, `/tmp/...`) for `SUPABASE_*` | `existsSync` on nonexistent VFS paths returns false; loader logs a scary FATAL but does not throw; on Workers env arrives via bindings, not files | Boot proceeds (secrets present via `process.env` from vars); add a Workers-mode skip flag to silence the vault path (small refactor). Also `REQUIRED` list changes: `SUPABASE_DATABASE_URL` is replaced by the Hyperdrive binding | P0 (gate) |
| 6 | `src/lib/metrics.ts:20-21, 56, 298-337` | `fs.readFileSync("/proc/self/limits")`, `readdirSync("/proc/self/fd")`, `process.memoryUsage()`, `AsyncLocalStorage`, 250 ms/1 s `setInterval` samplers started at module load | `/proc` does not exist in the Workers VFS → samplers fail/no-op; registry becomes per-isolate (each isolate's `/api/metrics` shows only its own slice); ALS itself IS supported on Workers | Wrap `/proc` probes in try/catch (likely already tolerated); accept per-isolate metrics as degraded-mode telemetry; long-term migrate to Workers Analytics Engine / Logpush. ALS + the `handle()` DB-timing attribution keep working | P2 |
| 7 | `src/lib/api.ts:102-148` | `handle()` wrapper: `Request`-typed args, `performance.now`, `als.run` | Nothing breaks — all Web-standard + supported ALS | No change needed | — |
| 8 | `src/lib/safe-fetch.ts:45-48, 288-388` | SSRF guard: `dns.lookup({all:true})` pre-resolution + private-range denial, `net.isIP`, `createRequire(import.meta.url)` → runtime `require("undici")` → `new Agent({connect:{lookup}})` as pinned dispatcher | workerd: `node:dns` is partial; undici Agent is not usable (Workers has only global fetch); DNS resolution of `fetch()` cannot be overridden/pinned | Split into a Workers branch: keep scheme/userinfo/IP-literal/hostname checks and the manual-redirect (max 3) loop — those are pure JS; drop dispatcher pinning. Optional hardening: resolve hostnames via DNS-over-HTTPS (`fetch` to 1.1.1.1/dns-query) before fetch. Document residual risk: Workers `fetch` egress originates from Cloudflare's network, so classic internal-metadata SSRF targets are not reachable anyway | P1 |
| 9 | `src/lib/password.ts:2-9` | `scrypt`/`scryptSync` (default N=16384), `randomBytes`, `timingSafeEqual`, `createHmac` | All `node:crypto` APIs are **fully supported** on Workers ("All node:crypto APIs are fully supported… with the following exceptions" — scrypt not among them). Concern is CPU: ~50–150 ms per verify ⇒ exceeds the **Free plan's 10 ms CPU cap**, fine on **Paid (30 s default)** | No code change; requires Workers Paid plan. Never migrate hashes — compatibility preserved | P0 (plan) |
| 10 | `src/lib/mfa.ts:34, 89-114, 196-209, 449, 469` | TOTP (HMAC-SHA1, `Buffer`), AES-256-GCM `createCipheriv`, in-memory `challenges` Map + `adminThrottle` Map | Crypto supported; the in-memory challenge store becomes per-isolate — a challenge issued by isolate A may be verified on isolate B ⇒ MFA codes intermittently fail under multi-isolate traffic | Move challenge issuance/verification to a strongly consistent store — the existing Postgres (new table or reuse) is the least-new-services option; KV's eventual consistency (60 s propagation, per docs) makes it a poor fit for one-time security tokens | P1 |
| 11 | `src/lib/rate-limit.ts:56, 126, 152-162, 217` + `src/lib/ratelimit.ts:23-38` | Per-IP fixed-window maps in process memory; optional lazy `ioredis` via `createRequire` | Per-isolate ⇒ limits multiply by isolate count (under-limiting); `ioredis` cannot run on Workers (no TCP client driver) | KV-based fixed window (1 write/s per key is compatible with per-IP windows) or a Durable Object counter. The parked "Redis rate limiting (≥2 instances)" roadmap item is superseded: on Workers the KV/DO choice replaces it | P1 |
| 12 | `src/lib/checkout-gate.ts:39-98` | In-process admission semaphore (`globalThis.__checkoutGate`, inflight+waiters) | Per-isolate ⇒ admission becomes approximate (each isolate admits up to N) | Acceptable: it is a latency guard, not a correctness guard — oversell safety is enforced by SERIALIZABLE Postgres transactions (`checkout/create`, webhooks processor) which are preserved via Hyperdrive. Optionally add Durable Object gate later | P2 |
| 13 | `src/lib/analytics/queue.ts:63-139` | Bounded (500) in-memory queue + 2 s `setTimeout` flush to `createMany` | Events buffered in a dying isolate are lost; flush timer may never fire on cold path | Write-through to DB (simplest; volume is low), or Workers Queues later. Cron `analytics-tick` already drains a persisted view | P2 |
| 14 | `src/lib/marketplaces/fixture.ts:6-16` | **Module-load-time** `fs.existsSync`/`readdirSync` of `public/products/*.png` | Import-time crash risk on Workers: `public/` is static assets, not fs-readable; VFS read returns nothing | Lazy-init + treat fixture catalogue as static asset URLs (the demo images are already served as public assets) or gate the fixture connector to the Node dev target | P1 |
| 15 | `src/app/api/health/route.ts:43` | PG-only catalog SQL: `SELECT oid::text … FROM pg_database WHERE datname = current_database()`, `current_setting('max_connections')` | Fine on Hyperdrive (it IS still Postgres — the query passes through) | None needed if Hyperdrive retained. This line is the *proof* of why D1 is wrong for this app: the health surface itself assumes PG | — |
| 16 | `src/app/api/webhooks/payments/process.ts:338, 442, 670, 762, 946` | `SERIALIZABLE` interactive transactions + P2034/40001 retry (`src/lib/tx-retry.ts`), `$executeRawUnsafe("SET LOCAL statement_timeout = '10s'")` | All work on Hyperdrive+PG unchanged (transaction-mode pooling honors `SET LOCAL` per transaction; session-level features are the only casualty — not used) | None if Hyperdrive. On D1 this file alone would need a redesign: D1 has no interactive transactions, and Prisma's D1 adapter "ignores" transactions | — (D1 evidence) |
| 17 | `src/lib/ledger.ts:161-204` | `SAVEPOINT` / `RELEASE` / `ROLLBACK TO SAVEPOINT` via `$executeRawUnsafe` inside transactions | Preserved via Hyperdrive+PG; impossible on D1 (no interactive transactions at all) | None if Hyperdrive. Second proof point against D1 for the money ledger | — (D1 evidence) |
| 18 | `src/lib/auth.ts:6, 32` + `src/lib/cron-auth.ts:28-48` + `src/lib/webhook-delivery.ts:68, 129-168` + `src/lib/email-providers/resend.ts:36-151` + `src/lib/secretbox.ts:17-90` + `src/lib/guest-otp.ts:59, 145` + `src/lib/password-recovery.ts:47-84` | `createHash`, `createHmac`, `randomBytes`, AES-GCM, `timingSafeEqual`, `scrypt` (13 files total) | **All supported on Workers** per node:crypto docs (full API minus DSA/DH keygen, argon2, ed448/x448, FIPS — none used) | No changes | — |
| 19 | `src/lib/chat.ts:13-43` + 8 chat API routes' `/broadcast` calls | Server→hub relay via `fetch` to `CHAT_HUB_RELAY_URL` (default `http://127.0.0.1:3103/broadcast`) with `x-chat-relay-secret` | Relay target must become the chat host's internal/public URL — pure config, seam already exists | Set `CHAT_HUB_RELAY_URL=https://chat.<domain>/broadcast` + shared secret in both tiers | P0 (config) |
| 20 | `mini-services/chat-service/index.ts:25-261` | socket.io 4.8.4 on raw `node:http`, Bun `--hot`, `process.exit(1)` split-brain guard, hub-auth callback into Next `:3000` | Workers cannot host a listening socket.io server (no `node:http` server, no long-lived process; no official socket.io Cloudflare adapter exists — npm/GitHub verified 404 today) | **Hybrid:** keep this service as-is on a small always-on host (it has no fs/DB deps — it only relays; auth is delegated to the app's `/api/chat/hub-auth`). Browser connects via `NEXT_PUBLIC_WS_URL=wss://chat.<domain>` (G0 seam; CSP `connect-src` already auto-extends from that env). **P3 endgame:** rewrite as a Durable Object with WebSocket hibernation (the hub's surface is small: join/leave rooms + fan-out + presence-less design) and replace `socket.io-client` with a native WebSocket client in `chat-presence.ts` / `chat-ui.tsx` | P1 (host) / P3 |
| 21 | `mini-services/expiry-scheduler/index.ts:49-302` | Bun process; 30 s sweep of 7 `/api/cron/*` endpoints with `x-cron-secret`; catch-up logic; `state.json` telemetry; dev supervisor spawning `bun run dev` | No long-lived Workers process; `node:child_process` spawn is a stub on workerd | **Replace with Cloudflare Cron Triggers** (min 1-minute granularity — sweep cadence 30 s→60 s; all rails are idempotent + throttled + DB-state-driven). `state.json` telemetry is already mirrored in `Setting` rows (`cron.*.last`) read by `/api/health/scheduler`. Cron Triggers invoke a Worker `scheduled()` handler that POSTs the 7 endpoints (or, cleaner later: move tick logic into the Worker) | P1 |
| 22 | `src/lib/config/runtime-config.ts:33-90` + `src/lib/config/env-schema.ts` + `next.config.ts:57-67` | `NEXT_PUBLIC_API_BASE_URL` / `NEXT_PUBLIC_WS_URL` / `NEXT_PUBLIC_APP_VARIANT` + CSP parametrization — all read at build time | Works identically: `NEXT_PUBLIC_*` are inlined at build (Workers Builds "build variables" page documents this) | Set at build: `NEXT_PUBLIC_WS_URL=wss://chat.<domain>`. CSP `connect-src` extends automatically | P0 (config) |
| 23 | `src/lib/import/runner.ts:61-77, 253-263, 327-451` | In-request sequential import; SSRF-guarded image fetch (≤5 MB each); resumable per-item in DB | Fits Workers memory (sequential buffers) and wall-clock (unlimited while client connected), but the **subrequest budget** (1,000/request paid) bounds a 25-page × 50-product run (~1250 items × ≥1 fetch each + DB ops via Hyperdrive sockets) | Chunking strategy: drive `POST /api/import/jobs/[id]/resume` repeatedly (the seam is already idempotent/resumable per item) — either client-driven batching or a Queues/Workflow later. Discovery cap already bounds pages | P2 |
| 24 | `src/lib/public-cache.ts:28-77` | `unstable_cache` + `revalidateTag` (Next data cache) | OpenNext supports the Next data cache; full ISR-grade behavior needs the optional R2 incremental-cache binding (`NEXT_INC_CACHE_R2_BUCKET`) | Add the R2 cache bucket in wrangler config (cheap; the app's public surfaces use it) | P2 |
| 25 | `src/app/layout.tsx` / `src/app/page.tsx` / `src/lib/app-store.ts` | Single-page SPA shell; zustand surface switching; portals lazy-loaded | Fully supported (OpenNext serves the SSR shell + static assets) | None | — |
| 26 | `public/sw.js`, `public/manifest.webmanifest`, `public/offline.html` | Hand-rolled SW: never intercepts `/api/**`, same-origin only, capped runtime cache | Served as static assets on Workers; CDN-safe by construction | None | — |
| 27 | `src/app/api/img/[seed]/route.ts` | Pure SVG string generation | Fully Workers-compatible (no Buffer/sharp/fs) | None | — |
| 28 | `src/app/api/orders/receipt/route.ts:7` | pdf-lib receipt generation (server, pure JS) | Works on Workers (pure JS; watch bundle size — fine under the 64 MiB script limit) | None | — |
| 29 | `next.config.ts:142` (`output: "standalone"`) + `package.json` build script | Standalone Node build for the webhost target | OpenNext runs its own build pipeline; `output: "standalone"` conflicts with the adapter's build expectations | Resolve in the build-target switch (this is exactly the parked G3 `BUILD_TARGET=server|static` seam: keep `standalone` for the Node target, strip for the Workers target). Verify against the adapter's migrate output | P0 |
| 30 | 49 server files reading `process.env` (13 at module load — e.g. `checkout-gate.ts:39-42`, `chat.ts:13`, `tx-retry.ts:58-60`) | Node env contract | Workers: `process.env` is populated from wrangler vars/secrets when compat date ≥2025-04-01 (`nodejs_compat_populate_process_env`, default) — module-load reads resolve at isolate boot with real values | Provide all vars/secrets in wrangler config + CF dashboard; `NODE_ENV` is statically replaced at build | P0 (config) |

---

## E. Dependency Replacement Recommendations

**Do not replace what is already compatible.** Most of the dependency list is client-side React UI (Radix/shadcn, framer-motion, recharts, dnd-kit, vaul, cmdk, sonner, lucide, date-fns, react-hook-form, zustand) — runtime-neutral, untouched.

| Package | Verdict | Why / Action |
|---|---|---|
| `@prisma/client` + `prisma` 6.11.1 | **KEEP version, ADD adapter** | Not *replaced* but *re-wired*: add `@prisma/adapter-pg` (documented by both Cloudflare's Hyperdrive Prisma page and OpenNext's db how-to) and generate the engine-free client for Workers. Alternative: upgrade to Prisma v7 (`runtime = "cloudflare"` generator) — larger change, defer. Note: **Prisma Accelerate retires 2026-12-01** (not used here — no exposure). Commands (for the approved remediation phase only): `bun add @prisma/adapter-pg` |
| `socket.io` (server, mini-service) | **KEEP (hybrid)** | Runs on the always-on chat host. No official Cloudflare adapter exists (verified: `@socket.io/cloudflare-adapter` 404 on npm/unpkg/jsdelivr; GitHub repo 404; socket.io docs contain zero Cloudflare mentions). Durable-Objects rewrite replaces it eventually |
| `socket.io-client` | **KEEP (hybrid phase)** | Browser-side; unchanged while the hub exists. In the DO endgame, replace with native `WebSocket` client |
| `undici` 8.12.3 | **REMOVE from the Workers path** (not from package.json yet) | Only consumed via runtime `require` in `safe-fetch.ts` for the SSRF-pinned Agent — impossible on Workers. Make the require lazy/Node-only (it already is) and skip it in the Workers branch; the dependency itself can stay for the Node target and be dropped when the Node target retires |
| `sharp` 0.35.5 | **REMOVE — dead dependency** | **Zero imports anywhere in `src/`** (verified). Pure lockfile weight. Bonus: vinext's README explicitly lists sharp-class native modules as a failure class — removing it keeps that door open. `bun remove sharp` |
| `@tanstack/react-query` 5.82 | **REMOVE — dead dependency** | Declared in package.json but **zero imports in `src/`** (verified). `bun remove @tanstack/react-query` |
| `aws4fetch` 1.0.20 | **KEEP** | Already the Cloudflare-documented way to sign R2 S3 requests from Workers; fetch + SubtleCrypto based |
| `pdf-lib`, `zod`, `date-fns`, `lodash` (unused but harmless), `z-ai-web-dev-sdk` (unused in src), `pg` (used by scripts/loadtest only, not by `src/`) | KEEP / no action | `pg` becomes relevant again inside the Prisma adapter path (`@prisma/adapter-pg` depends on it) |
| `ioredis` (lazy, optional, not in package.json) | **NOT APPLICABLE on Workers** | The `RATE_LIMIT_REDIS_URL` path can't run on Workers; superseded by KV/DO limiter (roadmap §8 parked item) |
| `next` 16.4.3 → **≥16.4.5** | **UPGRADE (patch)** | Required by the OpenNext peer range. Same-minor patch bump; keep `eslint-config-next` in lockstep |
| `@opennextjs/cloudflare` | **ADD** | The deployment adapter: `bun add -D @opennextjs/cloudflare` + `npx @opennextjs/cloudflare migrate` (scaffolds `wrangler.jsonc` etc.) |

---

## F. Recommended Cloudflare Architecture

**Phase 1 target (hybrid — deployable):**

```
Browser / Mobile WebView (PWA: sw.js + manifest served as static assets)
        |
        |  https://<app-domain>                wss://chat.<domain> (G0 seam: NEXT_PUBLIC_WS_URL)
        v                                         |
Cloudflare Network (edge, TLS, CDN, WAF)           |
        |                                         |
   [Workers: OpenNext adapter]              [Always-on host (small VM) — chat hub only]
   - SSR shell + 290 /api/* route handlers     - socket.io 4.8.4 relay (unchanged mini-service)
   - proxy.ts CSRF/CORS gate (per request)     - hub-auth callback --> https://<app>/api/chat/hub-auth
   - nodejs_compat + node:crypto (scrypt,      - /broadcast relay <-- app routes (x-chat-relay-secret)
     AES-GCM, HMAC — all supported)                  via CHAT_HUB_RELAY_URL (G0 seam)
        |                                         |
        |-- Hyperdrive binding --> Supabase PostgreSQL (98 models, SERIALIZABLE
        |                                  money transactions, FOR UPDATE, SAVEPOINTs — unchanged)
        |-- R2 bucket (custom domain cdn.<domain>) — existing aws4fetch driver,
        |                                  STORAGE_MODE=r2, immutable Cache-Control, $0 egress
        |-- Cron Triggers (7 crons, 1-min granularity) --> POST /api/cron/* with x-cron-secret
        |                                  (replaces the expiry-scheduler mini-service;
        |                                   rails are idempotent + DB-state-driven)
        |-- [optional] R2 bucket #2: NEXT_INC_CACHE_R2_BUCKET (Next data cache for
        |                                  unstable_cache/revalidateTag in public-cache.ts)
        |-- Static assets (public/, _next/static) via Workers static assets + CDN
        |
   Secrets/vars: wrangler + CF dashboard (PSP_WEBHOOK_SECRET, CRON_SECRET, MFA_ENCRYPTION_KEY,
                 IMPORT_TOKEN_ENC_KEY, ORDER_ACCESS_SECRET, EMAIL_OTP_SECRET, RESEND_API_KEY, ...)
                 process.env auto-populated (nodejs_compat_populate_process_env)
```

**How it works:**

- **Requests:** Browser hits the Worker (OpenNext). SSR shell streams; `/api/*` handlers run in workerd with `nodejs_compat`. `proxy.ts` gates CSRF/CORS per request exactly as today.
- **Database:** Prisma (driver-adapter client, engine-free) → Hyperdrive binding → Supabase Postgres **direct-connection string** (Hyperdrive docs: use the direct string, not the pooler — Hyperdrive does the pooling). TLS/SNI handled by Hyperdrive (default `require`). **Disable/limit Hyperdrive query caching** for session/auth/billing reads (docs: "does not purge cached results when your application writes") — i.e., a per-binding caching config decision in Phase 3. Everything else — `SERIALIZABLE`, `FOR UPDATE`, `SAVEPOINT`, `SET LOCAL`, ILIKE, `pg_database` health probes — passes through unchanged.
- **Uploads:** `/api/admin/campaign-media` and the import runner call `putUpload()` → `STORAGE_MODE=r2` → SigV4 PUT (aws4fetch) → bucket key `uploads/<sub>/<name>` → DB stores absolute `https://cdn.<domain>/uploads/...` URLs. Legacy `/uploads/` rows resolve via one redirect rule at the edge. Credentials never reach the browser; no presigned browser uploads (files ≤3 MB, relayed server-side — deliberate existing design).
- **Caching:** static assets + immutable uploads at the CDN (Cache-Control already set); `unstable_cache` via the optional R2 incremental cache; `/api/market/*` responses stay `force-dynamic` (as today). Workers KV **not required day-1** (see Task Five).
- **Authentication:** unchanged — hashed DB session tokens (immediate revocation stays strongly consistent in Postgres; explicitly NOT moved to KV), scrypt logins on the **Paid** plan CPU budget, Bearer bridge + `SameSite=None` cookie posture intact, CSP travels in `next.config.ts` `headers()`.
- **Background work:** Cron Triggers → the existing 7 `/api/cron/*` endpoints (batch-bounded: 25 refunds, 50 orders, 1000 analytics, 35 s webhook deadlines — all within the 15-min cron wall time). Import stays request-driven initially (subrequest budget respected via chunked resume), with Workers Queues/Workflows as the growth path (Queues: at-least-once, 128 KB messages; Workflows: GA, unlimited wall-clock per step — both overkill today).

**Phase 2+ (endgame, explicitly NOT in scope of the first migration):** chat hub → Durable Objects with WebSocket hibernation (replaces socket.io server AND client); rate limiters → KV/DO; metrics → Analytics Engine; optional swap of the R2 S3 driver for the native R2 binding.

**Services deliberately NOT introduced:** D1 (rejected — Task Three), Workers KV (optional only — Task Five), Queues/Workflows (deferred — Task Seven), Cloudflare Images (unneeded — no optimizer usage).

---

## G. Prioritized Remediation Roadmap

*Every item lists impacted modules and acceptance criteria. Nothing below has been executed — this is the plan for approval.*

### Phase 1 — Deployment Blockers (must pass before any `wrangler deploy` succeeds)

1. **Bump `next` + `eslint-config-next` 16.4.3 → ≥16.4.5** (package.json). Acceptance: `bun run lint` clean, dev server boots, existing e2e golden path unchanged.
2. **Add OpenNext adapter + wrangler scaffold** (`bun add -D @opennextjs/cloudflare`, `npx @opennextjs/cloudflare migrate`). Reconcile `output: "standalone"` (remove for the Workers build target — reuse the parked G3 `BUILD_TARGET` seam so the Node webhost target survives). Acceptance: `opennextjs-cloudflare build` completes locally (build only — deployment still requires approval).
3. **Prisma client re-wiring** (`src/lib/db.ts` + generator block + `serverExternalPackages`): engine-free client with `@prisma/adapter-pg` over the Hyperdrive binding, per-request instantiation shape, keep the `$extends` timing hook. Acceptance: a local `wrangler dev` smoke query returns rows from Supabase via Hyperdrive; SQL is byte-identical (no schema/provider change).
4. **Storage mode flip** (config only): `STORAGE_MODE=r2` + the five R2_* vars in the Workers environment. Acceptance: campaign-media upload in `wrangler dev` stores an object and returns the CDN URL.
5. **Env plumbing**: all 49-file `process.env` names (Appendix D) → wrangler `vars` (non-secret) / secrets (CF dashboard or `wrangler secret put`); `SUPABASE_DATABASE_URL` superseded by the `HYPERDRIVE` binding; gate the instrumentation vault loader for Workers. Acceptance: boot logs clean in `wrangler dev`; production secret gate (`enforceProductionSecrets`) passes with vars supplied.

### Phase 2 — Runtime Compatibility

6. **`safe-fetch.ts` Workers branch** (drop undici Agent + DNS pinning; keep URL/IP/redirect guards; optional DoH pre-resolution). Acceptance: import runner's `copyExternalImage` and webhook delivery work from `wrangler dev`; SSRF negative tests (private IP literals, redirects to private ranges) still rejected.
7. **`fixture.ts` lazy init** (kill module-load `fs` scan; fixture images via asset URLs). Acceptance: no fs access at import time; fixture import path still works in dev.
8. **In-memory security state migration**: MFA `challenges`/`adminThrottle` maps → Postgres table (strong consistency, TTL cleanup via existing session-purge cron). Acceptance: MFA login round-trip works across requests that land on different isolates (simulate via two `wrangler dev` instances or concurrent requests).
9. **Metrics degradation acceptance** (`/proc` probes guarded; `/api/metrics` documented as per-isolate/degraded on Workers) — decision record, not code, unless guarding needs a try/catch.
10. **Chat hybrid config**: chat host stood up (always-on) with `NEXT_PUBLIC_WS_URL=wss://chat.<domain>`, `CHAT_HUB_RELAY_URL`, shared `CHAT_RELAY_SECRET`, `CORS_ALLOWED_ORIGINS` including the app origin. Acceptance: browser chat connects cross-origin; hub-auth round-trip; message fan-out end-to-end.

### Phase 3 — Database & Storage (Cloudflare resources — created only on approval)

11. **Hyperdrive config** pointing at Supabase **direct** connection string; caching disabled or `max_age` tuned down for session/auth/billing queries. Acceptance: `/api/health/ready` green; finance regression suite (`bun run verify:finance`, `fin-tests`) passes through Hyperdrive unchanged.
12. **R2 bucket + custom domain + (optional) CORS policy**; edge redirect `/uploads/* → https://cdn.<domain>/uploads/*`. Acceptance: legacy DB rows with `/uploads/...` URLs render; new uploads immutable-cached.
13. **Cron Triggers** (×7) with `x-cron-secret` — retire the expiry-scheduler sidecar. Acceptance: `/api/health/scheduler` stays 200 (its `Setting`-row staleness logic is cadence-agnostic within the 60 s window).
14. **Optional: `NEXT_INC_CACHE_R2_BUCKET`** for the Next data cache. Acceptance: `public-cache.ts` tag revalidation observable.

### Phase 4 — Security & Performance

15. **Rate limiting on Workers**: KV fixed-window (or DO) replacing the two in-memory limiter maps; per-isolate checkout gate documented as latency-only. Acceptance: limiter blocks a burst from one IP across isolates; `CHECKOUT_BUSY` admission still emits 503 under load.
16. **Subrequest budget audit** for import runner: chunked resume drive (client loop or Queue) sized ≤1000 subrequests/invocation. Acceptance: a 200-product import completes via repeated resume calls.
17. **CSP/headers verification on Workers**: confirm `next.config.ts` `headers()` apply to HTML + API + static asset responses in the OpenNext deployment (documented adapter caveat area). Acceptance: securityheaders.com-style check on the deployed origin matches today's policy.
18. **CPU plan validation**: scrypt login + SERIALIZABLE checkout p95 under the 30 s default CPU (expected: far under; scrypt ~100 ms). Acceptance: loadtest smoke (`scripts/loadtest`) against the deployed Worker.

### Phase 5 — Deployment Validation

19. Staging deploy on a Workers preview environment; run the existing readiness battery: golden-path e2e (`tests/e2e/storefront-golden-path.spec.ts`), finance regression, webhook-resilience, MFA e2e, guest-order OTP e2e, scheduler e2e — all against the Workers deployment.
20. Production cutover runbook: DNS, secrets inventory (Appendix D), rollback to the Node webhost target (kept alive by the G3 dual-target seam), monitoring (`/api/health/*` + CF observability).

---

## H. Final Deployment Verdict

1. **Can the current codebase deploy to Cloudflare today?** **No.** Four hard blockers: Next 16.4.3 is below the OpenNext-supported floor (16.4.5); `src/lib/db.ts` constructs a Node-engine PrismaClient that cannot run on workerd; the two sidecar processes (socket.io hub, scheduler) have no Workers equivalents running today; and the default local-disk storage mode + a handful of Node-only lib paths (`safe-fetch`, `fixture`, `/proc` metrics, fs vault) break or degrade. Everything else — including the entire `node:crypto` security stack — is documented as fully supported on Workers.

2. **Which deployment strategy should I use?** **Cloudflare Workers + `@opennextjs/cloudflare` (OpenNext) + Hyperdrive→Supabase Postgres + R2 + Cron Triggers, with the chat hub on a small always-on host (hybrid).** `@cloudflare/next-on-pages` is deprecated/archived and Edge-only — eliminated. vinext is Cloudflare's stated future default but is a self-declared beta with known gaps; its own README says OpenNext "is the safer choice" for existing applications. Re-evaluate vinext at GA (it targets Next 16.x and ignores `runtime` options — this app would be a good candidate *once mature*).

3. **Which parts are already compatible?** ~275 of 290 API routes (no changes); `proxy.ts`; the whole `node:crypto` security stack (scrypt, AES-GCM, HMAC, timingSafeEqual); the R2 storage driver (aws4fetch — Cloudflare's own recommended Workers signer); the PWA (static, CDN-safe); the SVG image route; pdf-lib receipts; Resend email; the webhook-delivery retry design (cron-sweep); session architecture (DB-backed, strongly consistent — no KV needed); the entire SQL surface (byte-identical through Hyperdrive). The G0 groundwork (runtime-config, CORS allowlist, CSP parametrization, env-schema) turns out to be precisely the seam set a split Cloudflare deployment needs.

4. **Which files or dependencies must change?** Files: `package.json` (next bump + adapter + remove sharp/react-query), `src/lib/db.ts` (Prisma adapter wiring), `src/lib/safe-fetch.ts` (Workers branch), `src/lib/mfa.ts` (challenge store), `src/lib/marketplaces/fixture.ts` (lazy init), `src/instrumentation-node.ts` (vault gate), `next.config.ts` (build-target switch), plus config-only flips (`STORAGE_MODE=r2`, `NEXT_PUBLIC_WS_URL`, `CHAT_HUB_RELAY_URL`, wrangler vars/secrets). Dependencies: **add** `@opennextjs/cloudflare`, `@prisma/adapter-pg`; **remove** `sharp`, `@tanstack/react-query` (both verified dead); **upgrade** `next` ≥16.4.5.

5. **Biggest migration risks?** (a) **Prisma-on-Workers maturity** — the documented pattern (driver adapters + Hyperdrive) is real and official, but the docs lag Prisma's v7/v8 evolution; pin the exact generator block during Phase 3 and re-verify. (b) **Per-isolate state semantics** — silently under-limiting rate limiters and MFA challenge flapping across isolates are *correctness* (not just telemetry) regressions if Phase 2 items 8/9 are skipped. (c) **Hyperdrive query caching** — default-on caching on session/auth/billing reads would serve stale authorization state for up to 60 s; must be disabled/limited per binding. (d) **Chat hybrid adds a second hosting surface** (TLS, restarts, monitoring) — the very thing the operator's single-webhost decision tried to avoid; budget the Durable-Objects rewrite. (e) **Doc-vs-code conflicts** (OpenNext middleware table vs changelog; vinext version claims) — resolve by testing the actual adapter version in Phase 1. (f) **Subrequest/memory ceilings on the import runner** under burst imports.

6. **What should be addressed first?** The Phase 1 five: version bump → adapter scaffold → Prisma/Hyperdrive wiring → `STORAGE_MODE=r2` → env plumbing. They are small, mostly configuration, and every subsequent phase depends on them. The single biggest *decision* to ratify now is: **Hyperdrive over D1** (Task Three) — it is what keeps 98 models, a SERIALIZABLE money ledger, and 32 transactional files untouched.

---

# APPENDICES (task-level evidence)

## Appendix A — Task One: Dependency Compatibility Table (server runtime)

| Package / Module | Current Usage | Runtime Dependency | Compatibility | Recommended Action |
|---|---|---|---|---|
| `next` 16.4.3 | Framework | — | **CONDITIONAL** (OpenNext needs ≥16.4.5; vinext targets 16.x; next-on-pages ≤15.5.2) | Patch bump to ≥16.4.5 |
| `@prisma/client` + `prisma` 6.11.1 | 98-model ORM, all DB access | Rust engine + TCP Postgres | **REFRACTOR** (engine + connection model) | Driver-adapter client (`@prisma/adapter-pg`) over Hyperdrive; engine-free generation; per-request client |
| `node:crypto` (13 files: `auth`, `password`, `mfa`, `secretbox`, `guest-otp`, `password-recovery`, `cron-auth`, `webhook-delivery`, `resend`, `shopee`, `tiktok`, `stripe-my`, `health`) | scrypt, AES-256-GCM, HMAC-SHA256/SHA1, randomBytes, timingSafeEqual | Node crypto | **PASS** — "All node:crypto APIs are fully supported in Workers" minus listed exceptions (none used); CPU cost of scrypt ⇒ Paid plan | None |
| `node:fs` (6 files: `instrumentation-node`, `metrics` `/proc`, `fixture`, `storage/index` local driver, `health/live` `/proc`) | Vault load, telemetry, uploads, fixture scan | fs | **CONDITIONAL** — Workers VFS exists but is in-memory + per-request ephemeral (`/tmp`), `/proc` absent, `public/` not fs-readable | Gate vault loader; guard `/proc`; flip storage to R2; lazy-init fixture |
| `node:path` (4 files) | Path joins | path | **PASS** — supported | None |
| `node:async_hooks` (`metrics.ts`) | `AsyncLocalStorage` for per-request DB timing | ALS | **PASS** — supported (subset covers ALS) | None |
| `node:dns` + `node:net` (`safe-fetch.ts`) | `dns.lookup` pinning, `net.isIP` | dns/net | **REFRACTOR** — dns partial, pinning impossible on Workers fetch | Workers branch without pinning; `isIP` trivially portable |
| `node:module` (`safe-fetch`, `rate-limit`) | `createRequire` → undici / ioredis | module | **REFRACTOR** — runtime require of Node libs unavailable | Lazy, Node-target-only (already is); Workers uses KV/DO limiter |
| `undici` 8.12.3 | SSRF-pinned Agent (runtime require) | Node HTTP client | **UNSUPPORTED** on Workers | Keep for Node target; skip in Workers branch |
| `sharp` 0.35.5 | **UNUSED (0 imports)** | — | **PASS** (dead weight) | Remove |
| `pg` 8.23.1 | scripts/loadtest only (not `src/`) | — | **PASS** (irrelevant to app runtime; becomes adapter dependency) | None |
| `aws4fetch` 1.0.20 | R2 SigV4 driver | fetch + WebCrypto | **PASS** — Cloudflare-documented for Workers | None |
| `socket.io` 4.8.4 (server, mini-service) | Chat hub relay | Node http server | **UNSUPPORTED** on Workers (no official adapter) | Hybrid host → DO rewrite later |
| `socket.io-client` 4.8.4 | Browser chat | Browser | **PASS** (hybrid) | None until DO rewrite |
| `pdf-lib` 1.17.1 | Receipt PDF (server, 1 route) | Pure JS | **PASS** | None |
| `@tanstack/react-query` 5.82 | **UNUSED (0 imports)** | — | **PASS** (dead) | Remove |
| `z-ai-web-dev-sdk`, `lodash` | **UNUSED in src** | — | **PASS** | None |
| `ioredis` (lazy optional) | Rate-limit store | TCP Redis | **UNSUPPORTED** on Workers | Superseded by KV/DO limiter |
| `Buffer` (33 uses, 12 server files) | base64/hex/utf8 codecs, byte concat | Node global | **PASS** — `node:buffer` supported (no allocUnsafe pool) | None |
| `process.env` (49 server files; 13 module-load) | Config/secrets | Node process env | **CONDITIONAL** — populated from vars/secrets with `nodejs_compat_populate_process_env` (compat date ≥2025-04-01) | Wrangler vars/secrets inventory |
| `setInterval`/`setTimeout` loops (metrics samplers, analytics flush, checkout-timing) | Telemetry/batching | Timers | **CONDITIONAL** — works per-isolate; semantics change on isolate recycling | Accept degraded / redesign per Phase 2 |
| Web APIs: `fetch`, `crypto.randomUUID`, `AbortSignal.timeout` (11 uses/6 files), `performance.now`, `URL`, `Request/Response` | HTTP + ids + timeouts | Web standard | **PASS** | None |

## Appendix B — Task Two: Routing & Runtime Audit (summary numbers)

- **290 API route handlers** in 24 groups (`admin` 96, `store` 75, `me` 18, `auth` 17, `affiliate` 15, `sf` 9, `checkout` 9, `cron` 7, `chat` 6, `orders` 5, `market` 5, `import` 5, `cart` 5, `health` 4, `webhooks` 3, `shipping` 2, `analytics` 2, + 7 singles). **0** route handlers outside `/api`. **1** `page.tsx` (SPA shell), **1** `layout.tsx`, plus `robots.ts`/`sitemap.ts` (`force-dynamic`, DB-backed).
- **0** `export const runtime` declarations (nothing opts into Edge — everything is Node-runtime by default, which is exactly OpenNext's supported mode); **200** `force-dynamic` exports; **0** `preferredRegion`/`maxDuration`; **0** server actions (`"use server"`); **0** `"use cache"`.
- `src/middleware.ts` does not exist; **`src/proxy.ts`** is the Next 16 proxy (middleware successor) — Web-API-only, `/api/:path*` matcher, CSRF gate + CORS allowlist + content-type gate.
- No Pages Router, no ISR pages (everything dynamic), no streaming beyond standard Next responses, no EventSource, no direct `new WebSocket` client-side (socket.io-client only), no `next/image` optimization in play (both usages `unoptimized`; 69 plain `<img>` across 29 files).
- Routes requiring Node-runtime functionality (the full list is Appendix A's `node:*` consumers): the 13 crypto files (supported on Workers), 6 fs files (conditional per above), safe-fetch consumers (`import/runner`, `webhook-delivery`), metrics-touched routes (all of them via `handle()` — ALS supported). **No route requires refactoring for the adapter itself.**

## Appendix C — Tasks Three/Four/Five: Database, R2, KV/Caching

### C.1 Task Three — Database compatibility

| Existing Component | Current Implementation | D1 Compatibility | Required Changes | Recommended Solution |
|---|---|---|---|---|
| ORM | Prisma 6.11.1, provider `postgresql`, env `SUPABASE_DATABASE_URL` | Prisma D1 adapter exists but: "implicit & explicit transactions will be ignored and run as individual queries" (v6 docs) | Generator/provider rewrite, wrangler migrations | **Keep Prisma, re-wire to Hyperdrive** |
| Schema (98 models) | 0 enums, 0 Prisma-`Json` (all JSON is `String` columns), 233 `DateTime`/`Float`, 111 unique/index | Types map to SQLite (DateTime→TEXT, Float→REAL) — superficially portable | Provider switch + full migration regeneration | **No change** (Hyperdrive = still Postgres) |
| Transactions | 32 files, 48 uses; 24 interactive incl. `isolationLevel: Serializable` + P2034 retry (`tx-retry.ts`) | **Incompatible** — D1 has batch-only transactions; no interactive BEGIN/COMMIT; no isolation levels | Redesign of money paths | **Preserved via Hyperdrive** (full PG semantics) |
| Raw SQL | `FOR UPDATE` (affiliate/payouts/refunds), `SAVEPOINT` trio (ledger), `SET LOCAL statement_timeout` (webhook processor), `pg_database`/`current_setting` (health), ILIKE via `mode:"insensitive"` ×11 files | **Incompatible** (SQLite lacks all of these; health query is PG-catalog-specific) | Rewrite 7+ files, weaken ledger | **Preserved via Hyperdrive** |
| Connection management | Single PrismaClient, Supabase session-pooler URL, `connection_limit=10` | N/A | N/A | Hyperdrive binding (pooler, warm connections, ~100 origin conns paid) replaces URL plumbing |
| Migrations | `prisma db push` (sandbox); migrate deploy (prod, files env-side) | Would need `prisma migrate diff` → wrangler D1 migrations | Full re-cut | **None** |
| Workload fit | Marketplace: orders, wallet double-entry ledger, payouts, sessions, inventory | D1 doc guidance: high read:write web workloads; "strict serializability" needs → Durable Objects; >10 GB → split/Hyperdrive | — | **Hyperdrive** (Supabase explicitly listed as supported; use direct connection string) |

**Migration strategy (no schema change, no migration executed):** create a Hyperdrive config against the Supabase **direct** connection string; wire the Prisma adapter; disable/limit query caching for auth/session/billing; cut over by swapping the client constructor — the SQL, schema, and data remain byte-identical. D1 remains a documented option for future low-stakes data (audit archival), not for this core.

### C.2 Task Four — File handling / R2

| Surface | Current | R2 fit |
|---|---|---|
| Upload write points | Exactly 2, both behind `putUpload()` seam: `api/admin/campaign-media` (multipart, magic-byte sniff, ≤3 MB, uuid filename) and `lib/import/runner.ts` `copyExternalImage` (SSRF-guarded fetch, ≤5 MB) | **Already R2-ready** — flip `STORAGE_MODE=r2`. Server-side relayed uploads (no browser credentials, no presigned URLs needed — deliberate: small files, strict MIME/extension validation, uuid/hash object keys = immutable cache keys) |
| Access control | Public read via CDN custom domain (campaign banners, product images); no private objects today; no delete flows (immutable by design) | Public-bucket-via-custom-domain is appropriate for this content; a future private-docs feature would use presigned GETs (aws4fetch can generate them from Workers per docs) |
| Delivery | `/uploads/` from disk today; R2 driver returns absolute `https://cdn…/uploads/…` with `Cache-Control: immutable` | Custom domain on same-account zone (doc requirement — satisfied); object `httpMetadata.contentType` + `cacheControl` set by the driver; egress free |
| Legacy URLs | DB rows with site-relative `/uploads/...` | One edge/proxy redirect maps 1:1 onto identical object keys — zero DB rewrites (driver header documents this) |
| CORS | Not needed (no browser→R2 direct calls) | Bucket CORS config optional; only relevant if presigned browser uploads are ever introduced |

Lightweight binding example (optional P3 upgrade replacing the S3 driver — fits the existing seam):

```ts
// src/lib/storage/r2-binding.ts (future, optional)
import { getCloudflareContext } from "@opennextjs/cloudflare";
export async function putUploadR2Binding(cleanSub: string, cleanName: string,
  bytes: Uint8Array, contentType?: string) {
  const { env } = await getCloudflareContext({ async: true });
  const key = `uploads/${cleanSub}/${cleanName}`;
  await env.UPLOADS_BUCKET.put(key, bytes, {
    httpMetadata: { contentType: contentType ?? "application/octet-stream",
                    cacheControl: "public, max-age=31536000, immutable" },
  });
  return { key, url: `${env.R2_PUBLIC_BASE_URL}/${key}`, bytes: bytes.byteLength };
}
```

### C.3 Task Five — KV & caching

| Use case | Current implementation | Recommendation on Cloudflare |
|---|---|---|
| Sessions | Postgres rows (hashed tokens) — immediate revocation | **Keep in Postgres.** KV is eventually consistent (up to 60 s propagation; docs), wrong for revocation-critical state; Hyperdrive keeps strong consistency |
| Config / public terms / campaigns / insights caches | In-memory TTL maps (45–60 s) | Isolate-local caches remain (acceptable for 60 s TTL); **KV optional** only if cross-isolate coherence is later needed; KV suits "configuration data" per docs |
| Rate limiting | In-memory maps (+ optional Redis, parked) | **KV fixed-window** (1 write/s per key — compatible) or DO for stricter semantics; in-memory maps under-limit proportionally to isolate count |
| MFA one-time challenges | In-memory Map | **Not KV** (one-time security token + eventual consistency = flaky logins); use Postgres or DO |
| Product catalogue / search responses | `force-dynamic` REST | Unchanged day-1; Cache API/CDN caching is a later optimization (Cache API is per-datacenter, GET-only — fine for public catalogue GETs when wanted) |
| Static assets / uploads | SW cache + disk | Workers static assets + CDN with existing immutable Cache-Control — nothing to build |
| `unstable_cache` data cache | `public-cache.ts` | OpenNext incremental cache (optional R2 bucket) |

## Appendix D — Task Six: Environment inventory (names only — values never read)

Server-side `process.env` consumers (49 files; 13 module-load-time — see §D row 30). Distinct names: `SUPABASE_DATABASE_URL`, `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `PSP_WEBHOOK_SECRET`, `CRON_SECRET`, `MFA_ENCRYPTION_KEY`, `IMPORT_CAP_SECRET`, `METRICS_TOKEN`, `SHIPPING_WEBHOOK_SECRET`, `CHAT_RELAY_SECRET`, `IMPORT_TOKEN_ENC_KEY`, `EMAIL_OTP_SECRET`, `ORDER_ACCESS_SECRET`, `EMAIL_PROVIDER`, `EMAIL_FROM`, `RESEND_API_KEY`, `RESEND_API_URL`, `RESEND_WEBHOOK_SECRET`, `MAILPIT_URL`, `NEXT_PUBLIC_API_BASE_URL`, `NEXT_PUBLIC_WS_URL`, `NEXT_PUBLIC_APP_VARIANT`, `CORS_ALLOWED_ORIGINS`, `CSP_CONNECT_EXTRA`, `CSP_FRAME_ANCESTORS`, `CHAT_HUB_RELAY_URL`, `CHECKOUT_TIMING`, `CHECKOUT_ADMISSION_*` (4), `RATE_LIMIT_REDIS_URL`, `RATE_LIMIT_REDIS_MODULE`, `REFUND_BACKOFF_MS`, `SCHEDULER_CADENCE_MS`, `SIMULATE_RATE_LIMIT_PER_MIN`, `SI_RETENTION_DAYS`, `STORAGE_MODE`, `UPLOADS_DIR`, `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET`, `R2_PUBLIC_BASE_URL`, `SHOPEE_ENV/PARTNER_ID/PARTNER_KEY/REDIRECT_URI`, `TIKTOK_SHOP_APP_KEY/APP_SECRET/SERVICE_ID/REDIRECT_URI`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `HOSTNAME`, `NODE_ENV`, `NEXT_RUNTIME`, `NOMOFEE_ENV_VAULT`, `NOMOFEE_SHOW_DEV_LOGIN_CREDENTIALS`, `PUBLIC_APP_ORIGIN`, `PAYMENT_TX_MAX_ATTEMPTS`, `PAYMENT_TX_BACKOFF_BASE_MS`, `WEBHOOK_RATE_LIMIT_PER_MIN`, plus the mini-services' own `CRON_SECRET`/`CHAT_APP_BASE_URL`/`CHAT_CORS_ALLOWED_ORIGINS`.

Workers mapping: secrets → CF dashboard/`wrangler secret put`; non-secret config → wrangler `vars` (auto-populated into `process.env` per `nodejs_compat_populate_process_env`); `NEXT_PUBLIC_*` → **build-time** variables (Workers Builds); `SUPABASE_DATABASE_URL` → superseded by the `HYPERDRIVE` binding; nothing is ever `NEXT_PUBLIC` that shouldn't be (verified: all secrets are server-only reads). No secrets were printed during this audit.

## Appendix E — Documentation evidence log (all fetched live 2026-11-10, HTTP 200 unless noted)

**Deployment strategy:** workers/framework-guides/web-apps/nextjs/ (updated 2026-11-05 — "Cloudflare recommends vinext as the default way to run Next.js applications on Cloudflare Workers") · workers/static-assets/migration-guides/vercel-to-workers/nextjs/ (2026-11-05 — vinext guide, feature table, compat-date 2026-08-04 note) · workers/framework-guides/web-apps/opennext/ (2026-10-12 — "Cloudflare recommends vinext instead of OpenNext for new Next.js applications… Use this guide to maintain an existing OpenNext application") · pages/framework-guides/nextjs/ (2026-08-25 — "Cloudflare recommends vinext on Workers for full-stack Next.js applications"; next-on-pages absent from the page) · github.com/cloudflare/next-on-pages (archived; README: "deprecated… see vinext") + npm `@cloudflare/next-on-pages` (deprecated notice; peer `next <=15.5.2`) · github.com/cloudflare/vinext README + vinext.dev/compatibility ("Latest run: Nov 10, 2026… Next.js v16.2.6", "99.7% Supported pass rate") · opennextjs/opennextjs-cloudflare (repo moved; old URL 404) + opennext.js.org/cloudflare (+ get-started/bindings/howtos: env-vars, image, db) + npm `@opennextjs/cloudflare@1.20.16` (peer `>=15.5.29 <16 || >=16.4.5`; CHANGELOG 1.15.0 "Next 16 is now supported", 1.20.3 proxy.ts support) · pages/functions/bindings/ (2026-06-25) · workers/wrangler/configuration/ (2026-11-09) · workers/configuration/environment-variables/ (2026-08-21 — `nodejs_compat_populate_process_env` default from 2025-04-01) · pages/ (2026-08-25 — "Start new projects with Workers") · blog.cloudflare.com/vinext/ (2026-02-24).

**Runtime & data:** workers/runtime-apis/nodejs/ (2026-08-12 + crypto/fs/process/util/asynclocalstorage subpages — "All node:crypto APIs are fully supported… with the following exceptions"; VFS `/tmp` per-request; stub list incl. child_process/worker_threads/vm/http2) · workers/configuration/compatibility-flags/ (nodejs_compat v2; default from 2026-08-04) · workers/platform/limits/ (2026-10-29 — 128 MB; CPU 10 ms free/30 s default-5 min paid; wall-clock unlimited while client connected; 15 min cron; subrequests 50/1000; 6 simultaneous connections; 64 MiB script) · workers/platform/storage-options/ (2026-10-21 — D1 vs Hyperdrive vs DO guidance) · d1/platform/limits/ (2026-10-30 — 10 GB paid; single-threaded per DB; batch=transaction; 100 KB statement; 30 s query) + d1/worker-api/ + d1/reference/migrations/ · kv/platform/limits/ (2026-10-30 — 1 write/s per key; 25 MiB value) + kv/reference/faq/ + kv/concepts/how-kv-works/ (60 s propagation) · hyperdrive/ (2026-10-21 — Supabase listed; direct connection string advice) + examples/connect-to-postgres/postgres-drivers-and-libraries/prisma-orm/ (2026-10-15) + platform/limits/ + concepts/query-caching/ ("does not purge… when your application writes") · durable-objects/ + best-practices/websockets/ (2026-10-30 — hibernation) + platform/pricing/ · workers/runtime-apis/cache/ (2026-10-29 — per-datacenter, GET-only).

**Storage, async, Prisma, Socket.IO:** r2/api/workers/workers-api-reference/ (2026-11-04 — put httpMetadata) + r2/api/s3/presigned-urls/ (aws4fetch recommendation) + r2/api/s3/api/ + r2/platform/limits/ (5 GiB single PUT) + r2/buckets/public-buckets/ (custom domain same-account zone; caching) + r2/buckets/cors/ + r2/pricing/ (egress free) · queues/ + queues/platform/limits/ (128 KB; at-least-once) · workers/configuration/cron-triggers/ (min 1 min) · workflows/ (GA) · prisma.io/docs/guides/deployment/cloudflare-workers + orm/v7/prisma-client/deployment/edge/deploy-to-cloudflare + guides/v7/deployment/cloudflare-d1 ("transactions will be ignored and run as individual queries" — v6 D1 adapter) + accelerate (retires 2026-12-01) + ORM 8 guide (Hyperdrive example) · opennext.js.org/cloudflare/howtos/db (PrismaD1/PrismaPg wiring) · npm/GitHub for `@socket.io/cloudflare-adapter` → **404 (does not exist)**; `@socket.io/redis-adapter` et al. resolve 200 (control).

**Failed fetches (reported per rules):** `r2/buckets/custom-domains/` (404 — merged into public-buckets), `workers/workflows/` (404 — moved to /workflows/), legacy Prisma URLs (404 — docs restructured; current URLs found via llms.txt), `opennextjs/cloudflare` GitHub old path (404 — repo moved), GitHub API rate-limited (403; worked around via jsDelivr), socket.io adapter sources (404 — verified non-existent).

---

## Static-analysis vs execution disclaimer

All code findings above are from **static analysis** (read-only, per the strict execution rules). No build, deploy, `wrangler dev` run, or compatibility execution was performed — items marked UNVERIFIED/VERIFY (e.g., `AbortSignal.timeout` behavior under workerd, `headers()` coverage on static assets in OpenNext, exact Prisma 6.11 generator block for the engine-free client) are explicitly listed as Phase 1/5 verification steps. Where the documentation and installed versions disagree (OpenNext docs feature-table vs adapter changelog on `proxy.ts`; vinext README vs migration guide on supported versions), both positions are reported above.
