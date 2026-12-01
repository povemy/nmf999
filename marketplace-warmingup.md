# marketplace-warmingup.md — Issue Report

**Issue:** "Marketplace is warming up — We couldn't reach the marketplace service. Please try again in a moment." shown in the IDE preview panel
**Date:** 2026-11-19 · **Investigated:** 06:33–06:55 UTC · **Status:** RESOLVED and browser-verified; boot chain hardened so the same platform action self-heals
**Related:** `PREVIEW_STABILITY_FINAL_REPORT.md` (the preview-stability task whose architecture this incident ran on) · `PREVIEW_MODE_DOCUMENTATION.md` §6 (process management — updated with the new self-heal behavior)

---

## 1. Summary

After a sandbox platform reboot at 06:21 UTC, the IDE preview panel showed the marketplace homepage's hard-fail error screen ("Marketplace is warming up…") instead of marketplace content. The page itself loaded and hydrated (header/footer/icons all worked) — only the marketplace data call failed, so the shopper app rendered its `failed` state.

Investigation found **two independent, stacked faults**, both on the preview server (:3000, the production standalone build that serves the preview panel):

1. **Primary — the platform reboot stripped the standalone build's traced dependency store.** `.next-preview/standalone/node_modules` (where Turbopack emits the traced server externals, including `@prisma/client`) was deleted by the reboot's reprovisioning while `server.js` and all chunks remained — so the boot chain's "server.js exists" check passed, a fresh server was started, and **every DB-backed API route then failed at module load** with `Cannot find module '@prisma/client-2c3a283f134fdcb6'` (269 logged errors). `/api/market/home` returned HTTP 500 with a 0-byte body → the client rejected → the "warming up" screen.
2. **Secondary — a Postgres session-pool ceiling landmine, uncovered during the repair.** Both app servers (dev :3002 and preview :3000) each allowed `connection_limit=10` Prisma connections against a server-side cap of **15 sessions**; Prisma holds idle pool connections open, so the combined pools could lock in 15+ and every further connection attempt failed persistently with `FATAL: (EMAXCONNSESSION) max clients reached in session mode - pool_size: 15`. This fault pre-dated the incident (it was the landmine that the pre-reboot stack simply hadn't stepped on yet) and produced its own 500s on `/api/market/home` until fixed.

Both are fixed; the preview serves live marketplace data again (verified in a real browser), and the boot/respawn chain now detects a gutted build and rebuilds automatically — proven by live drills.

## 2. Symptom and where it renders

- UI: `src/components/shopper/market.tsx` — `MarketHome`'s `failed` state (`EmptyState` title "Marketplace is warming up", hint "We couldn't reach the marketplace service…", plus a Retry button).
- Trigger: `fetchMarketHome()` (`src/components/shopper/market-home-client.ts`) rejects on a **fresh load with no cached snapshot** — i.e. `GET /api/market/home` returned non-200 (or the fetch itself failed). On later re-entries a stale snapshot is kept on failure ("failures keep the stale paint"), which is why the error screen is a first-visit symptom.
- Notably: the page hydrates fine (this screen renders only after React hydration — header, icons, search all worked), so this was **not** a repeat of the platform-edge JS-chunk stall class from the previous investigation; the failure was purely the marketplace data API.

## 3. Incident timeline (all UTC, 2026-11-19)

| Time | Event |
|---|---|
| 03:28 | Production preview build created (`.next-preview`, incl. `standalone/node_modules` traced store — healthy at this point) |
| 03:21–04:06 | Previous verification window: preview served live DB data fine (browser-verified) |
| **06:21** | **Sandbox platform reboot** (uptime reset; all PIDs low/reset; root `node_modules` reprovisioned — every package dir mtime 06:21; `.next-preview/standalone/node_modules` stripped) |
| 06:21:52 | Boot chain (`bun run dev` → `ensure-preview-stack`) started a fresh preview server from the gutted build; the old "server.js exists" check passed |
| 06:22:02→06:48 | `⨯ Failed to load external module @prisma/client-…` on every DB-route request — **269 module-load errors** in `preview.log`; supervisor probe (`/api/sf/app-config`, DB-backed) failed and entered a **no-op respawn loop** (probe fails → respawn → start-preview refuses to double-start because the port is still answering → repeat) |
| ~06:2x–06:3x | User sighted "Marketplace is warming up" in the preview panel (first-visit fetch of `/api/market/home` → 500 → hard-fail state) |
| 06:33 | Investigation began: `curl /api/market/home` → **HTTP 500, 0 bytes, 3.5 ms** (module-level failure); dev tier :3002 same endpoint → **200, 13,071 bytes** (root `node_modules` healthy — contrast isolates the fault to the standalone build) |
| 06:36–06:38 | Rebuilt the preview (`bun run build:preview`) → module-load errors gone; DB routes then hit fault #2: **EMAXCONNSESSION** (22 logged occurrences) |
| 06:38 | `.env` surgical edit: `connection_limit=10` → `6` per process (6+6=12 ≤ 15 with headroom) + `pool_timeout=30`; both servers restarted with the new cap |
| 06:39–06:40 | `/api/market/home` → **200 (13,071 bytes)** on both tiers; browser-verified |
| 06:41–06:55 | Hardening + live drills (see §6/§7) |
| 06:54:16 | Final drill complete: gutted build + killed server **self-healed autonomously in 3m16s** (supervisor respawn → auto-rebuild → healthy) |

## 4. Root cause analysis

### 4.1 Fault #1 — reboot strips the standalone traced store (platform-side trigger, app-side blind spot)

Mechanism, verified from the build output itself:

- The standalone server chunks literally call `require("@prisma/client-2c3a283f134fdcb6")` — a Turbopack **hash-mangled external module name**. Such a name resolves only from the traced package store that `next build` emits at `.next-preview/standalone/node_modules/` (13 packages in a healthy build).
- After the 06:21 reboot that directory was **gone entirely** (confirmed: `ls .next-preview/standalone` showed only `.next-preview/`, `package.json`, `public`, `server.js`), while the root `node_modules` — against which the plain name would resolve — cannot satisfy the hash-mangled name. Result: `MODULE_NOT_FOUND` at first route-module load, forever, for every route importing `@/lib/db` (≈ the entire API surface).
- No app-side script deletes that directory (audited: `ensure-env.ts`, `start-preview.ts`, `preview-supervisor.sh` only remove their own pid/lock files). The deletion coincides exactly with the reboot's `node_modules` reprovision (root package mtimes 06:21) and is attributed to the platform's provisioning pipeline — the same class of root-owned, unobservable action as the gateway configuration (documented limitation in the prior audit).
- The app-side blind spot that turned it into a user-visible outage: `ensure-preview-stack.ts`/`start-preview.ts` validated only "server.js exists" — a gutted-but-present build passes that check, boots fine (the server binds its port — that's why the supervisor saw "answering"), and only fails per-request.

### 4.2 Fault #2 — Prisma pool ceiling (10 × 2 servers vs a 15-session server cap)

- `.env` `SUPABASE_DATABASE_URL` carried `connection_limit=10` (per Prisma process). Two always-on app servers (dev :3002 + preview :3000) → a combined potential of **20 connections** against the database side's **pool_size: 15** ("max clients reached in session mode").
- Prisma keeps idle pool connections open, so once the two pools collectively hold 15 sessions, every new connection fails **persistently** (not transiently): repeated curls confirmed 500s with `prisma:error … EMAXCONNSESSION` on `/api/market/home` (its uncached path issues a 9-parallel-query burst — the biggest connection appetite in the app; the route's own budget comment assumed "Supavisor session pool = 10", i.e. the design predates the two-server layout).
- This fault was live **immediately after the module store was repaired** and would have kept the "warming up" screen appearing intermittently even with fault #1 fixed.

### 4.3 Why the shopper UI shows THIS screen for a 500

`fetchJson` throws on non-OK responses; `MarketHome` sets `failed` on a first-load rejection → the EmptyState copy (a deliberately soft message for what is usually a transient startup state). With a persistent 500 it became a standing error screen with a manual Retry button.

## 5. Evidence log (verbatim excerpts, `preview.log`)

```
⨯ Error: Failed to load external module @prisma/client-2c3a283f134fdcb6:
   Error: Cannot find module '@prisma/client-2c3a283f134fdcb6'
Require stack:
- /home/z/my-project/.next-preview/standalone/.next-preview/server/chunks/[root-of-the-server]__0ovyxqmj9a71r._.js
- /home/z/my-project/.next-preview/standalone/.next-preview/server/chunks/[turbopack]_runtime.js
- /home/z/my-project/.next-preview/standalone/.next-preview/server/instrumentation.js
- /home/z/my-project/.next-preview/standalone/server.js
```
(269 occurrences from 06:21:52 onward — one stack per DB-route request; zero occurrences of this error before 06:21.)

```
Error in connector: Error querying the database: FATAL: (EMAXCONNSESSION)
max clients reached in session mode - max clients are limited to pool_size: 15
```
(22 occurrences, starting after the module store was repaired — fault #2.)

```
[preview-supervisor …] probe failed twice — respawning production preview server
[start-preview] port 3000 already answering — preview server already running; no double start.
```
(The no-op respawn loop — repeated ~every 20 s through the outage: the broken server was alive-but-listening, so the respawn could never replace it. Fixed, see §6.)

Measurements that isolated the causes:

| Probe | Result | Meaning |
|---|---|---|
| `curl :3000 /api/market/home` @06:33 | 500, **0 bytes**, 3.5 ms | Module-level failure — the route never executed (fault #1) |
| `curl :3002 /api/market/home` @06:33 | **200, 13,071 bytes** | Root `node_modules` + DB healthy → fault is standalone-build-specific |
| `curl :3000 /api/market/home` @06:38 (after rebuild) | 500, 102 bytes (`{"error":{"code":"INTERNAL"…}}`) | Route now executes; fails at query time (fault #2) |
| `curl :3000 /api/market/home` @06:39 (after pool fix) | **200, 13,071 bytes**, then 6.5 ms cached | Healthy |
| `.next-preview/standalone/node_modules` @06:33 | **absent** (build mtime 03:28, untouched) | Reboot stripped it; no app-side deleter exists |
| Root `node_modules/@prisma`, `.prisma/client` @06:33 | present, working (dev tier 200) | Client generation intact |

## 6. Fixes applied

**Restoration (06:36–06:40):**

1. `bun run build:preview` — recreated `.next-preview` incl. the traced store; module-load errors ceased.
2. `.env` (backed up first to `.env.bak-marketwarming`): `SUPABASE_DATABASE_URL` params `connection_limit=10` → **6**, added `pool_timeout=30`. Combined steady-state ceiling: 6 (dev) + 6 (preview) = 12 ≤ 15, with 3 sessions of headroom for transient clients (e.g. a one-off `prisma` CLI run). The 9-parallel market-home burst now queues briefly on 6 connections instead of demanding new server-side sessions. Both servers restarted to pick up the cap.

**Hardening — make the same platform action self-heal (06:41–06:50):**

3. NEW `scripts/lib/preview-build.ts` — shared `standaloneIntact()` (server.js **and** a non-empty traced store; a gutted build now fails this check) + `rebuildPreview()` (single-flight across processes via an atomic mkdir lock `/tmp/sm-preview-build.lock`, stale-lock expiry 15 min, bounded wait-then-build retry).
4. `scripts/ensure-preview-stack.ts` (boot path — what the platform reboot runs): store-gutted + port dark → **rebuilds automatically before starting the server**; store-gutted + port answering → loud actionable warning (never rebuilds under a live server — replacing `.next-preview` under a running process can crash it mid-chunk-read).
5. `scripts/start-preview.ts` (respawn path): same integrity check — refuses to spawn a server that would 500 every DB route; rebuilds first (safe here: nothing is serving from `.next-preview` at that point).
6. `scripts/preview-supervisor.sh`: **no-op respawn loop fixed** — before respawning, `kill_wedged_preview_server()` kills an alive-but-unhealthy server. Identity is verified twice (pidfile + `next-server` title, **plus** the target's `/proc/<pid>/environ` must contain `PORT=3000`) so the dev server (also titled `next-server`, on :3002) can never be collateral damage from pid reuse. Port-owner lookup via `ss` when the pidfile is stale.

**Bug found and fixed inside the hardening itself (honesty log):** the first version of the build-lock release used `rmSync(lock, { force: true })` — which **throws `ERR_FS_EISDIR` on a directory without `recursive: true`**, and the swallow-quietly catch turned every rebuild into a leaked lock. That leak wedged the first supervisor drill behind a phantom "in-flight build" (and dragged the dev tier down with it via the scheduler's respawn chain). Fixed with `recursive: true` in both removal sites, plus the wait-for-in-flight-builder behavior (bounded retry) instead of an immediate FATAL. All drills below were re-run against the fixed code.

## 7. Verification

Direct probes (final state):

| Check | Result |
|---|---|
| `curl :3000 /api/market/home` | 200, 13,071 B (1.6 s cold burst / 6.5 ms cached) |
| `curl :3002 /api/market/home` | 200 |
| `bun run preview:status` | supervisor alive · preview server alive · probe answering 200 |
| Ports | :3000 preview, :3002 dev, :3003 chat hub, :3005 scheduler — all listening |
| `bun run lint` | 0 errors (pre-existing warnings only) |

Browser (real Chromium, against :3000): homepage hydrates (`__APP_HYDRATED__` true), flash deals / trending / categories / priced products render, no "warming up" text, interactive controls present, zero console errors.

**Live drills (the platform's exact destructive action simulated):**

- **Drill A — boot-path self-heal** (gut store, port dark, run the boot chain): auto-detected gutted build → rebuilt (~23 s) → server started → `/api/market/home` 200. PASSED.
- **Drill B — runtime self-heal** (gut store, kill the server, stand back): supervisor probed, pacing expired, respawned → `start-preview` detected the gutted store → rebuilt → serving 200. **3m16s, zero human intervention.** PASSED. (The rebuild was also triggered once by the expiry-scheduler's own DEV_SUPERVISOR backstop during an earlier chaotic window — both independent recovery paths work.)
- Not live-drilled: the `kill_wedged_preview_server` branch itself (requires an alive-but-500ing server mid-incident). It is syntax-checked, and its identity guard was verified against the real processes (preview pid's environ carries `PORT=3000`; the dev server's does not). The respawn branch it feeds was live-verified by Drill B.

## 8. Remaining risks / notes

- The platform can strip the traced store again at any reboot — **by design now, that case self-heals** (Drills A/B). Cost: one ~20–60 s rebuild; during it the preview panel shows the gateway error page rather than a broken app.
- The supervisor's rapid-fail pacing (3 fast failures → 1 respawn/10 min) is the anti-thrash backstop; after a genuine rapid-fail chain it can delay an autonomous heal by up to 10 minutes. Manual shortcut anytime: `bun run preview:stop && bun run preview:start`.
- The "Marketplace is warming up" copy itself is intentionally soft; a persistent outage now surfaces through the supervisor's FATAL logs and the stack's own recovery rather than lingering silently.
- `.env.bak-marketwarming` holds the pre-change `.env` (only the DB URL pool params differed). Removal of the backup is safe once the new caps are accepted.
- The email-provider limitation noted in `PREVIEW_STABILITY_FINAL_REPORT.md` §7.3 is unrelated to this incident and unchanged (still expected/accepted until a provider is configured).

## 9. Files changed in this incident response

| File | Change |
|---|---|
| `.env` | DB pool params: `connection_limit=6`, `pool_timeout=30` (backup: `.env.bak-marketwarming`) |
| `scripts/lib/preview-build.ts` | NEW — integrity check + single-flight rebuild-with-lock |
| `scripts/ensure-preview-stack.ts` | Boot path: integrity check, auto-rebuild when dark; loud warn when answering-but-gutted |
| `scripts/start-preview.ts` | Respawn path: integrity check + rebuild before spawn; FATAL rather than spawn a 500ing server |
| `scripts/preview-supervisor.sh` | Kill wedged-but-listening server before respawn (double identity check incl. `PORT=3000` env); header comment updated |
| `PREVIEW_MODE_DOCUMENTATION.md` | §6 addendum: self-heal behavior + pool cap note |
| `.next-preview/` | Rebuilt (now includes the traced store) |

## 10. Verdict

The user-visible "Marketplace is warming up" screen was the correct rendering of a genuine server-side outage with two stacked causes: a platform reboot that stripped the standalone build's traced dependency store (making every DB route 500 at module load — invisible to the old "server.js exists" boot check), plus a latent Prisma pool ceiling (2 × 10 connections vs a 15-session server cap) that kept the 500s going after the rebuild. Both are fixed and verified end-to-end in a real browser; the boot/respawn chain now detects and rebuilds a gutted build autonomously, proven by live drills of the platform's exact destructive action.

*Report ends.*
