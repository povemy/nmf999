# PLAN — PHASE 1: Complete Webapp Browser Performance & Loading Audit

> Status: ACTIVE PLAN (Phase 1 — investigation & documentation only)
> Deliverable: `BROWSER_PERFORMANCE_AUDIT.md` (project root) — plus this plan file.
> Target application: NOMOFEE marketplace web app, `http://localhost:3000` (already running; verified via browser).

---

## 1. OBJECTIVE

Establish an accurate, reproducible **browser-experienced performance baseline** of every accessible page, view, component and interactive element, as an ordinary user would experience it. Anything that takes **more than 1.0 second** to become usable is documented individually in `BROWSER_PERFORMANCE_AUDIT.md`. Phase 2 will use the report to investigate root causes. **No optimization, code changes, or root-cause analysis happens in Phase 1.**

---

## 2. HARD COMPLIANCE CONSTRAINTS (verified before every phase)

| # | Rule | Enforcement during audit |
|---|------|--------------------------|
| 1 | Browser-only | All navigation/interaction via `agent-browser` CLI operating the rendered app. No other access path is used. |
| 2 | No lint/tests/static analysis | `bun run lint`, tests, and code analysis are NOT run in this phase. |
| 3 | No source inspection for discovery | No reading of source files, configs, or logs. Routes discovered exclusively by clicking through the rendered UI. |
| 4 | No terminal scripts / HTTP requests against the app | No `curl`/`wget` to app endpoints; no Node/DB scripts. The only terminal usage is the `agent-browser` CLI itself and wall-clock timestamps (`date +%s%3N`) that bracket browser commands. |
| 5 | No JS injection for measurements | `agent-browser eval` is NOT used to manufacture timings. Timing sources: command wall-clock brackets + browser-visible network panel (`agent-browser network requests`) used only as corroboration. |
| 6 | No environment manipulation | No throttling, no clearing storage to skew results, no viewport tricks mid-measurement. |
| 7 | Data preservation | No purchases, payments, refunds, payouts, publishes/unpublishes, deletes, settings changes, real messages/emails. Consequential forms are opened/inspected then closed without submit → recorded `SKIPPED` with reason. |
| 8 | Only permitted file writes | `BROWSER_PERFORMANCE_AUDIT.md` (and this plan file). No other project file is modified. |

---

## 3. ENVIRONMENT & SESSIONS

- **Browser**: Chromium (headless) driven by `agent-browser` CLI.
- **Viewport**: `1440×900` desktop for the full audit (recorded in report). 
- **Session strategy**: one sequential browser session (single-user realism, minimal background contention). Surfaces are switched through the app's own portal switcher / login forms — never by editing storage.
- **Accounts**: discovered **only through the UI** — the app exposes a "Development Test Accounts — Sandbox Only" disclosure on its login surfaces listing legitimate demo credentials. Roles to attempt, in order:
  1. **Public** — no account (signed-out shopper surface).
  2. **Buyer** — shopper-surface demo account if disclosed in the sign-in UI.
  3. **Seller** — seller demo account disclosed in the seller login UI.
  4. **Admin** — admin demo account disclosed in the admin login UI.
  - If a role's account is not obtainable through the UI, that role is audited only where reachable and marked `BLOCKED` in the report. No password guessing, no storage/session manipulation.
- **Credentials hygiene**: passwords are typed into the app's own login form but are never written into the report.

### Known app-shape facts (observed in browser during earlier legitimate sessions; to be re-verified live)
- Single-route SPA: the URL stays `/`; content switches are in-app views driven by the portal switcher (floating bottom-right button), header nav, and login surfaces. Deep-link query parameters (e.g. campaign/storefront links) exist but will only be tested if reachable via UI elements.
- Three surfaces: **Shopper** (public + buyer), **Seller** (Seller Centre), **Admin**. Each surface keeps its own view stack with headers/sidebars; all views render at `/`.

---

## 4. MEASUREMENT METHODOLOGY

### 4.1 Primary timing method (wall-clock bracket)
For every navigation or interaction:

```
t0=$(date +%s%3N)
agent-browser click @ref          # or: find role/text click
agent-browser wait --text "<usable marker>"     # or wait --load networkidle, or wait @element
t1=$(date +%s%3N)
ELAPSED_MS = t1 - t0
```

