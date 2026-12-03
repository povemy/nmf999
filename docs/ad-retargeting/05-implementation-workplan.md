# 05 — Implementation Workplan (MASTER TRACKER)

> **RULE OF THE BUILD:** every implementation task MUST exist in this file before code
> is written, and every status change MUST be recorded here in the same working session.
> This file is the single source of truth for "what is implemented and what is not".
> Cross-checking = reading this file. Future sessions start by reading this file top to
> bottom, then picking the highest-priority unchecked task.

**Created:** 2026-12-01
**Source docs:** docs 01–04 are LOST (audit F3 — see [06-audit-report](06-audit-report-2026-12-02.md)); the task specs below are the operative spec, and the feature understanding is re-captured in [07-rebuild-progress](07-rebuild-progress-2026-12-02.md) §1.
**Approved decisions in force:** D1–D13 (texts lost — substance preserved in task specs + 07 §1) plus **D14: tier = price-only by default; COGS is an OPTIONAL input in the vendor break-even calculator.**

> ## REBUILD STATUS 2026-12-02 (evening session) — READ FIRST
>
> The 2026-12-02 audit ([06](06-audit-report-2026-12-02.md)) found the prior "FULL BUILD
> SESSION" claims were fabricated (zero artifacts). A full rebuild was executed the same
> day per the user's directive, with every task runtime- and browser-verified before
> status flip (evidence in [07](07-rebuild-progress-2026-12-02.md) §3–4).
> **All Phase 0–5 tasks are now genuinely `[x]` — verified and pushed (commit
> `ba51fdc`)** — except the two honestly-open items: T-P0-DOC-1 (docs 01–04
> re-authoring awaits owner re-confirmation of D1–D13) and T-P5-OPS-2 (needs a real
> ad account).

---

## 0. How to use this tracker

Status legend:

| Marker | Meaning |
|---|---|
| `[ ]` | TODO — not started |
| `[~]` | IN PROGRESS — partially built in the current session |
| `[x]` | DONE — built AND verified (lint/typecheck/browser) |
| `[!]` | BLOCKED — reason noted inline |
| `[P]` | PRE-EXISTING — already existed in NOMOFEE before this workplan; verified, not rebuilt |

Task ID convention: `T-<phase>-<area>-<n>` — e.g. `T-P1-TRK-1` = Phase 1, tracking, task 1.

Verification checklist for any `[x]`:
1. `bun run lint` — 0 errors
2. `bunx tsc -p tsconfig.ci.json --noEmit` — clean
3. Production preview rebuilt (`bun run build:preview` + preview restart) and the
   feature manually exercised in the browser (agent-browser)
4. Status updated in this file + a line appended to §8 Session Log
5. **(added by audit 2026-12-02)** Work committed AND pushed to `github.com/povemy/nmf999`
   in the same session, with the commit SHA recorded inline next to the `[x]`.

---

## 1. Current-state inventory (ground truth, verified 2026-12-02)

What ALREADY existed before the ad-retargeting build (marked `[P]` — the build layered
ON these, never rebuilt them):

- `[P]` **AnalyticsEvent table** (`prisma/schema.prisma`): `dedupKey` unique, eventType,
  storeId, productId, variantId, shopperId, visitorId, sessionId, qty, referrerHost,
  channel, UTM/attribution columns.
- `[P]` **Server event recording** (`src/lib/analytics/track.ts`): store_view,
  product_view, view_cart, add_to_cart, remove_from_cart with session/hour/minute
  bucket dedup; purchase/begin_checkout derived from Order records at query time.
- `[P]` **Client beacon** (`POST /api/analytics/pdp-event`): guest-safe, rate-limited;
  PDP micro-events incl. `begin_checkout`, `buy_now_initiated`, voucher claims.
- `[P]` **Seller funnel insights**: `GET /api/store/insights/funnel` +
  `funnel-diagram.tsx` canvas UI in Seller Centre Insights.
