# 07 — Rebuild Progress Log (session 2026-12-02)

> Working journal of the ad-retargeting rebuild. Task specs live in
> [05-implementation-workplan.md](05-implementation-workplan.md) (operative spec —
> docs 01–04 are lost, see audit [06](06-audit-report-2026-12-02.md)). This file
> records: what was understood, what was built in what order, with what evidence.
> Per workplan rule 5, every `[x]` carries a pushed commit SHA — implementation
> commit: **`ba51fdc`**.

**Execution mode:** built directly by the primary agent (no subagent delegation — the
phases are tightly coupled through `canonical.ts` types and the audit context demanded
a single chain of custody with runtime-verified claims).

---

## 1. Feature understanding (confirmed before execution)

**What this feature is, in plain terms:** NOMOFEE sellers collect rich first-party
behavior events but cannot act on them off-platform. This feature turns the existing
event storehouse (`AnalyticsEvent` + bounded queue) into a complete ad-retargeting
pipeline while keeping NOMOFEE's data-ownership posture.

1. **Canonical event standard (D2)** — one internal vocabulary of 6 shopper-intent
   events: `product_viewed`, `added_to_cart`, `checkout_started`, `order_completed`,
   `search`, `added_to_wishlist`. A pure translator module maps each deterministically
   to Meta CAPI (`ViewContent`, `AddToCart`, `InitiateCheckout`, `Purchase`, `Search`,
   `AddToWishlist`), TikTok Events API (`ViewContent`, `AddToCart`, `InitiateCheckout`,
   `CompletePayment`, `Search`, `AddToWishlist`), and GA4 MP (`view_item`,
   `add_to_cart`, `begin_checkout`, `purchase`, `search`, `add_to_wishlist`).
   One collector, N platforms, no vendor lock-in.

2. **Dual delivery with dedup by construction** — browser pixels fire ONLY base code
   + PageView. Every content event is delivered exactly ONCE by the server pipeline
   with a stable `event_id` (= AnalyticsEvent dedupKey; platform namespace
   `nfp:<dedupKey>`), so platform-side browser/server dedup is guaranteed
   architecturally — no client/server event_id coordination needed.

3. **Data ownership / dual pixel (doc 02)** — the vendor's pixel AND the NOMOFEE
   platform pixel run in parallel on all storefront/PDP surfaces. NOMOFEE never uses
   vendor pixels for its own ads. Auction guard (D11): platform ads = wide/discovery
   and soft-prefer vendors NOT running their own pixels (`preferUnconnected=1` feed
   filter); vendor ads = deep single-item retargeting.

4. **Ad-Readiness Tiers (doc 03, D14)** — price-only classification: Tier A
   (price >= threshold, default RM 30.00) = eligible for paid campaigns; Tier B =
   free channels only (email/push/in-site). Enforced as `custom_label_0: tier-a |
   tier-b` in catalog feeds (feeds stay complete & truthful — exclusion happens in
   Ads-Manager Product Sets / listing groups / TikTok catalog filters). COGS is
   NEVER stored — it is an optional input to the vendor break-even calculator only.

5. **Auto catalog feeds** — per-vendor feeds (Meta XML, TikTok JSON, Google Merchant
   XML) from live products; every item carries the SAME product id the events use
   (D5) + the tier label. Platform-wide feed for NOMOFEE's own campaigns.

6. **Seller-facing "Growth & Ads"** — ad-readiness list (tier chips, price, 7-day
   funnel counts), break-even calculator (CPM/CTR/CVR + optional COGS), pixel
   connection health cards, feed URLs with signed tokens, and a test-event button
   with an honest `mode: "preview" | "sent"` contract (never fakes success).

**Honest scope boundaries (workplan §9):** no OAuth; no consent banner (O7 — injector
gates on `nf_ad_consent=1`); real network sends need tokens; `added_to_wishlist` has
no emission point yet (no wishlist feature); docs 01–04 lost — workplan task specs
are the operative spec (user-directed 2026-12-02).

**Decisions honored:** D2 (6 canonical events), D5 (same product IDs in feeds and
events), D11 (auction guard soft-preference), D14 (price-only tiers; COGS optional
calculator input).

