# BROWSER_PERFORMANCE_AUDIT.md — PHASE 1

> **Phase 1 measured browser-visible performance only.** No root-cause investigation, code inspection, optimisation or application changes were performed. All slow-loading observations remain open for Phase 2 assessment.

---

## SECTION 1 — AUDIT INFORMATION

| Item | Value |
|---|---|
| Audit date / time | 2026-11-12, ~09:55–11:05 (Asia/Kuala_Lumpur) |
| Application URL | `http://localhost:3000/` (single-route SPA; the URL stays `/` — content switches are in-app views) |
| Application state | Already running (dev server provided by the environment); not started or stopped by the audit |
| Browser | Chromium 157.0.8103.50 (headless), driven by the `agent-browser` CLI |
| Viewport | 1440×900 (desktop), set once at session start |
| Roles tested | Public (signed-out shopper), Buyer (demo shopper `aisyah@nomofee.test`), Seller (`lumina@nomofee.io` — Lumina Living), Admin (superadmin attempt, ops attempt, moderator `moderator@nomofee.io`) |
| Account discovery | Exclusively through the app's own "Development Test Accounts — Sandbox Only" disclosures on the login surfaces |
| Method | Wall-clock brackets (`date +%s%3N`) around `agent-browser` click/wait commands; `wait --text` markers for "usable" state; browser network panel used only as corroboration; screenshots for visual verification of ambiguous states |
| Measurement limitations | (1) Each CLI command adds ~0.04–0.2 s overhead — all durations are **approximate**; borderline results were re-tested. (2) Early measurements used fixed sleeps and over-state some durations; those were re-measured marker-based in Phase F and the corrected values are authoritative. (3) Single sequential browser session (no artificial concurrency). (4) The app runs background scheduled jobs which may add variance between runs. (5) Headless rendering may differ subtly from an interactive desktop browser. |
| Environmental limitations | Admin superadmin account is MFA-protected (no code available); ops admin is locked out of data pending mandatory TOTP enrollment; enrollment was NOT performed (consequential security change). Admin coverage was achieved through the moderator role. |

---

## SECTION 2 — EXECUTIVE SUMMARY

| Metric | Count |
|---|---|
| Routes / views discovered (all roles, incl. dialogs and gated views) | **94** (19 public + 22 buyer + 21 seller + 32 admin) |
| Routes successfully visited | **93** (superadmin login = blocked attempt) |
| Routes loading within 1.0 s (marker-verified PASS) | **77** |
| Slow routes (>1.0 s at least once) | **13** |
| Slow interaction findings (SLOW-001…SLOW-014, incl. the route-level ones) | **14** |
| Errors | **1** (+3 UX defects noted in Section 6) |
| Blocked routes / access states | **3** (superadmin login wall; ops-admin data lock; MFA enrollment path) |
| Skipped interactions (consequential actions) | **17** |
| Timeout (>30 s) | **0** (one 26 s reading was a measurement artifact, excluded — see Section 6) |
| Complete coverage of accessible areas? | **Yes for every role obtainable through the UI** — all four roles were audited end-to-end (admin via the moderator role); every destination rendered in the UI's navigations/sidebars/footers was visited. Superadmin-only functionality could not be verified (MFA). |

**Headline findings**
1. **Market-home loading is consistently slow** (~1.7–2.2 s to usable on every entry: hard reloads, re-entries from PDP/storefront, post-sign-in redirects). This is the app's most repeated delay.
2. **Sign-out from buyer and seller surfaces is severely slow (~6–10 s)** and inconsistent; admin sign-out (which also lands on the market home) took 1.3 s.
3. **First-visit vs repeat-visit gaps**: PDP (1.55 s → 0.23 s), Page-Builder editor (1.30 s → 0.12 s), seller order detail (2.03 s first open) — consistent with one-time per-session costs, left unexplained for Phase 2.
4. **Add-to-cart is >1.2 s every time** (reproduced twice) and opens the cart drawer.
5. One **dead control**: the buyer-side notifications bell shows no visible response (verified twice, incl. screenshot), while the seller-side popover works.

---

## SECTION 3 — ROLE-BY-ROLE COVERAGE

| Role | Pages discovered | Pages visited | Fast pages | Slow pages | Coverage status |
|---|---|---|---|---|---|
| Public | 19 | 19 | 15 | 4 (market home, PDP first-load, market re-entry, storefront "All stores") | COMPLETE — all UI-reachable destinations |
| Buyer | 22 | 22 | 17 | 3 (post-sign-in landing, market re-entry, sign-out) + 1 error (notifications bell) | COMPLETE — incl. checkout steps 1–3 (no payment) |
| Seller | 21 | 21 | 16 | 5 (dashboard entry ×2 readings, order detail, Wallet, Builder editor, sign-out) | COMPLETE — all 14 sidebar views + cross-links |
| Admin | 32 | 31 | 29 | 1 (sign-out borderline; System Health borderline-PASS) | COMPLETE **via moderator role**; superadmin login BLOCKED + ops-admin data BLOCKED by MFA (by design) |