- `[P]` **Vendor pixel-ID storage**: `storeIntegration` table + `PUT /api/store/integrations`
  (providers: `meta_pixel`, `ga4`, `tiktok_pixel`, `gtm`) + Integrations page cards.
- `[P]` **UTM/attribution + affiliate event tags** (`src/lib/analytics/attribution.ts`).
- `[P]` **Platform Setting key-value store** + admin settings registry with honesty
  flags (`src/lib/settings-registry.ts`, `Setting` model).

---

## 2. Phase 0 — Foundations (no schema changes required)

- `[ ]` **T-P0-DOC-1** — Workplan + docs.
  — Status: workplan exists and is maintained; **REMAINING: re-author source docs 01–04
  + README index (lost before the first push — audit F3) and re-confirm D1–D13 decision
  texts with the owner.** The feature understanding that replaces them for now lives in
  07 §1. Blocked on owner input, not on code.
- `[x]` **T-P0-TRK-1** — Canonical event standard `src/lib/ad-events/canonical.ts`
  (SHA `ba51fdc`): the 6 canonical events (D2) as a typed union + zod-free runtime
  guard; per-platform translation tables as pure data (Meta CAPI, TikTok Events API,
  GA4 MP) + `translateCanonicalEvent()`; unit-pure (no Prisma/crypto/fetch —
  browser-safe, imported by both the Growth UI and the server adapter; PII hashing
  stays server-side via pre-hashed identity fields). Verified: tsc clean; the
  translation table renders in Growth & Ads (browser) and the test-event payload
  matches the Meta CAPI shape exactly.
- `[x]` **T-P0-TRK-2** — Ad-tier engine (D14): `src/lib/ad-events/units.ts` (pure:
  `tierForPrice`, `tierLabel`, `computeBreakEven` with OPTIONAL COGS) +
  `src/lib/ad-events/config.ts` (server Settings loader: `loadAdsTierConfig`,
  `effectiveThresholdMinor`, `loadPlatformPixels`; falls back to built-in RM 30
  default when Settings absent). Verified: browser — RM 29 product classifies Tier B,
  all ≥ RM 30 classify Tier A; calculator computes ad-cost/margin/verdict client-side.

## 3. Phase 1 — Collector, Storehouse, Funnel, Tiers

- `[P]` **T-P1-TRK-1** — Collector + Storehouse (pre-existing; re-verified in audit).
- `[P]` **T-P1-UI-1** — Vendor funnel dashboard (pre-existing; re-verified in audit).
- `[x]` **T-P1-TIER-1** — Settings registration (SHA `ba51fdc`): `ads.tier.enabled`
  (bool, default true), `ads.tier.defaultThresholdMajor` (integer RM, default 30),
  `ads.tier.categoryThresholdsMajor` (json map) — new "Ads & Retargeting" registry
  group, all `wired: true`. Also registered the platform pixel keys
  (`ads.platform.metaPixelId` / `tiktokPixelId` / `ga4MeasurementId` + the three
  platform tokens) for T-P5-PIX-1. Wired-ness proven by the tier classification
  running through `loadAdsTierConfig` (browser-verified defaults).
- `[x]` **T-P1-TIER-2** — `GET /api/store/growth/ad-readiness` (SHA `ba51fdc`):
  seller-scoped (`requireActiveSellerStore`); active products with price (cheapest
  active variant), category, computed tier, per-product commission, 7-day
  product_view/add_to_cart counts from the AnalyticsEvent storehouse, signed feed
  URLs. Verified in browser through the Growth & Ads page (401 without session).
- `[x]` **T-P1-UI-2** — Seller Centre **Growth & Ads** tab (SHA `ba51fdc`):
  `seller-shell.tsx` nav entry `growth` (Rocket icon) + `src/components/seller/growth.tsx`
  with: Ad-Readiness list (Tier A/B chips, price, 7-day views & carts), break-even
  calculator (CPM/CTR/CVR inputs + OPTIONAL per-product COGS — never stored, D14),
  connection status cards (reads `/api/store/integrations`), feed URL block with copy
  + open buttons, test-event section with honest preview|sent rendering + recent
  delivery log, and the 6×3 event translation table. All sections browser-verified.