---

## 2. Execution plan (task IDs, as executed)

| Task | Workplan tasks | Deliverable | Status |
|---|---|---|---|
| 1 | — | This progress file | done |
| 2 | — | Convention reads (registry, shell, api, queue, schema, integrations, mounts, funnel, payments, search, URLs, commission) | done |
| 3 | T-P0-TRK-1/2 | `src/lib/ad-events/canonical.ts`, `units.ts`, `config.ts` | done, tsc clean |
| 4 | T-P1-TIER-1, T-P2-OUT-2 | Settings registry keys + `AdDeliveryLog` model + `db:push` (table verified in live DB) | done |
| 5 | T-P1-TIER-2 | `GET /api/store/growth/ad-readiness` | done |
| 6 | T-P1-UI-2 | `growth.tsx` + seller-shell nav | done, browser-verified |
| 7 | T-P2-OUT-1 (+P3/P4-OUT-1) | `outbound.ts` + queue live-wire + order-completed hooks (×2 webhook paths) + search hook | done, live-verified |
| 8 | T-P2-PIX-1 (+P3/P4-PIX-1) | `GET /api/sf/pixels` + `pixel-injector.tsx` + storefront/PDP/store-page mounts | done, fbq live-verified |
| 9 | T-P2-OUT-3, T-P2-FEED-1, T-P2-TIER-1 | test-event API + `/api/feeds/[provider]` (HMAC tokens, 3 formats, tier labels) | done, runtime-verified |
| 10 | T-P5-PIX-1, T-P5-CAT-1 | platform pixel settings + platform feed + `preferUnconnected` guard | done, guard verified 25→8 |
| 11 | verification | lint + tsc + runtime probes + preview rebuild + agent-browser | done, all green |
| 12 | bookkeeping | workplan statuses + SHAs, this file, commit + push | done |

---

## 3. Live execution log (append-only)