- `ELAPSED_MS` ≈ time from interaction start until the expected usable marker is present.
- Each `agent-browser` invocation carries ~0.1–0.2 s CLI overhead → all recorded durations are **approximate and labelled as such**; sub-second results are still PASS (overhead cannot push a genuinely instant action past 1 s in practice), and every **>1.0 s** result is re-tested once to confirm.

### 4.2 Corroboration (browser-visible network panel)
For pages that load slowly, `agent-browser network requests --filter api` lists the requests the page made with browser-reported timings. Used **only** to describe what was pending (e.g. "cart API still in flight when UI became usable"), never as a substitute for the usability measurement.

### 4.3 Definitions
- **Usable**: primary content visible; primary controls present and interactive; no blocking skeleton/spinner/blank area.
- **First visit**: first time the view opens in this browser session. **Repeat visit**: subsequent opens (in-app caches typically make these faster — both recorded).
- **Secondary content**: sections/widgets that finish loading after the primary view is usable (charts, reviews, galleries, balances, tables). Their extra delay is recorded separately when > 1 s.
- **Initial route loading** (full page load / hard reload) vs **in-page interaction** (view switches, dialogs, tabs) vs **secondary content loading** are measured and reported as distinct classes.

### 4.4 Classification (consistent with task spec)

| Observed | Class | Action |
|----------|-------|--------|
| ≤ 1.0 s | PASS | none |
| > 1.0 s | SLOW | individual `SLOW-###` entry |
| > 30 s | TIMEOUT | severe entry |
| error/failed | ERROR | Section 6 entry |
| access unavailable | BLOCKED | Section 7 entry |
| unsafe to execute | SKIPPED | Section 7 entry with reason |

Neutrality labels applied to each SLOW entry (no root-cause claims): `UNEXPLAINED_DELAY`, `POSSIBLY_EXPECTED_DELAY`, `REQUIRES_PRODUCT_DECISION`, `REPEATED_DELAY`, `INCONSISTENT_DELAY`.

---

## 5. COVERAGE MATRIX (discovery-driven; tick during execution)

### A. PUBLIC (signed-out shopper surface)
- [ ] Homepage: hero/promo carousel, section shells, quick access, footer
- [ ] Header: search (+ suggestions), category menu, wishlist, cart drawer, sign-in entry, portal switcher
- [ ] Market sections: Flash Deals, Popular Products, Featured Stores, Vouchers, New Arrivals, More destinations
- [ ] Category browse (list + any filters/sort)
- [ ] Search flow (type → suggestions → results; sort/filter/pagination)
- [ ] Product detail page (gallery, variants, add-to-cart, seller card, reviews, related)
- [ ] Storefront (store pages/tabs if present, its products)
- [ ] Campaign/promotion landing if reachable via UI
- [ ] Track-my-order form (inspect only — submission sends real email → SKIPPED)
- [ ] Help & chat entry (read-only)
- [ ] Login / registration / password-recovery panels (open, inspect; no submission)
- [ ] Footer links; PWA install hint if shown
- [ ] Affiliate/campaign landing if reachable via a visible link

### B. BUYER (signed-in shopper)
- [ ] Sign-in via demo account; signed-in header state
- [ ] Me hub: profile, orders, wallet, wishlist, notifications, addresses, security/password (forms opened, not saved)
- [ ] Order history + order detail (existing demo orders)
- [ ] Cart drawer: quantities, selection, remove (reversible edits only)
- [ ] Checkout: steps up to payment method selection — **no payment submission**
- [ ] Address add form opened, not saved (data creation) → SKIPPED submit
- [ ] Messages/chat thread open, no sending
- [ ] Notifications panel; wallet & transactions (read-only)
- [ ] Sign-out timing

### C. SELLER (Seller Centre)
- [ ] Seller sign-in via demo account (incl. "Continue as Seller" chooser timing)
- [ ] Dashboard: performance widgets, pending actions, low stock, latest orders (+ drill-in)
- [ ] Insights (charts, ranges — observe secondary chart loading)
- [ ] Imports & Publish (tabs/dialogs opened, nothing published)
- [ ] Products list (search/filter/sort/pagination; edit drawer opened, no save)
- [ ] Orders list + order detail (fulfilment dialogs opened, nothing fulfilled)
- [ ] Messages (read-only)
- [ ] SEO view; Wallet & Payouts (balance, transactions; payout dialog opened, not requested)
- [ ] Page Builder (sections listed; editor opened; nothing saved/published)
- [ ] Coupons / Vouchers (lists; create dialogs opened, not created)
- [ ] Affiliate (tabs)
- [ ] Integrations (keys/pixels — view only)
- [ ] Store Settings (all tabs view-only, no save)
- [ ] Notifications popover; "View storefront" cross-link; sign-out