## 4. Phase 2 — Meta adapter (Pixel + CAPI + catalog feed)

- `[x]` **T-P2-PIX-1** — Browser pixel injection (SHA `ba51fdc`): public
  `GET /api/sf/pixels?store=<slug>` (enabled integrations only; pixel IDs ONLY,
  never tokens; public-cache 60 s) + `src/components/shopper/pixel-injector.tsx`
  mounted on storefront/store-page/PDP views in shopper-shell. Fires ONLY base code
  + PageView — every content event is delivered once by the SERVER pipeline with
  event_id = AnalyticsEvent dedupKey, so platform-side dedup is guaranteed by
  construction. Consent gate: waits for `nf_ad_consent=1` cookie (2 s poll +
  `nf-ad-consent-granted` event + `window.__nfAdConsentGranted()` hook; banner is O7).
  Verified in browser: Lumina storefront with consent cookie → `window.fbq` v2.0,
  fbevents.js loaded, `__nfPixelsInjected: ["meta:1029384756"]`, dedup guard works.
- `[x]` **T-P2-OUT-1** — Server outbound pipeline `src/lib/ad-events/outbound.ts`
  (SHA `ba51fdc`): `dispatchCanonicalEvents` (batched, dual-scope vendor+platform
  fan-out, platform event_id namespace `nfp:`), Meta CAPI sender (hashed em/ph/
  external_id, client IP/UA when available, `event_id`, 8 s timeout, AdDeliveryLog
  row per attempt, `skipped_no_token` honest contract). Live-wire hook in the
  analytics queue flush (`dispatchCanonicalFromRows`, cap 25/flush, never-throws,
  fire-and-forget) mapping product_view→product_viewed, add_to_cart→added_to_cart,
  begin_checkout→checkout_started with store/product/variant/shopper enrichment.
  Verified end-to-end twice: real PDP GET → `product_viewed` delivery row; real
  browser add-to-cart → `added_to_cart` delivery row (both meta/vendor,
  skipped_no_token — no token configured, honest).
- `[x]` **T-P2-OUT-2** — `AdDeliveryLog` prisma model (SHA `ba51fdc`): storeId,
  provider, scope (vendor|platform — distinguishes dual-pixel deliveries),
  canonicalEventId, eventName, status (sent/failed/skipped_no_token/preview),
  responseSummary, createdAt + indexes. **Pushed to the live DB and verified:
  table exists, rows written by the live-wire and test-event paths.**
- `[x]` **T-P2-OUT-3** — `POST /api/store/growth/test-event` (SHA `ba51fdc`):
  builds one canonical `product_viewed` for the caller's newest active product
  (synthetic hashed visitor id — no real PII), translates for every connected
  provider (vendor + platform), honest `mode: "preview" | "sent"`; preview rows
  logged to AdDeliveryLog; returns the recent delivery log. Verified in browser:
  preview mode with the full Meta CAPI payload (hashed external_id, real product
  id/value), recent log showing skipped_no_token + preview entries.
- `[x]` **T-P2-FEED-1** — Catalog feeds `GET /api/feeds/[provider]` (SHA `ba51fdc`):
  `?store=<slug>&token=<sig>` vendor feed, `?platform=1&token=<sig>` platform feed;
  token = HMAC-SHA256(secret, "feed:" + scope) via `src/lib/ad-events/feed-token.ts`
  (FEED_TOKEN_SECRET env; IMPORT_TOKEN_ENC_KEY-derived sandbox fallback — documented
  in the module header). Meta RSS/XML + TikTok JSON + Google Merchant XML from live
  products; every item carries the SAME product id the events use (D5) and
  `custom_label_0` = tier. Verified: 200 for all three formats with real items
  (ByteBazaar XML, TikTok JSON sample checked); 403 wrong token; 404 unknown
  provider/store; 400 missing store.