| Time (UTC) | Entry |
|---|---|
| ~08:20 | Task 1: this file created (feature understanding + plan). |
| ~08:25 | Task 2: conventions read — settings-registry (groups/field kinds/honesty rule), seller-shell NAV + SellerViewName, `requireActiveSellerStore` (`@/lib/auth`, returns `{me, store}`), queue.ts flush shape, Setting/StoreIntegration/Product/Variant/ProductImage/Order/OrderItem/ShopperUser models, integrations route (PROVIDERS + config shape), funnel route (window contract), shopper-shell view mounts, `post-commit` fan-out loops in webhooks/payments/process.ts (group + legacy), market products `search` param, storefront URL pattern `/?sf=<slug>&sp=<slug>`, publicCache signature, money helpers. |
| ~08:40 | Task 3: `canonical.ts` (6 events, 3 translation tables, payload types, pure translate with pre-hashed identity), `units.ts` (tierForPrice/tierLabel/computeBreakEven with optional COGS, defaults CPM 6 / CTR 2% / CVR 2.5%), `config.ts` (loadAdsTierConfig + effectiveThresholdMinor + loadPlatformPixels with validation). tsc: 1 error (custom_data ref) → fixed → clean. |
| ~08:50 | Task 4: schema `AdDeliveryLog` (storeId, provider, scope, canonicalEventId, eventName, status, responseSummary + 3 indexes) appended after AnalyticsEvent; settings-registry: new "Ads & Retargeting" group + 3 tier keys + 6 platform pixel/token keys, all wired. `bun run db:push` → table created in live Supabase (columns verified); prisma client regenerated. |
| ~09:00 | Task 7 foundation: `feed-token.ts` (HMAC scope tokens, FEED_TOKEN_SECRET → IMPORT_TOKEN_ENC_KEY fallback chain) + `outbound.ts` (sha256 identity hashing, vendor provider loader with pixel-id validation, Meta/TikTok/GA4 senders with 8 s timeouts, AdDeliveryLog bookkeeping, batched dual-scope dispatch with `nfp:` platform namespace, live-wire row mapper with cap 25/flush + store/product/shopper enrichment). |
| ~09:10 | Emission points wired: queue.ts flush → `dispatchCanonicalFromRows(batch)` fire-and-forget; process.ts group + legacy post-commit loops → `order_completed` (`oc:<orderId>` stable id, customerEmail, first-item context); market/products route → platform-scope `search` (per-term/minute dedup id). tsc round: 4 errors (CommissionSettingsDTO.defaultPercent, Map tuple inference ×2, feeds store type) → all fixed → clean. |
| ~09:25 | Tasks 5/8/9 routes: `ad-readiness` (tier config + products with cheapest-variant price + effective threshold + category name + commission override ?? platform default + 7d groupBy counts + signed feed URLs, take 200 honest truncation flag), `test-event` (first active product, synthetic hashed visitor, preview/sent contract, preview rows logged, recent deliveries returned), `/api/sf/pixels` (public ids only, vendor+platform scopes, public-cache 60 s), `/api/feeds/[provider]` (meta/tiktok/google renderers, D5 ids, custom_label_0 tiers, live-store + active-product filters, platform feed tier-a-first + preferUnconnected exclusion, 403/404/400 error contracts, cache-control 300 s). |
| ~09:40 | Task 6 UI: `pixel-injector.tsx` (fbq/ttq/gtag base + PageView only, `__nfPixelsInjected` guard, consent cookie poll + custom event + `__nfAdConsentGranted` hook, never-throws) mounted in shopper-shell for storefront/store-page/pdp; `growth.tsx` (6 sections: tier list, calculator with optional COGS, connection cards, feed URLs with copy/open, test event with payload previews + delivery log, translation table) + `growth` nav (Rocket icon) + SellerViewName. Lint: 0 errors (54 pre-existing warnings unchanged, none in new files). tsc clean. |
| ~10:00 | Runtime probes (dev :3002): pixels 200 (bytebazaar vendor:[] — its only pixel is disabled+invalid, CORRECT; lumina returns meta pixel), feeds 400/403/200×3/404×2 matrix all correct, growth APIs 401/405 (auth-gated, POST-only). Feed content verified: XML g:id/g:price/custom_label_0, TikTok JSON, D5 ids. Platform feed 25 items → preferUnconnected 8 items (Lumina [meta] + Glow Theory [ga4] excluded). |
| ~10:10 | Live-wire end-to-end: two PDP GETs on Lumina's linen-cushion-sand → `product_view` rows (`pv:` dedupKeys) → flush → live-wire → 2 × AdDeliveryLog `product_viewed` meta/vendor `skipped_no_token` with canonicalEventId = dedupKey. Search hook: `?search=cushion` 200, no platform rows (no platform pixels — correct), no errors in dev.log. |
| ~10:20 | Preview rebuilt (`bun run build:preview` — all new routes in app-path-routes-manifest), :3000 restarted via preview:start, supervisor live. |
| ~10:30 | Browser verification (agent-browser, :3000): seller login lumina@nomofee.io → Seller Centre → **Growth & Ads** renders all sections — tier list "9 Tier A · 1 Tier B" with **RM 29.00 Brass Incense Holder = TIER B**, others TIER A; calculator defaults 6/2/2.5 with PROFITABLE verdicts; connection cards (Meta Pixel Active); feed URLs; translation table 6×3; **Send test event** → PREVIEW mode, full Meta CAPI payload (`event_name: ViewContent`, hashed external_id, real product id + value "49.00", event_source_url), recent delivery log visible. |
| ~10:40 | Pixel injection: consent cookie set → Lumina storefront `/?sf=lumina-living` → `window.fbq` function v2.0, fbevents.js script present, `__nfPixelsInjected: ["meta:1029384756"]`. Real user path: PDP olive-wood-spoons → **Add to cart** → cart dialog "(1 item)" → `add_to_cart` event → live-wire → AdDeliveryLog `added_to_cart` meta/vendor `skipped_no_token` (id `ac:cmx6w8dmp…`). Zero console/page errors. Mobile viewport (390×844) renders cleanly. |
| ~10:50 | Task 12: workplan statuses flipped with SHA `ba51fdc` + evidence; this file finalized; commit + push. |

---

## 4. Verification record