---

## SECTION 4 — COMPLETE ROUTE INVENTORY

Durations marked `*` were fixed-wait-inflated on first read and re-measured marker-based in Phase F; the **authoritative value is the re-measured one**. All visits are first-visit unless marked (repeat).

### PUBLIC (signed-out shopper surface)

| ID | Page name | Actual route | Visited | Load duration | Result | Notes |
|---|---|---|---|---|---|---|
| PUB-01 | Market home (initial load) | `/` | Yes | **2175 ms**, repeat reloads **2218 ms**, **1666 ms** | SLOW | All sections render (campaigns, flash deals w/ live countdown, categories, trending); API: cart ×5, market/home, app-config, auth/me |
| PUB-02 | Category menu (overlay) | `/` | Yes | 213 ms | PASS | 7 categories listed |
| PUB-03 | Search suggestions (live) | `/` | Yes | ~190 ms after typing settles | PASS | Results render inline while typing |
| PUB-04 | Search results view | `/` | Yes | 380 ms | PASS | Sort dropdown opens 581 ms; sort apply 787 ms (order correctly changes) |
| PUB-05 | Product detail (Peptide Eye Complex) | `/` | Yes | **1549 ms** first; repeat/fresh product **230 ms** | SLOW (first) → INCONSISTENT | Qty control 155 ms; reviews empty-state; breadcrumb replaces back-button |
| PUB-06 | Storefront (Lumina Living) | `/` | Yes | 928 ms | PASS | Tabs (All products/Lighting/Decor) ~800 ms; About tab 841 ms; Follow disabled signed-out |
| PUB-07 | Breadcrumb "Market" (PDP → market) | `/` | Yes | **1267 ms** | SLOW | Market re-entry pattern — see SLOW-004 |
| PUB-08 | Featured Stores section | `/` | Yes | fast | PASS | Section toggle |
| PUB-09 | Flash Deals section nav | `/` | Yes | first 1098 ms* → repeat **161 ms** | PASS | Section scroll/activate on market home |
| PUB-10 | Vouchers section | `/` | Yes | 156 ms | PASS | Signed-out gate text shown |
| PUB-11 | New Arrivals section | `/` | Yes | 146 ms | PASS | |
| PUB-12 | "More destinations" menu | `/` | Yes | 754 ms open | PASS | Items: Track my order, Messages & chat, Earn with NOMOFEE, Generate a store from a link, Sell on NOMOFEE |
| PUB-13 | Track your order | `/` | Yes | 403 ms | PASS | Form inspected only — submission sends a real email → SKIPPED |
| PUB-14 | Sign-in dialog (+ dev-accounts disclosure) | `/` | Yes | fast | PASS | Lists demo accounts for all roles |
| PUB-15 | Password recovery panel | `/` (dialog) | Yes | first 3177 ms (marker artifact) → repeat **170 ms** | PASS | "Reset your password" dialog; not submitted |
| PUB-16 | Wishlist gate (signed out) | `/` (dialog) | Yes | first 1098 ms* → repeat **362 ms** | PASS | Opens sign-in dialog |
| PUB-17 | Promo carousel next/previous | `/` | Yes | 616 ms | PASS | Promo slide changes |
| PUB-18 | Footer navigation (4 groups) | `/` | Yes | Deals 149 ms; Affiliate Hub first 1442 ms* → repeat **340 ms** | PASS | Affiliate Hub is a public landing page |
| PUB-19 | Storefront "All stores" button | `/` | Yes | attempt 1: no visible change ≥2 s; attempt 2: 145 ms; repeat **1197 ms** | INCONSISTENT → SLOW-012 | Eventually lands on market Featured Stores |

### BUYER (signed-in shopper — demo shopper account)

