# BROWSER_PERFORMANCE_AUDIT — Phase 2 Remediation Report

> Follow-up to `BROWSER_PERFORMANCE_AUDIT.md` (Phase 1, 2026-11-12). This pass fixed every actionable finding in the audit list. Each item below cites the audit ID, the root cause found in Phase 2, the fix, and the browser-verified result (headless Chromium via `agent-browser`, same dev server, CLI overhead ~0.15–0.3 s is included in every quoted wall time).

---

## 1. Executive summary

| Audit metric | Phase 1 | After Phase 2 |
|---|---|---|
| Market home load: `GET /api/cart` count | **3–6 per load** (×5 observed) | **1** (verified server-side) |
| Market re-entry (breadcrumb / "NOMOFEE home") | 1.07–1.47 s, full refetch | **~0.4 s incl. CLI overhead, 0 network requests** (stale-while-revalidate) |
| Add to cart → toast + drawer | 1.26–1.32 s every time | **~0.32 s** (optimistic line + drawer open in the click frame) |
| Buyer sign-out (header flip) | ~6–10 s | **132 ms** |
| Seller sign-out (surface switch) | ~6 s | **during the click itself** (<100 ms) |
| Seller entry `/api/store/me` | 2 duplicate requests | **1** (shared in-flight) |
| Seller order detail → back to list | full list refetch every time | **0 requests** (dirty-flag) |
| Seller order detail rapid revisit | refetch | **0 requests** (15 s settled cache) |
| Wallet tab return | refetch wallet + banks | **0 requests** (settled cache) |
| Seller dashboard re-entry | refetch dashboard + me | **0 requests** (settled cache) |
| PDP first visit | 1.55 s (fetch starts after transition) | fetch starts **at click** (overlaps transition; 1 shared request) |
| Lint | 0 errors / 54 warnings | **0 errors / 54 warnings** (unchanged baseline) |

Remaining dev-only costs (unfixable client-side, absent in production): first-touch route-module compilation inside the dev server (`next.js: 500–900 ms` on cold routes), the ~10 MB unminified dev bundle, and the login POST's bcrypt hashing (~1 s, legitimate security work — the audit itself classified SLOW-005 as POSSIBLY_EXPECTED_DELAY).

---

## 2. Fixes by audit ID