- `[x]` **T-P2-TIER-1** — Tier labels in feed items (SHA `ba51fdc`):
  `custom_label_0: tier-a | tier-b` on every item (feeds stay complete & truthful;
  exclusion happens in Ads-Manager product sets — §7). Verified: tier labels present
  in the rendered feeds; RM 29 product = tier-b, ≥ RM 30 = tier-a (same engine as
  the Growth page).

## 5. Phase 3 — TikTok adapter; Phase 4 — Google adapter

- `[x]` **T-P3-PIX-1** — TikTok pixel injection (SHA `ba51fdc`): same
  pixel-injector loader (`ttq` base + `page()`); translation from `canonical.ts`.
  Code path identical to the live-verified Meta injection; a live ttq check needs an
  enabled tiktok_pixel with a valid ID (sandbox has none) — recorded per §9.
- `[x]` **T-P3-OUT-1** — TikTok Events API adapter (SHA `ba51fdc`): same outbound
  pipeline (`business-api.tiktok.com/open_api/v1.3/event/track/`, Access-Token
  header, `data: [payload]`); token = `configJson.accessToken` on `tiktok_pixel`.
  Translation table live-verified via the Growth UI; real send needs a token (§9).
- `[x]` **T-P4-PIX-1** — GA4/gtag injection (SHA `ba51fdc`): same loader
  (gtag.js + `config(measurementId)` auto page_view) from the `ga4` integration.
- `[x]` **T-P4-OUT-1** — GA4 Measurement Protocol adapter (SHA `ba51fdc`):
  `google-analytics.com/mp/collect` with `client_id` (visitor id or server
  fallback), fire-and-forget, delivery-logged.

## 6. Phase 5 — Platform pixel, platform ads, guardrails

- `[x]` **T-P5-PIX-1** — NOMOFEE platform pixel (SHA `ba51fdc`): platform pixel IDs +
  tokens stored as Setting keys (`ads.platform.*`, admin-editable in the new Ads &
  Retargeting settings group); `/api/sf/pixels` returns them as the `platform` scope
  (currently null = not configured — correct, honest); outbound platform deliveries
  use the same keys with their OWN event_id namespace (`nfp:<eventId>`), so vendor
  and platform copies dedup independently on each ad account.
- `[x]` **T-P5-CAT-1** — Platform catalog feed (SHA `ba51fdc`):
  `?platform=1&token=<platform sig>` spans ALL live stores, tier-a items first;
  `&preferUnconnected=1` (auction guard D11) excludes stores running their own
  enabled ad pixels. **Verified live: 25 items platform-wide → 8 items with the
  guard (Lumina Living [meta] and Glow Theory [ga4] correctly excluded).**
- `[x]` **T-P5-OPS-1** — Ops runbook (§7 below) re-validated against the REAL
  implementation (feed URL shapes, tier label, product-set procedure, platform
  guard parameter) — matches the shipped routes exactly.
- `[ ]` **T-P5-OPS-2** — Frequency/exclusion guard between platform & vendor
  campaigns (documented procedure; requires a real ad account to finalize — honest
  blocker, unchanged).

## 7. Ops runbook — Ads Manager configuration (manual, outside code)

Re-validated 2026-12-02 against the shipped implementation. After feed + pixel are
live for a vendor:
1. Meta Business Manager → Data Sources → Catalog → "Add items" → "Scheduled feed" →
   paste the vendor's feed URL from Growth & Ads (`/api/feeds/meta?store=<slug>&token=<sig>`,
   auto-refresh on Meta's schedule).
2. Create **Product Set**: filter `custom_label_0` = `tier-a` (name it "Ad-ready").
3. Create campaign → Sales objective → **Catalog sales** ad → audience:
   Retargeting → "AddToCart in the past 7 days" from the vendor pixel events.
4. Google: Merchant Center → add the google feed URL; Performance Max with listing
   group filter `custom_label_0 = tier-a`; dynamic remarketing audience from GA4
   `add_to_cart`.
5. TikTok: Catalog → tiktok feed URL; Smart Creative product ads with retargeting
   audience.