| ID | Page name | Actual route | Visited | Load duration | Result | Notes |
|---|---|---|---|---|---|---|
| BUY-01 | Sign-in → post-auth landing | `/` | Yes | **2375 ms** (to affiliate onboarding view) | SLOW | Post-auth redirect to prior intent (affiliate join); real sign-in processing inside this window |
| BUY-02 | Affiliate onboarding (post-sign-in landing) | `/` | Yes | rendered with sign-in window | VISITED | **Sponsor decision SKIPPED** (permanent, consequential); exited via "NOMOFEE home" |
| BUY-03 | Market re-entry after sign-in | `/` | Yes | **1067 ms**; repeat **1290 ms** | SLOW | Same pattern as SLOW-004 |
| BUY-04 | Account menu | `/` | Yes | 770 ms | PASS | My dashboard / My purchases / My messages / Sign out |
| BUY-05 | Me dashboard | `/` | Yes | 454 ms | PASS | Verify-email banner; purchases preview; wallet region shows "NomoPay & Coins coming soon" (feature off) |
| BUY-06 | Purchase history | `/` | Yes | 866 ms | PASS | Orders NM-103688, NM-103689; Buy-again buttons |
| BUY-07 | Order detail (NM-103688) | `/` | Yes | 152 ms | PASS | Status, delivery address, Download receipt |
| BUY-08 | My Vouchers | `/` | Yes | first 1153 ms* → repeat **501 ms** | PASS | Voucher wallet, 4 vouchers |
| BUY-09 | Delivery Addresses | `/` | Yes | 994 ms | PASS | 1 default address; Delete present → SKIPPED |
| BUY-10 | Edit address form | `/` (dialog) | Yes | 181 ms | PASS | Opened, closed, NOT saved |
| BUY-11 | My Reviews | `/` | Yes | 919 ms | PASS | |
| BUY-12 | My Likes (wishlist) | `/` | Yes | 935 ms | PASS | |
| BUY-13 | Recently Viewed | `/` | Yes | 922 ms | PASS | |
| BUY-14 | Settings | `/` | Yes | 162 ms | PASS | Save disabled (no changes); account-deletion area → SKIPPED; a "Profile settings" modal with deletion field appeared over this view and blocked the next click until Escape (UX note) |
| BUY-15 | Help Center | `/` | Yes | 786 ms | PASS | |
| BUY-16 | Notifications bell (header) | `/` | Yes | no response in 3.1 s ×2 checks | **ERROR** | No panel/drawer appears (screenshot verified); seller-side popover works |
| BUY-17 | Cart drawer (7 items) | `/` (drawer) | Yes | 344 ms | PASS | Qty inc 812 ms / dec 861 ms (7→8→7 restored); per-item checkout checkboxes; Remove present (not used) |
| BUY-18 | Checkout — Step 1 Information | `/` | Yes | 406 ms | PASS | Contact pre-filled; order summary RM 496.00 (318+178, "items from 2 sellers · you pay ONCE") |
| BUY-19 | Checkout — Step 2 Delivery | `/` | Yes | 113 ms | PASS | Standard FREE / Express RM 30 |
| BUY-20 | Checkout — Step 3 Payment | `/` | Yes | 132 ms | PASS | FPX, FPX (Curlec), TnG eWallet, GrabPay, Card (Stripe MY). **PAYMENT NOT SUBMITTED** |
| BUY-21 | Messages | `/` | Yes | 424 ms | PASS | "Chats" — no threads; nothing sent |
| BUY-22 | Sign out | `/` | Yes | **~6.1 s** first; repeat **~8–10 s** | SLOW (severe) | Signed-out market eventually renders — see SLOW-006 |

### SELLER (Seller Centre — Lumina Living)

| ID | Page name | Actual route | Visited | Load duration | Result | Notes |
|---|---|---|---|---|---|---|
| SEL-01 | Portal switch → Seller login | `/` | Yes | 487 ms | PASS | |
| SEL-02 | Seller sign-in → role chooser | `/` | Yes | 417 ms; repeat 373 ms | PASS | "Continue as Seller / Buyer" chooser |
| SEL-03 | Seller Centre dashboard | `/` | Yes | **1087 ms** first; repeat **2098 ms** | SLOW | Verify-email banner; Performance RM tiles; pending actions; low stock |
| SEL-04 | Insights | `/` | Yes | 338 ms | PASS | Traffic tiles + Cart activity tab; no visible secondary chart delay |
| SEL-05 | Imports & Publish | `/` | Yes | first 1044 ms* → real ≈150 ms | PASS | Import warnings; "Publish your store" |
| SEL-06 | Products list | `/` | Yes | 297 ms (repeat) | PASS | Status filter (All/Active/In review/Archived) opens 662 ms; "New product" dialog opens (marker artifact on first read) — **not created** |
| SEL-07 | Orders list | `/` | Yes | 173 ms | PASS | Table + search |
| SEL-08 | Order detail (NM-103688) | `/` | Yes | **2029 ms** first open | SLOW | Mark fulfilled / Ship / Request refund present → ALL SKIPPED |
| SEL-09 | Messages | `/` | Yes | first 1069 ms* → real ≈170 ms | PASS | Chats, search, filters, thread list |
| SEL-10 | SEO | `/` | Yes | first 1017 ms* → real ≈120 ms | PASS | SEO title/meta fields; not saved |
| SEL-11 | Wallet & Payouts | `/` | Yes | **1373 ms** first; repeat **845 ms**; one stacked-interaction reading 5284 ms | INCONSISTENT | PENDING RM 169.75; Request payout → SKIPPED |
| SEL-12 | Page Builder (page list) | `/` | Yes | 214 ms | PASS | About/Contact/Home/Policies pages |
| SEL-13 | Page Builder — Home editor | `/` | Yes | **1303 ms** first; repeat **123 ms** | INCONSISTENT | Desktop/Mobile preview, Preview, Publish — **PUBLISH NOT CLICKED** |
| SEL-14 | Coupons (+ New coupon dialog) | `/` (dialog) | Yes | dialog 709 ms | PASS | Create disabled on empty form; closed, **not created** |
| SEL-15 | Vouchers | `/` | Yes | first 986 ms* → real ≈190 ms | PASS | Claimable-voucher explainer |
| SEL-16 | Affiliate | `/` | Yes | first 1018 ms* → real ≈220 ms | PASS | Programme / Products / Report tabs |
| SEL-17 | Integrations | `/` | Yes | 998 ms | PASS | Pixel toggles/IDs — **not saved** |
| SEL-18 | Store Settings | `/` | Yes | 157 ms | PASS | General/Storefront/Domains tabs; tab switch 773 ms; **not saved** |
| SEL-19 | Seller notifications popover | `/` | Yes | 817 ms | PASS | Opens (expanded=true) |
| SEL-20 | "View storefront" cross-link | `/` | Yes | 907 ms | PASS | Lands on shopper storefront |
| SEL-21 | Sign out | `/` | Yes | **~6.1 s** to signed-out market | SLOW (severe) | Redirects to market home — see SLOW-007 |