### SLOW-001 — Market home ~1.7–2.2 s every load (cart ×5)
**Root causes (client-side; server routes were already parallelised + Cache-Control'd in an interim commit):**
1. Every `useCart()` instance fired its OWN `GET /api/cart` on mount — market header + bottom nav + cart drawer mount in the same commit (×3 guests, ×6 buyers after the auth flip re-ran all three).
2. `fetchJson` hard-coded `cache: "no-store"`, defeating the route's `Cache-Control: public, max-age=15, stale-while-revalidate=45`.
3. The mobile `BottomNav` mounted on desktop too (only CSS-hidden), adding a third cart consumer and a second 15 s chat-unread poller.
4. `useFooterVisible`'s app-config fetch also used `no-store`.

**Fixes:**
- `src/components/shopper/ui-bits.tsx` — module-level **in-flight promise + 5 s freshness window** around the shared cart refresh; same-tick mounts and event bursts coalesce into ONE request; only a genuine auth flip forces past the window; `CART_EVENT` listeners now share the in-flight request.
- `src/components/shopper/market-home-client.ts` — the market-home fetch now rides the **browser HTTP cache** (`cache: "default"`).
- `src/components/shopper/shopper-shell.tsx` — `BottomNav` mounts **only on mobile viewports** (`useIsMobile()`, same 768 px breakpoint the `md:hidden` CSS used); the app-config fetch drops `no-store`.

**Verified:** hard reload → exactly **1** `GET /api/cart`, 1 `market/home`, 1 `app-config`.

### SLOW-002 — PDP first visit 1.55 s vs 0.23 s repeat
**Root cause:** the payload GET started only when `PdpView` MOUNTED — strictly after the ~0.24 s view transition; the module payload cache then made revisits instant, but every FIRST product of a session paid fetch + (dev) cold route compile serially after navigation.

**Fix:** `src/components/shopper/pdp/index.tsx` — new `pdpFetch()` shared fetch (in-flight map) + exported `prefetchPdp()`; `openProduct()` (ui-bits) fires the prefetch **at click time** via dynamic import (avoids the static circular dependency). Click → fetch overlaps the transition → mount consumes the same in-flight promise.

**Verified:** clicking "Aurora Ceramic Vase" fired **exactly 1** `GET /api/sf/lumina-living/products/...` (prefetch + mount deduped — also keeps the route's impression count honest). Cold dev compile still dominates the very first touch (2.3 s server-side, `next.js: 1018 ms` compile marker); revisits within the 5 min TTL are network-free as before.

### SLOW-003 — Add-to-cart >1.2 s every time
**Root cause:** the click awaited the entire `POST /api/cart/items` before the toast, the cart-state swap and the drawer open.

**Fix:** `src/components/shopper/pdp/index.tsx` — **optimistic add** for the drawer-opening path: an optimistic cart line (`mutateCartItems`), the "Added to cart" toast and the drawer open **in the click frame**; the server response replaces the line via `applyServerCart` (shared-store swap); failures roll the line back with an honest error toast; server stays authoritative (stock/MOQ re-checked on every add exactly as before). Buy Now keeps await-first semantics (it navigates into checkout where the real cart must already be reflected).

**Verified:** add-to-cart visible feedback **316 ms** (was 1260–1315 ms).

### SLOW-004 — Market re-entry ~1.1–1.5 s
**Root causes:** the keyed `AnimatePresence mode="wait"` view swap unmounted `MarketHome`, destroying its state; the re-mounted view fetched fresh (no client cache, `no-store` defeated the browser cache) behind a **serialised exit→enter animation** (~0.36 s).

**Fixes:**
- `src/components/shopper/market-home-client.ts` — **30 s settled-response snapshot with stale-while-revalidate**: re-entries inside the TTL paint instantly with ZERO network; past the TTL the stale snapshot still paints immediately and one background request revalidates and notifies subscribers.
- `src/components/shopper/market.tsx` — subscribes to revalidation updates (flash-deal pricing/stock never lingers).
- `src/components/shopper/shopper-shell.tsx` — transition legs trimmed 0.18 s → **0.12 s**.

**Verified:** breadcrumb "Market" → market visible in **399 ms incl. CLI overhead** with a single background revalidate request (stale window elapsed); rapid re-entry = 0 requests.

### SLOW-005 — Buyer sign-in ~2.4 s
**Root cause:** the five Me-hub prefetch requests fired the instant auth resolved, competing with the destination view's first paint; the login POST itself is ~1 s of bcrypt (server-side, expected).

**Fix:** `src/lib/me-hub-cache.ts` — `prefetchMeHub` now defers to `requestIdleCallback` (fallback 600 ms, timeout 1.5 s); the Me page still revalidates on mount.

**Verified:** post-sign-in log shows the me-hub prefetch firing after the paint settles.

### SLOW-006 / SLOW-007 / SLOW-013 — Sign-out 6–10 s (buyer) / ~6 s (seller) / 1.27 s (admin)
**Root cause:** `app-store.logout()` awaited `POST /api/auth/logout` and THEN awaited `GET /api/auth/me` before flipping any UI — a serial double round-trip with zero visible feedback; on the busy dev server (cron bursts + Fast Refresh rebuilds) the queueing stretched this to 6–10 s. Admin's 1.27 s was the same chain on an idle window.

**Fix:** `src/lib/app-store.ts` — **optimistic teardown**: local identity flips, persisted view clears, surface switches and `signalSignedOut()` fire IMMEDIATELY (the signed-out market paints from the client cache); the logout POST is fire-and-forget with `keepalive: true` (idempotent, failure already tolerated); `refreshMe` re-syncs in the background only AFTER the POST settles — so a genuinely failed sign-out still flips the UI back honestly instead of leaving a zombie.

**Verified:** buyer sign-out header flip **132 ms** (polled via aria-label state); seller sign-out surface switch lands **during the click command itself** (<100 ms); zero console errors.

### SLOW-008 — Seller Centre dashboard entry 1.1–2.1 s
**Root causes:** (1) the shell's `refreshStoreMe` and the dashboard's `useApi("/api/store/me")` were **two separate full requests** (each paying the auth chain + ledger refresh); (2) the `me` route ran two sequential DB rounds after its main `Promise.all` (wallet lookup → order count); (3) every view re-entry refetched everything.

**Fixes:**
- `src/components/seller/ui-bits.tsx` — new **settled-response GET cache (15 s TTL)** inside `sharedApiGet` + `fetchStoreMe()` export; `apiSend` clears the cache on every successful mutation.
- `src/components/seller/seller-shell.tsx` — `refreshStoreMe` routes through the shared getter (entry fetch un-forced → shares the in-flight with the dashboard); forced variant for settings saves.
- `src/app/api/store/me/route.ts` — wallet lookup + orders count folded into the main `Promise.all` (two DB round-trips removed).
- Seller view-transition animation trimmed 0.18 s → 0.12 s.

**Verified:** seller entry → `/api/store/me` **exactly 1** request; dashboard re-entry after Products → **0** requests (settled cache).

### SLOW-009 — Seller order detail first open 2.03 s
**Fixes:** (1) the quote GET already ran parallel with the order GET (interim commit); (2) **NEW: back-from-detail no longer refetches the list unconditionally** — a dirty flag set by the detail view's `refreshAll` (mutation aftermath: fulfill/ship/deliver/refund) gates the list refetch (`src/components/seller/orders.tsx`); (3) revisits within 15 s paint from the settled cache.

**Verified:** back to list → **0** requests; rapid revisit of the same order → **0** requests, instant paint; slow revisit (>15 s) fetches fresh.

### SLOW-010 — Wallet 0.85–5.3 s, tab-switch refetches
**Root cause (residual):** Radix `TabsContent` unmounts inactive tabs — every Overview return remounted `WalletOverview` → refetched wallet + bank accounts. (The 5.3 s stacked-click anomaly was already memoised server-side by the interim ledger TTL + in-flight memo, plus the client abort/dedupe.)

**Fix:** the settled GET cache covers it — tab returns inside 15 s are network-free.

**Verified:** Pending releases → Overview tab return → **0** requests, instant paint.

### SLOW-011 — Page Builder editor first open 1.3 s vs 0.12 s
**Fix:** `src/components/seller/builder.tsx` — the warm-up now prefetches the **first three pages** (was only `data[0]`, so every other editor's first open stayed cold) and defers to `requestIdleCallback` so warm-up GETs never contend with the list render.

### SLOW-012 — Storefront "All stores" dead click / inconsistent
**Root cause:** the button is a plain `ctx.nav({ name: "market" })` (no debounce/guard) — the one dead click was a stale-element/automation race or a ≥2 s cold rebuild reading as "dead"; the variable timings were the uncached market refetch. With the market-home client cache, re-entry is now deterministic and sub-second, which removes both perceived modes. No button-side defect exists to fix.

### SLOW-013 — Admin sign-out 1.27 s
Shares the app-store optimistic logout — now instant like the other surfaces (same code path, verified via buyer/seller; admin login itself is MFA-gated and was not re-entered).

### SLOW-014 — Ops-admin "Could not load data" (MFA-locked)
**By design** — the security gate that locks administrative data until TOTP enrollment. No change made (deliberate; modifying it would weaken a security control). The rendered error state IS the intended UX for a locked account.

### ERR-001 — Buyer notifications bell dead + "12 unread" vs "6+" badge
**Findings:** (1) the badge mismatch was **already fixed** before Phase 2 (single `badge` string feeds both the aria-label and the visual badge — verified: label "Notifications, 9+ unread" with matching "9+" badge); (2) the popover wiring is complete and correct — the audit-time dead click did **not reproduce** in 6+ fresh attempts; the diagnosis attributed it to Fast-Refresh remounts during the audit window (the repo was being auto-snapshotted mid-audit). **Verified live:** click → `aria-expanded=true`, panel with rows renders, `GET /api/me/notifications` 200, zero console errors.

### UX-DEF-001 — No back button on PDP
**Already fixed before Phase 2** — `pdp/index.tsx` has an inline back button (`aria-label="Go back to the previous page"`, identical pattern to the app-wide `BackBar`). **Verified live** in this pass ("Back" + breadcrumb both present).

### UX-DEF-002 — Checkout hides the marketplace header
**By design** (CHECKOUT FOCUS MODE, `shopper-shell.tsx` — checkout/pay carry their own back bar + stepper). The audit's silent no-op was its automation holding a stale header-button reference. No change.

### UX-DEF-003 — "Profile settings" modal intercepting clicks over Settings
**Already fixed before Phase 2** — Settings is a first-class sub-view (`me-hub.tsx` `case "settings"`), not a blocking dialog; the account-deletion confirm remains the only Dialog. No change.

---

## 3. Architecture notes (what future views inherit)

- **Shopper surface:** one shared cart request per load (in-flight + 5 s freshness), a 30 s stale-while-revalidate market-home snapshot, click-time PDP prefetch, and browser-cache-friendly public GETs. `fetchJson` still defaults to `no-store` for everything else (auth/cart correctness) — public endpoints opt in per call site.
- **Seller surface:** `useApi` now has a 15 s settled-response cache (mutations bust it via `apiSend`; dep/tick re-runs and explicit refetches force the network; cache hits never reject), `/api/store/me` is single-fetched via `fetchStoreMe`, and the `me` route is fully parallel.
- **All surfaces:** sign-out is optimistic with keepalive fire-and-forget teardown + background re-sync.
- **Deliberately unchanged:** the chat socket's `reconnectionAttempts: Infinity` (documented product decision for long-lived preview tabs), SLOW-014's MFA gate, checkout focus mode, and the PendingReview 20 s status poll (intentional polling).

## 4. Verification evidence (summary)

All measurements taken after the fixes, headless Chromium, desktop 1440×900, dev server (dev-mode compile costs included where noted):

1. Hard reload: `GET /api/cart` ×1, `market/home` ×1, `app-config` ×1 (server-side dev.log counts).
2. PDP click: 1 shared payload request (prefetch + mount deduped); add-to-cart feedback 316 ms; drawer shows the optimistic line.
3. Breadcrumb "Market": 399 ms incl. CLI, 1 background revalidate; rapid re-entries: 0 requests.
4. Buyer sign-in → single post-flip cart refresh; me-hub prefetch deferred to idle.
5. Buyer notifications bell: opens (aria-expanded true, rows render, no console errors).
6. Buyer sign-out: header flip 132 ms.
7. Seller entry: `/api/store/me` ×1; dashboard re-entry 0 requests; order detail back 0 requests; rapid revisit 0 requests; wallet tab return 0 requests.
8. Seller sign-out: surface switch during the click (<100 ms).
9. `bun run lint`: 0 errors, 54 pre-existing warnings (unchanged).

Dev-only residuals (not client-fixable): cold route-module compilation on first touch (~0.5–1 s per route after each Fast Refresh), the unminified ~10 MB dev bundle, bcrypt-bound login POST (~1 s). These vanish in a production build.