### D. ADMIN
- [ ] Admin sign-in via demo account
- [ ] Dashboard (KPIs, charts, tables — note secondary widget loading)
- [ ] Users / buyers / sellers management (tables, search, detail drawers — no bans/edits)
- [ ] Products moderation (list, detail — no approve/reject)
- [ ] Categories; Orders (+ detail); Payments/transactions/wallets; Commission; Affiliate
- [ ] Vouchers & promotions; Campaigns; Homepage/content management
- [ ] Reviews & ratings moderation (no actions)
- [ ] Notifications; Reports/analytics (charts, date filters)
- [ ] System settings (view only — no saves)
- [ ] Sign-out

Every view discovered via sidebars/menus/tabs/cards is added to the inventory even if not listed above. Anything reachable but not safely testable → `SKIPPED`; anything unreachable → `BLOCKED`.

---

## 6. CLICK-BY-CLICK PROTOCOL (applied on every view)

1. `agent-browser snapshot -i -c` → inventory of interactive elements (refs + accessible names).
2. For each safe control: bracket-click → wait for the expected usable marker → record `ELAPSED_MS`, loading state observed (spinner/skeleton/blank/instant), and the exact accessible name of the control.
3. If a new view opens: measure it as a route visit, then continue its protocol, then return to the originating view.
4. After primary content is usable, scroll through the page; note any late-loading sections and time them.
5. Mark >1.0 s observations for one repeat test (Phase F).

---

## 7. DATA CAPTURE (running notes)

Maintained in `/tmp/audit/` scratch notes during execution (not project files), then merged into the report:

- **Route inventory row**: `ID | Role | Page name | Actual route/URL observed | Visited | Load duration (first/repeat) | Result | Notes`
- **Interaction row**: `Page | Element (exact accessible name) | Type | Duration | Loading state | Result | Notes`
- **SLOW block**: per task-specified field table (role, source page/route, destination, exact element, first/repeat observation, duration, loading state, when usable, reproducibility, classification, UX narrative).

ID schemes: routes `PUB-##`, `BUY-##`, `SEL-##`, `ADM-##`; issues `SLOW-001…`, errors `ERR-##`.

---

## 8. EXECUTION SEQUENCE

1. **Phase A — Setup & baseline**: launch browser, set viewport, warm up app, measure initial homepage load (first + repeat), snapshot nav inventory.
2. **Phase B — Public audit** (Section 5.A checklist) incl. sign-in dialog open/close, registration tab, recovery link (no submits).
3. **Phase C — Buyer audit** (5.B) via demo shopper account; end with sign-out.
4. **Phase D — Seller audit** (5.C) via demo seller account; end with sign-out.
5. **Phase E — Admin audit** (5.D) via demo admin account; end with sign-out.
6. **Phase F — Re-verification**: repeat every SLOW observation once under the same conditions; record both values.
7. **Phase G — Report assembly**: merge inventories, compute totals for Section 2, write all 9 sections of `BROWSER_PERFORMANCE_AUDIT.md`, review for gaps/inconsistencies.

---

## 9. MEASUREMENT LIMITATIONS (to be stated in the report)

- Wall-clock brackets include ~0.1–0.2 s `agent-browser` CLI overhead per command → durations are approximate; borderline results are re-tested.
- Headless Chromium may render/paint slightly differently from interactive desktop browsers.
- Single sequential session used to avoid artificial concurrency; the app's own background jobs may still add variance between runs.
- Single-route SPA: the URL rarely changes; "routes" are logical in-app views, recorded with the actually observed URL (`/` plus any query parameters the UI produced).
- Cold-start (first browser launch + first app load) includes browser-automation startup and is measured but reported separately from warm loads.

---

## 10. SUCCESS CRITERIA FOR PHASE 1

- Every role obtainable through the UI is audited end-to-end; every view reachable in each audited role appears in the route inventory.
- Every safe interactive element on audited views has been clicked and timed at least once.
- Every >1.0 s usability delay has a `SLOW-###` entry with repeat observation where safe.
- `BROWSER_PERFORMANCE_AUDIT.md` contains Sections 1–9 with totals computed from actual records, and an explicit Phase 2 handover stating that no root-cause investigation or optimization was performed in Phase 1.