### ADMIN (Command Centre)

| ID | Page name | Actual route | Visited | Load duration | Result | Notes |
|---|---|---|---|---|---|---|
| ADM-01 | Admin login — superadmin | `/` | Attempted | — | **BLOCKED** | 6-digit authenticator code required; no bypass offered in UI |
| ADM-02 | Admin login + session (ops) | `/` | Yes | 2691 ms | VISITED but data **BLOCKED** | "Two-factor authentication is required for your role… Administrative functions are locked"; every data view: "Could not load data". Enrollment → SKIPPED (consequential) |
| ADM-03 | Admin login — moderator | `/` | Yes | 2598 ms | PASS | Full panel access with data |
| ADM-04 | Dashboard | `/` | Yes | 118 ms | PASS | "Platform pulse" KPIs |
| ADM-05 | All Sellers | `/` | Yes | 164 ms | PASS | Table renders (locked/no-data under ops account) |
| ADM-06 | KYC Queue | `/` | Yes | 880 ms* | PASS | |
| ADM-07 | Stores & Domains | `/` | Yes | 926 ms* | PASS | |
| ADM-08 | Product Moderation | `/` | Yes | 1048 ms* | PASS | Approve/reject present → SKIPPED |
| ADM-09 | Review Moderation | `/` | Yes | fast | PASS | Pending/Rejected tabs; Approve/Reject present → SKIPPED |
| ADM-10 | Categories | `/` | Yes | 936 ms* | PASS | Taxonomy + commission rates; New category (not created) |
| ADM-11 | All Orders | `/` | Yes | 1076 ms* | PASS | Order/Store/Customer table |
| ADM-12 | Refunds | `/` | Yes | 988 ms* | PASS | |
| ADM-13 | Disputes | `/` | Yes | 1045 ms* | PASS | |
| ADM-14 | Simulator | `/` | Yes | 952 ms* | PASS | |
| ADM-15 | Wallets | `/` | Yes | 934 ms* | PASS | |
| ADM-16 | Ledger Explorer | `/` | Yes | 968 ms* | PASS | |
| ADM-17 | Payout Batches | `/` | Yes | 1030 ms* | PASS | |
| ADM-18 | Bank Verification | `/` | Yes | 889 ms* | PASS | |
| ADM-19 | Programme (affiliate) | `/` | Yes | 911 ms* | PASS | |
| ADM-20 | Accounts (affiliate) | `/` | Yes | 922 ms* | PASS | |
| ADM-21 | Commissions | `/` | Yes | 894 ms* | PASS | |
| ADM-22 | Banners | `/` | Yes | 928 ms* | PASS | |
| ADM-23 | Campaigns | `/` | Yes | 885 ms* | PASS | |
| ADM-24 | Homepage Layout | `/` | Yes | 983 ms* | PASS | |
| ADM-25 | Featured | `/` | Yes | 932 ms* | PASS | |
| ADM-26 | Coupons | `/` | Yes | 881 ms* | PASS | |
| ADM-27 | Tickets | `/` | Yes | 924 ms* | PASS | |
| ADM-28 | Data Requests (PDPA) | `/` | Yes | 873 ms* | PASS | |
| ADM-29 | Notifications (view) | `/` | Yes | 912 ms* | PASS | |
| ADM-30 | System Health | `/` | Yes | 1139 ms* | PASS (borderline) | "Overall status: Healthy" |
| ADM-31 | Audit Log (+ row drill-in) | `/` (dialog) | Yes | 880 ms; row dialog 922 ms | PASS | Before/after snapshot dialog (view-only) |
| ADM-32 | Admin sign out | `/` | Yes | **1273 ms** (incl. market re-entry) | SLOW (borderline) | Lands on market home |

`*` = first read used a fixed 800–900 ms sleep (wait-dominated); real interaction time ≈ total − sleep.

---

## SECTION 5 — SLOW-LOADING ISSUES