| Check | Requirement | Result |
|---|---|---|
| `bun run lint` | 0 errors | **PASS** — 0 errors (54 pre-existing warnings, none in new/changed files) |
| `bunx tsc -p tsconfig.ci.json --noEmit` | clean | **PASS** — exit 0 |
| `bun run db:push` | `AdDeliveryLog` table created | **PASS** — table + 9 columns verified in live Supabase via information_schema; prisma client sees the model |
| Runtime probes (dev :3002) | growth APIs auth-gated; feeds 3 formats; token guard | **PASS** — 401 ad-readiness (no session), 405 test-event (POST-only), feeds: 400 missing store, 403 wrong token, 200 meta/tiktok/google, 404 unknown provider/store, platform 200 |
| Feed content (D5 + tiers) | same product ids as events; custom_label_0 | **PASS** — g:id values match AnalyticsEvent productId space; tier-a/tier-b labels on every item; RM 29 → tier-b |
| Platform feed guard (D11) | preferUnconnected excludes pixel-connected stores | **PASS** — 25 items → 8 items (Lumina Living [enabled meta_pixel] and Glow Theory [enabled ga4] excluded) |
| Live-wire (server pipeline) | real events → canonical → delivery logs | **PASS** — product_viewed ×2 (PDP GETs) + added_to_cart ×1 (real browser add-to-cart), all meta/vendor skipped_no_token, canonicalEventId = AnalyticsEvent dedupKey |
| Pixel injection (browser) | fbq/ttq/gtag base + PageView, consent-gated | **PASS** — fbq v2.0 + fbevents.js on Lumina storefront with `nf_ad_consent=1`; no injection path issues; zero console errors |
| Growth & Ads UI (browser) | all sections render with real data | **PASS** — tier list (9 A / 1 B, RM 29 = Tier B), calculator (defaults + PROFITABLE verdicts + optional COGS inputs), Meta connection Active, feed URLs with copy buttons, test event PREVIEW payload (hashed identity), delivery log, translation table |
| Test event honesty | preview when no token; nothing faked | **PASS** — mode "preview", AdDeliveryLog rows written, payload is the exact CAPI shape |
| Preview server | :3000 rebuilt + live | **PASS** — build succeeded, all new routes in manifest, supervisor running |
| Commit + push | SHA recorded in workplan | **PASS** — implementation commit `ba51fdc` (+ docs commit), pushed to github.com/povemy/nmf999 |

---

## 5. Honest deviations & notes

1. **`order_completed` not end-to-end driven** — it is wired into BOTH payment
   post-commit fan-out loops (group + legacy webhook paths, inside existing
   try/catch, fire-and-forget, stable `oc:<orderId>` id) but driving it requires a
   full mock payment webhook run. The `dispatchCanonicalEvent` function it calls is
   live-verified end-to-end via the funnel events. Classified: wired, not
   integration-tested.
2. **`added_to_wishlist` has no emission point** — no wishlist feature exists in
   NOMOFEE. The translator + feed mapping support it; emission deferred until a
   wishlist ships.
3. **ttq/gtag browser injection live-tested only via the shared code path** — the
   loader is identical for all three providers; fbq was live-verified (the sandbox
   has no enabled tiktok/ga4 pixel with a valid ID). TikTok/GA4 payload translation
   is verified via the pure module + UI table.
4. **Admin Settings page** — the 9 new `ads.*` keys render through the existing
   registry mechanism (same as all other keys); not separately screenshotted this
   session.
5. **Platform pixel unconfigured in sandbox** — `ads.platform.*` keys are empty, so
   `/api/sf/pixels` platform scope returns nulls (correct/honest) and platform-scope
   deliveries don't fire. Setting a platform pixel ID + token in admin Settings
   activates the full dual-pixel path with no code changes.
6. **Live-wire cap 25 events per flush tick** — bounds ad-API load; excess eligible
   rows are skipped with a counted console warning. At sandbox traffic this is
   never reached.
7. **Docs 01–04 remain un-re-authored** (T-P0-DOC-1) — awaiting owner re-confirmation
   of the D1–D13 decision texts; §1 of this file captures the operative
   understanding meanwhile.