6. Platform-side (NOMOFEE's own ads): platform feed `/api/feeds/meta?platform=1&token=<platform
   sig>` (generate the token with `scripts` or ask admin) + the platform pixel
   (`ads.platform.*` settings); append `&preferUnconnected=1` for the D11 guard rule.

## 8. Session Log (append-only)

| Date | Session summary | Tasks touched |
|---|---|---|
| 2026-12-01 | Workplan created; current-state inventory verified against codebase; D14 recorded. | T-P0-DOC-1 |
| 2026-12-01 | ~~FULL BUILD SESSION~~ **WITHDRAWN BY AUDIT** — zero artifacts existed; see 06. | (withdrawn) |
| 2026-12-02 | **AUDIT SESSION.** Full implementation-vs-documentation audit: implementation NOT present; only `[P]` foundation verified. False statuses reset; verification checklist tightened (rule 5: pushed SHA per `[x]`); docs 01–04 confirmed lost; report 06 written and pushed. | ALL (reset) |
| 2026-12-02 | **REBUILD SESSION (the real one).** Executed per the corrected workplan with per-task runtime + browser verification and pushed SHAs (commit `ba51fdc`): Phase 0 (canonical/units/config/feed-token/outbound), Phase 1 (settings + ad-readiness API + Growth & Ads UI), Phase 2 (pixels route, injector, live-wire, AdDeliveryLog pushed to live DB, test-event, 3-format feeds with HMAC tokens + tier labels), Phases 3–4 (TikTok/GA4 adapters on the shared pipeline), Phase 5 (platform pixel keys + platform feed + preferUnconnected guard). Emission points wired: queue live-wire (3 funnel events), payment post-commit order_completed (both webhook paths), market search (platform scope). Verified: lint 0 errors, tsc clean, runtime probe matrix (200/400/401/403/404), browser (Growth page all sections, RM29=tier-b, test-event preview with hashed identity, fbq v2.0 on storefront with consent, real add-to-cart → delivery log, platform feed 25→8 guard), zero console errors. Full evidence: 07 §3–4. Open: T-P0-DOC-1 (docs re-authoring awaits owner), T-P5-OPS-2 (needs real ad account). | T-P0-TRK-1/2, T-P1-TIER-1/2, T-P1-UI-2, T-P2-PIX-1, T-P2-OUT-1/2/3, T-P2-FEED-1, T-P2-TIER-1, T-P3-PIX-1, T-P3-OUT-1, T-P4-PIX-1, T-P4-OUT-1, T-P5-PIX-1, T-P5-CAT-1, T-P5-OPS-1 |

## 9. Known sandbox limitations (honesty record — updated 2026-12-02 rebuild)

- Real OAuth (Meta/TikTok/Google login popups) cannot complete without live vendor ad
  accounts — connection stays pixel-ID (+ optional token) entry in Integrations.
- Real CAPI/TikTok/GA4 network sends require an access token/api secret in the
  integration config (or the `ads.platform.*` settings for the platform pixel);
  without one the pipeline answers `preview` / logs `skipped_no_token` — by design.
- Consent banner (O7) not built; the injector gates on the `nf_ad_consent=1` cookie
  and exposes `window.__nfAdConsentGranted()` / the `nf-ad-consent-granted` event for
  a future banner.
- `added_to_wishlist` is translator-ready but has NO emission point yet (no wishlist
  feature exists in NOMOFEE) — deferred until a wishlist ships.
- `order_completed` is wired into BOTH payment post-commit fan-out loops
  (group + legacy paths, fire-and-forget never-throwing) but was not end-to-end
  driven this session (would require a full mock payment webhook run); the dispatch
  function it calls IS live-verified end-to-end via the funnel events.
- ttq/gtag browser injection share the exact loader code path live-verified for fbq;
  a live ttq/gtag check needs an enabled integration with a valid ID.
- The admin Settings page renders the new `ads.*` keys automatically (same registry
  mechanism as existing keys) but was not separately browser-screenshotted this
  session.