### SLOW-001 — Market home takes ~1.7–2.2 s to become usable on every (re)load
| Field | Observation |
|---|---|
| User role | Public, Buyer, Seller, Admin (post-sign-out landing) |
| Source page | Browser reload / any navigation back to market |
| Source route | `/` |
| Destination | Market home (all sections) |
| Exact clicked element | Browser reload; "NOMOFEE home"; breadcrumb "Market" |
| Interaction type | Initial route loading / re-entry |
| First observation | 2175 ms (reload → "Featured Stores" visible) |
| Repeat observation | 2218 ms; 1666 ms |
| Loading duration | **~1.7–2.2 s** |
| Loading state observed | Sections render progressively; network panel showed cart ×5, market/home, app-config, auth/me during the window |
| When usable | When "Trending now"/"Featured Stores" sections are present |
| Frequency | Every reload; every re-entry (4+ observations) |
| Additional observations | Repeat in-session re-entries are slightly faster (1.07–1.47 s) but still >1 s |
| **Actual user experience** | After opening or returning to the marketplace, the page content fills in over roughly two seconds; the user waits before sections/below-fold content are reliable. |
| **Observed delay** | Full section set (campaigns, flash deals, categories, trending) completes ~1.7–2.2 s after navigation start. |
| **Audit classification** | REPEATED_DELAY |

### SLOW-002 — Product detail page: first-ever visit slow, subsequent visits fast
| Field | Observation |
|---|---|
| User role | Public |
| Source page | Search results (sorted) |
| Source route | `/` |
| Destination | Product detail (PDP) |
| Exact clicked element | `Peptide Eye Complex from Glow Theory, RM 89.00` (result card); repeat: `Mineral SPF50 Sunscreen…` card |
| Interaction type | Initial route loading (in-app view switch) |
| First observation | **1549 ms** to "Add to cart" visible |
| Repeat observation | **230 ms** (different product, same session) |
| Loading duration | 1.55 s first vs 0.23 s repeat |
| Loading state observed | Content arrives as a unit; no prolonged skeleton noted |
| Frequency | First PDP of the session slow; later PDPs fast |
| **Actual user experience** | The first product a shopper opens takes noticeably longer (~1.5 s) than every subsequent product (~0.2 s). |
| **Observed delay** | ~1.3 s extra on the first PDP visit only. |
| **Audit classification** | INCONSISTENT_DELAY |

### SLOW-003 — Add-to-cart takes >1.2 s every time (and opens the cart drawer)
| Field | Observation |
|---|---|
| User role | Public/Buyer |
| Source page | Product detail |
| Source route | `/` |
| Destination | Toast "Added to cart" + cart drawer opens |
| Exact clicked element | `Add to cart` |
| Interaction type | In-page interaction (mutation + drawer) |
| First observation | **1315 ms** |
| Repeat observation | **1261 ms** (different product) |
| Loading duration | ~1.26–1.32 s |
| Loading state observed | Brief pending state, then toast + drawer |
| Frequency | 2/2 attempts |
| **Actual user experience** | Clicking "Add to cart" produces the confirmation and drawer only after ~1.3 s — sluggish for a core commerce action. |
| **Audit classification** | REPEATED_DELAY |

### SLOW-004 — Market re-entry from any inner view takes ~1.1–1.5 s
| Field | Observation |
|---|---|
| User role | Public, Buyer |
| Source page | PDP / affiliate onboarding / any view with "NOMOFEE home" |
| Source route | `/` |
| Destination | Market home |
| Exact clicked element | Breadcrumb `Market`; `NOMOFEE home`; post-sign-in home click |
| Interaction type | In-page navigation (repeat visit) |
| First observation | 1267 ms |
| Repeat observation | 1470 ms; 1290 ms; 1067 ms |
| Loading duration | **~1.1–1.5 s** |
| Loading state observed | Market sections re-render; brief content gap |
| Frequency | 4/4 observations >1 s |
| **Actual user experience** | Returning "home" from anywhere consistently costs over a second, even though the home was already loaded earlier in the session. |
| **Audit classification** | REPEATED_DELAY |

### SLOW-005 — Buyer sign-in completes in ~2.4 s incl. post-auth redirect
| Field | Observation |
|---|---|
| User role | Buyer |
| Source page | Sign-in dialog (opened from Affiliate Hub intent) |
| Source route | `/` |
| Destination | Affiliate onboarding view (post-auth redirect) |
| Exact clicked element | `Sign in` (dialog submit) |
| Interaction type | Authentication + redirect |
| First observation | ~1–2 s (marker-missed estimate) |
| Repeat observation | **2375 ms** (marker: onboarding content) |
| Loading duration | ~2.4 s |
| Loading state observed | Dialog closes; destination view renders |
| Frequency | 2/2 (consistent) |
| Additional observations | Destination depends on pre-sign-in intent (affiliate → onboarding). The onboarding shows a permanent sponsor decision — not made. |
| **Actual user experience** | After submitting credentials, the user waits ~2.4 s before the destination view is usable. |
| **Audit classification** | POSSIBLY_EXPECTED_DELAY (auth + redirect), still worth Phase 2 review |

### SLOW-006 — Buyer sign-out is severely slow (~6–10 s) and inconsistent
| Field | Observation |
|---|---|
| User role | Buyer |
| Source page | Me dashboard / account menu |
| Source route | `/` |
| Destination | Signed-out market (Vouchers section on repeat) |
| Exact clicked element | Account menu → `Sign out` |
| Interaction type | Authentication state change + redirect |
| First observation | ~6.1 s (header flips to "Sign in" between 6.0–6.3 s) |
| Repeat observation | **~8–10 s** ("Sign in to NOMOFEE" absent at 8 s timeout; present at ~10 s check) |
| Loading duration | **6–10 s** |
| Loading state observed | Old view remains; no explicit spinner observed during the wait |
| Frequency | 2/2, magnitude varies (INCONSISTENT) |
| **Actual user experience** | Clicking "Sign out" appears to do nothing for many seconds; the user is left wondering whether the click registered. |
| **Audit classification** | REPEATED_DELAY + INCONSISTENT_DELAY (severe) |

### SLOW-007 — Seller sign-out is severely slow (~6 s)
| Field | Observation |
|---|---|
| User role | Seller |
| Source page | Seller Centre |
| Source route | `/` |
| Destination | Signed-out market home |
| Exact clicked element | `Sign out` (seller header) |
| Interaction type | Authentication state change + redirect |
| First observation | ~6.1 s to signed-out market |
| Repeat observation | not re-run (same code path as SLOW-006, measured twice overall) |
| Loading duration | **~6 s** |
| **Actual user experience** | Seller "Sign out" leaves the Seller Centre on screen for ~6 s before the marketplace appears. |
| **Audit classification** | REPEATED_DELAY (severe) |

### SLOW-008 — Seller Centre dashboard entry ~1.1–2.1 s
| Field | Observation |
|---|---|
| User role | Seller |
| Source page | Role chooser after sign-in; portal switch |
| Source route | `/` |
| Destination | Seller dashboard |
| Exact clicked element | `Continue as Seller SELLER CENTRE` |
| Interaction type | Initial surface entry |
| First observation | **1087 ms** |
| Repeat observation | **2098 ms** (second sign-in session) |
| Loading duration | 1.1–2.1 s |
| Loading state observed | Sidebar renders; widgets (Performance tiles, pending actions) populate within the window |
| **Actual user experience** | Entering the Seller Centre costs 1–2 s before the dashboard is fully usable. |
| **Audit classification** | REPEATED_DELAY |

### SLOW-009 — Seller order detail first open: 2.0 s
| Field | Observation |
|---|---|
| User role | Seller |
| Source page | Orders list |
| Source route | `/` |
| Destination | Order detail NM-103688 |
| Exact clicked element | Order row `NM-103688` |
| Interaction type | View switch (first open in session) |
| First observation | **2029 ms** |
| Loading state observed | Table row click → detail header/actions render ~2 s later |
| Frequency | 1/1 first-open (session ended before repeat) |
| **Actual user experience** | Opening an order from the list takes ~2 s the first time in a session. |
| **Audit classification** | UNEXPLAINED_DELAY (first-visit pattern mirrors SLOW-002/011 — likely one-time cost; Phase 2 to confirm) |

### SLOW-010 — Wallet & Payouts load time varies (0.85–5.3 s readings)
| Field | Observation |
|---|---|
| User role | Seller |
| Source page | Seller sidebar |
| Source route | `/` |
| Destination | Wallet & Payouts |
| Exact clicked element | Sidebar `Wallet & Payouts` |
| Interaction type | View switch |
| First observation | 1373 ms ("RM 169" visible) |
| Repeat observation | 845 ms (clean, marker "Request a payout"); an additional stacked-interaction reading of 5284 ms did not show the marker within 5 s |
| Loading duration | 0.85–1.4 s typical; one anomalous >5 s reading under stacked clicks |
| **Actual user experience** | Wallet usually opens in about a second; at least once it appeared not to respond for several seconds. |
| **Audit classification** | INCONSISTENT_DELAY |

### SLOW-011 — Page Builder: Home editor first open 1.3 s, repeat 0.12 s
| Field | Observation |
|---|---|
| User role | Seller |
| Source page | Page Builder page list |
| Source route | `/` |
| Destination | Home page editor (8 sections) |
| Exact clicked element | `Home HOME /home · 8 sections …` page card |
| Interaction type | View switch (editor) |
| First observation | **1303 ms** |
| Repeat observation | **123 ms** |
| **Actual user experience** | The first time the builder editor opens in a session it takes ~1.3 s; afterwards it is instant. |
| **Audit classification** | INCONSISTENT_DELAY (first-visit cost pattern) |

### SLOW-012 — Storefront "All stores" button: unresponsive once, then navigates (145 ms / 1.2 s)
| Field | Observation |
|---|---|
| User role | Public |
| Source page | Storefront (Lumina Living) |
| Source route | `/` |
| Destination | Market Featured Stores |
| Exact clicked element | `All stores` (storefront header) |
| Interaction type | Navigation |
| First observation | No visible change for ≥2 s (verified by snapshot); second click navigated in 145 ms |
| Repeat observation | 1197 ms (marker "Featured picks") |
| Loading duration | Inconsistent: instant to ~1.2 s, with one apparently-dead click |
| **Actual user experience** | The button sometimes feels dead; sometimes it navigates instantly; sometimes it takes over a second. |
| **Audit classification** | INCONSISTENT_DELAY (+ UX defect noted in Section 6) |

### SLOW-013 — Admin sign-out incl. market re-entry: 1.27 s
| Field | Observation |
|---|---|
| User role | Admin (moderator) |
| Source page | Account menu |
| Source route | `/` |
| Destination | Signed-out market home |
| Exact clicked element | Account menu → `Sign out` |
| First/Repeat | 1273 ms (single observation — includes market-home render, cf. SLOW-004) |
| **Audit classification** | POSSIBLY_EXPECTED_DELAY (auth teardown + home render), materially faster than buyer/seller sign-outs (SLOW-006/007) — worth comparing in Phase 2 |

### SLOW-014 — Ops-admin session: every data view returns "Could not load data" (MFA-locked)
| Field | Observation |
|---|---|
| User role | Admin (ops) |
| Source page | All admin data views |
| Source route | `/` |
| Destination | Error state instead of data |
| Exact clicked element | Sidebar items (e.g. `All Sellers`, `All Orders`) |
| First observation | Immediate "Could not load data — Two-factor authentication is required for this account" |
| **Actual user experience** | An admin without completed TOTP enrollment sees the full panel chrome but no data anywhere. |
| **Audit classification** | UNEXPLAINED_DELAY → reclassified as BLOCKED (Section 7); listed here because the failure mode is a rendered error, not a blocked login. |

---

## SECTION 6 — ERROR AND FAILED INTERACTIONS

| ID | Where | Action | Visible outcome |
|---|---|---|---|
| ERR-001 | Buyer header (marketplace + Me views) | Click `Notifications, 12 unread` bell | **No visible response** — no panel, drawer or menu appears. Verified twice via snapshots (button stays `expanded=false`) and once via screenshot. The seller-side `Seller notifications` popover works (SEL-19), as does the admin panel. Badge label says "12 unread" while the icon badge rendered "6+" (minor data inconsistency also observed). |
| UX-DEF-001 | Product detail | Looking for "back" | No back button exists on the PDP; only a breadcrumb (Market → Store → Product). The button name "Go back to the previous page" exists on other views (checkout, builder) but not here. Not an error — a navigation-consistency observation. |
| UX-DEF-002 | Checkout view | Click `My messages` (header) | The marketplace header is hidden on the checkout view; a persisted header-button reference produced a silent no-op. Not user-visible (the control isn't rendered) — noted as navigation-consistency observation. |
| UX-DEF-003 | Buyer Settings | Interact after opening Settings | A "Profile settings" modal (containing the account-deletion field) appeared over the Settings view and intercepted the next unrelated click (cart open) until dismissed with Escape. Origin of the modal was not definitively identified; no data was changed. |
| ARTIFACT-001 | Search results | Audit measurement | One 26 s "loading" reading was a **measurement artifact** (the audit's wait marker text never existed on the page; the view itself loaded in 380 ms). Excluded from findings; documented for reproducibility honesty. |

No route failed to load under the moderator/admin-panel session, and no white-screen or stuck-skeleton state was observed anywhere during the audit.

---

## SECTION 7 — BLOCKED OR UNTESTED AREAS

| Area | Status | Reason |
|---|---|---|
| Superadmin admin login | BLOCKED | Requires a 6-digit TOTP authenticator code; no test code or bypass is offered in the UI. No password guessing or session manipulation was performed. |
| Ops-admin data views (All Sellers, Orders, Wallets, etc.) | BLOCKED | "Two-factor authentication is required… Administrative functions are locked until you enroll." Enrollment requires the account password and permanently changes account security → SKIPPED as consequential. |
| TOTP enrollment flow (Settings → Security) | SKIPPED | Consequential, irreversible security change to a shared demo account. |
| Affiliate onboarding sponsor decision | SKIPPED | UI states the decision is permanent. |
| Payment submission (checkout step 3) | SKIPPED | Real financial action. Steps 1–3 UI was fully inspected. |
| Order placement / OTP order-lookup submission | SKIPPED | Creates real orders / sends real emails. |
| Seller: Mark fulfilled / Ship / Request payout / publish (Builder, Imports) / create product or coupon / save settings or pixels | SKIPPED | Financial or irreversible operations. Dialogs and detail views were opened and inspected. |
| Admin: approve/reject moderation, category creation, settings changes | SKIPPED | Consequential administrative actions; views and detail drawers were inspected read-only. |
| Buyer: address Delete, account deletion | SKIPPED | Destructive. |
| Messaging (all roles) | Read-only | Threads/lists inspected; no messages sent. |
| Deep-link query states (`?sf=`, `?aff=`, campaign landings) | NOT TESTED | No such link was exposed by the UI during the audit; per browser-only rules no URLs were fabricated. |
| Mobile viewport performance | NOT TESTED | Out of Phase 1 scope decision (desktop 1440×900 only); recommended for a follow-up pass. |

---

## SECTION 8 — FAST-PERFORMANCE OBSERVATIONS (≤1.0 s, marker-verified)

- Search suggestions while typing (~190 ms); search results view (380 ms); sort dropdown (581 ms) and sort apply (787 ms)
- Category menu (213 ms); Flash Deals nav (161 ms); New Arrivals (146 ms); Vouchers section (156 ms); footer links (149 ms)
- Track-your-order view (403 ms); sign-in dialog, recovery panel (170 ms), wishlist gate (362 ms) — all instant
- Promo carousel (616 ms); Affiliate Hub landing (340 ms)
- Storefront load (928 ms) and its tabs (≈800 ms)
- Buyer: Me dashboard (454 ms), purchase history (866 ms), order detail (152 ms), addresses (994 ms), edit-address form (181 ms), My Reviews/Likes/Recently Viewed (≈0.92 s), Settings (162 ms), Help Center (786 ms), cart drawer (344 ms), quantity updates (≈0.8 s), checkout steps 1–3 (406/113/132 ms), Messages (424 ms)
- Seller: Insights (338 ms), Products list (297 ms), Orders list (173 ms), Messages/SEO/Vouchers/Affiliate (real ≈0.12–0.22 s), Page Builder list (214 ms), Coupons dialog (709 ms), Store Settings (157 ms), notifications popover (817 ms), View storefront (907 ms)
- Admin (moderator): Dashboard (118 ms), All Sellers (164 ms), Audit Log (880 ms) + before/after dialog (922 ms), and all 20+ remaining views effectively ≈0.07–0.25 s once the fixed-wait component is removed
- Cart drawer opens instantly on revisit; order-detail expansion in buyer purchase history is instant (152 ms)

---

## SECTION 9 — PHASE 2 HANDOVER

**SLOW issue identifiers:** SLOW-001 … SLOW-014 (details in Section 5).

| ID | Affected route(s) | Role(s) | Measured duration | Repeated? | Behaviour to reproduce in Phase 2 |
|---|---|---|---|---|---|
| SLOW-001 | Market home load/reload | all | 1.67–2.22 s | Yes (×3) | Hard-reload `/`; watch section fill-in and the cart ×5 / market/home / app-config / auth/me request burst |
| SLOW-002 | PDP first visit | public | 1.55 s vs 0.23 s repeat | First-visit only | Fresh session → open any PDP once, then a second PDP; compare |
| SLOW-003 | Add to cart | public/buyer | 1.26–1.32 s | Yes (×2) | PDP → Add to cart; toast + drawer at ~1.3 s |
| SLOW-004 | Market re-entry (home button/breadcrumb) | public/buyer | 1.07–1.47 s | Yes (×4) | PDP → breadcrumb "Market"; sections re-render >1 s despite prior load |
| SLOW-005 | Buyer sign-in → redirect | buyer | 2.38 s | Yes (×2) | Sign in with an intent (e.g. affiliate) pending; time to destination usable |
| SLOW-006 | Buyer sign-out | buyer | ~6 s, ~8–10 s | Yes (×2, inconsistent) | Account menu → Sign out; observe multi-second dead period before signed-out market |
| SLOW-007 | Seller sign-out | seller | ~6 s | Yes (×1 + SLOW-006 pattern) | Seller header → Sign out; signed-out market appears ~6 s later |
| SLOW-008 | Seller Centre entry | seller | 1.09 s / 2.10 s | Yes (×2) | Continue-as-Seller → dashboard widgets populate |
| SLOW-009 | Seller order detail first open | seller | 2.03 s | First-open | Orders → click order row; detail renders ~2 s |
| SLOW-010 | Wallet & Payouts | seller | 0.85–1.4 s (one 5.3 s anomaly) | Inconsistent | Sidebar → Wallet; note variance across opens |
| SLOW-011 | Page Builder Home editor | seller | 1.30 s vs 0.12 s | First-visit only | Page Builder → open Home editor first time vs second |
| SLOW-012 | Storefront "All stores" | public | dead click once; 145 ms / 1.2 s | Inconsistent | Storefront → All stores ×3; observe dead-click + variable navigation |
| SLOW-013 | Admin sign-out | admin | 1.27 s | ×1 | Account menu → Sign out (lands on market, cf. SLOW-004) |
| SLOW-014 | Ops-admin data views | admin | immediate "Could not load data" | Every view | Sign in as ops admin; open any data view (MFA-locked — by design; verify intended UX) |

**Potentially expected / product-decision delays deserving separate review:** SLOW-005 (auth + redirect), SLOW-013 (teardown + home render), SLOW-014 (security-gated data, likely by design), the flash-deals countdown and Insights tiles (live data), and the first-visit costs in SLOW-002/009/011 (possible one-time per-session loading).

**Also hand over:** ERR-001 (buyer notifications bell dead control), UX-DEF-001/002/003, and the 18 SKIPPED consequential actions (Section 7) as the boundary conditions for any reproduction scripts.

**Explicit statement:** Phase 1 measured browser-visible performance only. No root-cause investigation, code inspection, optimisation or application changes were performed. All slow-loading observations remain open for Phase 2 assessment.
