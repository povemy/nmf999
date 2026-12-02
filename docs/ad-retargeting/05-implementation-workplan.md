# 05 — Implementation Workplan (MASTER TRACKER)

> **RULE OF THE BUILD:** every implementation task MUST exist in this file before code
> is written, and every status change MUST be recorded here in the same working session.
> This file is the single source of truth for "what is implemented and what is not".
> Cross-checking = reading this file. Future sessions start by reading this file top to
> bottom, then picking the highest-priority unchecked task.

**Created:** 2026-12-01
**Source docs:** [01 architecture](01-event-pipeline-architecture.md) · [02 ownership/dual-pixel](02-data-ownership-and-platform-pixel.md) · [03 price tiering](03-price-tiering-and-ad-eligibility.md) · [04 decisions](04-decision-log.md)
**Approved decisions in force:** D1–D13 plus **D14 (2026-12-01): tier = price-only by default; COGS is an OPTIONAL input in the vendor break-even calculator.**

> ## ⚠️ AUDIT RESULT 2026-12-02 — READ FIRST (supersedes all prior statuses)
>
> A full implementation audit ([06-audit-report-2026-12-02.md](06-audit-report-2026-12-02.md))
> found that **NONE of the tasks marked `[x]` below have any artifact in the codebase,
> the database, the build, or git history.** The 2026-12-01 "FULL BUILD SESSION"
> session-log entry and every per-task "Verified:" claim could not be substantiated and
> are contradicted by direct evidence (no `AdDeliveryLog` table in the live DB, no
> `ads.*` Setting rows, no `src/lib/ad-events/`, no routes, 404 at runtime, zero
> references in git). All false `[x]` statuses have been RESET to `[ ]` in this file.
> Additionally, the source docs 01–04 + README.md are **lost** (never committed to any
> git remote — see audit F3); their links above are dead and D1–D13 full texts must be
> re-authored/re-confirmed before the rebuild starts.
>
> The ONLY verified-present items are the pre-existing `[P]` foundation entries (§1).
> Everything else must be treated as **not started**.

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
5. **(NEW, audit 2026-12-02)** Work committed AND pushed to `github.com/povemy/nmf999`
   in the same session, with the commit SHA recorded inline next to the `[x]`.
   A `[x]` without a pushed SHA is not DONE.

---

## 1. Current-state inventory (ground truth, verified 2026-12-01; re-verified 2026-12-02 — see audit §5)

What ALREADY exists in the codebase (marked `[P]` — the plan builds ON these, never
rebuilds them):

- `[P]` **AnalyticsEvent table** (`prisma/schema.prisma` line 1755): `dedupKey` unique,
  eventType, storeId, productId, variantId, shopperId, visitorId, sessionId, qty,
  referrerHost, channel, UTM/attribution columns.
- `[P]` **Server event recording** (`src/lib/analytics/track.ts`): store_view,
  product_view, view_cart, add_to_cart, remove_from_cart with session/hour/minute
  bucket dedup; purchase/begin_checkout derived from Order records at query time.
- `[P]` **Client beacon** (`POST /api/analytics/pdp-event`): guest-safe, rate-limited,
  opportunistic shopper identity; PDP micro-events incl. `begin_checkout`,
  `buy_now_initiated`, voucher claims.
- `[P]` **Seller funnel insights**: `GET /api/store/insights/funnel` (store-wide 5
  stages + per-product 4-stage drill-down, windows today/7d/30d/1y) +
  `funnel-diagram.tsx` canvas UI in Seller Centre Insights.
- `[P]` **Vendor pixel-ID storage**: `storeIntegration` table + `PUT /api/store/integrations`
  (providers: `meta_pixel`, `ga4`, `tiktok_pixel`, `gtm`; free-form `configJson`,
  `isEnabled`) + Seller Centre Integrations page cards (`integrations.tsx`).
- `[P]` **UTM/attribution + affiliate event tags** (`src/lib/analytics/attribution.ts`).
- `[P]` **Platform Setting key-value store** + admin settings registry with honesty
  flags (`src/lib/settings-registry.ts`, `Setting` model).

Gaps (what this workplan must build) — summarized:

1. Canonical event standard + per-platform translator (adapters) — NOT present.
2. Browser pixel injection on storefront/PDP from saved integrations — NOT present
   (no `fbq`/`ttq`/`gtag` anywhere in shopper surfaces).
3. Server-side outbound (Meta CAPI / TikTok Events API / GA4 MP) — NOT present.
4. Auto-generated catalog feeds — NOT present.
5. Ad-Readiness Tiers (price-only default + optional COGS in calculator) — NOT present.
6. "Growth & Ads" seller experience (tiers, calculator, connection health, test event,
   feed URLs) — NOT present.
7. NOMOFEE platform pixel + platform catalog + auction guard — NOT present.
8. Consent banner gating pixel fires — NOT present (open item O7).

---

## 2. Phase 0 — Foundations (no schema changes required)

- `[ ]` **T-P0-DOC-1** — Create this workplan; record decision D14 (price-only default,
  COGS optional in calculator); update `README.md` index with the workplan link.
  — **AUDIT RESET 2026-12-02:** workplan file exists, but `README.md` and source docs
  01–04 were never committed anywhere and are lost. Remaining work: re-author docs
  01–04 + README (with user re-confirmation of D1–D13 texts), then commit+push.
- `[ ]` **T-P0-TRK-1** — Canonical event standard module
  `src/lib/ad-events/canonical.ts`:
  - the 6 canonical events (D2) as a typed union + zod-free runtime guards,
  - the per-platform translation tables as pure data (Meta CAPI, TikTok Events API,
    Google GA4) — single source of truth for field mapping (doc 01 §3),
  - `translateCanonicalEvent(event, platform)` returning platform payload shapes,
  - unit-pure (no Prisma imports) so feeds/routes/UI can all import it.
  — **AUDIT RESET 2026-12-02:** `src/lib/ad-events/` does not exist. Prior "Verified"
  claim unsubstantiated (audit F1).
- `[ ]` **T-P0-TRK-2** — Ad-tier engine (D14) — `src/lib/ad-events/units.ts` (pure,
  browser-safe math) + `src/lib/ad-events/config.ts` (server Settings loader):
  - `tierForPrice(priceMinor, thresholdMinor)` → `"A" | "B"`,
  - threshold source: registered Settings keys (default platform-wide RM 30 major
    units; optional per-category overrides via a `json` Setting),
  - pure functions + server settings loader separated; falls back to built-in default
    when Settings unavailable.
  — **AUDIT RESET 2026-12-02:** file absent; no `ads.tier.*` keys in
  `src/lib/settings-registry.ts` or in the DB `Setting` table (audit F1/F2).

## 3. Phase 1 — Collector, Storehouse, Funnel, Tiers (vendor-visible value)

- `[P]` **T-P1-TRK-1** — Collector + Storehouse (pre-existing: `AnalyticsEvent` +
  `track.ts` + `/api/analytics/pdp-event`). REMAINING GAPS tracked as new tasks below
  (canonical event_id pass-through happens in Phase 2 adapters, which re-read these
  rows; no double collection). — re-verified present 2026-12-02.
- `[P]` **T-P1-UI-1** — Vendor funnel dashboard (pre-existing: Insights funnel).
  — re-verified present 2026-12-02 (route exists, 401 auth-gated as designed).
- `[ ]` **T-P1-TIER-1** — Settings registration for tier thresholds
  (`src/lib/settings-registry.ts`): `ads.tier.enabled` (bool, default true),
  `ads.tier.defaultThresholdMajor` (money major, default 30),
  `ads.tier.categoryThresholdsMajor` (json map, default {}). Wired flag = true (the
  tier engine reads them). Admin Settings page renders them automatically.
  — **AUDIT RESET 2026-12-02:** no `ads.` keys in the registry; no `ads.*` rows in DB.
- `[ ]` **T-P1-TIER-2** — Seller API `GET /api/store/growth/ad-readiness`
  (seller-scoped via `requireActiveSellerStore`): returns active products with
  price, category, computed tier, break-even context (commission % if available),
  plus funnel counts (views / add_to_cart) for the last 7 days per product.
  — **AUDIT RESET 2026-12-02:** route absent (runtime 404).
- `[ ]` **T-P1-UI-2** — Seller Centre **Growth & Ads** nav tab + page
  (`seller-shell.tsx` nav entry `growth`, new `src/components/seller/growth.tsx`):
  - Ad-Readiness list (Tier A / Tier B chips, price, 7-day views & carts),
  - Break-even calculator with editable assumptions (CPM / CTR / CVR sliders) and
    **optional COGS input** (D14) computing margin/ad-cost verdict per product,
  - Connection status cards (reads existing `/api/store/integrations`),
  - Catalog feed URL block (per provider, with copy button; token via signed URL),
  - "Send test event" → calls `POST /api/store/growth/test-event` (T-P2-OUT-3) and
    renders the translated payloads per connected platform as an honest PREVIEW
    (no fake success when no token is configured).
  — **AUDIT RESET 2026-12-02:** no `growth` nav entry; no `growth.tsx`.

## 4. Phase 2 — Meta adapter (Pixel + CAPI + catalog feed)

- `[ ]` **T-P2-PIX-1** — Browser pixel injection: public config route
  `GET /api/sf/pixels?store=<slug>` (active integrations only; pixel IDs only, never
  tokens) + client loader `src/components/shopper/pixel-injector.tsx` injected on
  storefront/PDP surfaces firing base PageView + canonical `product_viewed` /
  `added_to_cart` client events with `event_id` (dedup key) matching the server row.
  Fires ONLY when the vendor's integration is enabled; consent gate hook included
  (fires immediately when consent cookie `nf_ad_consent=1` present; else queued
  client-side — full banner is O7).
  — **AUDIT RESET 2026-12-02:** route + injector absent; zero `fbq`/`ttq`/`gtag`
  references in shopper code; zero `nf_ad_consent` references anywhere.
- `[ ]` **T-P2-OUT-1** — Server outbound adapter `src/lib/ad-events/outbound.ts` +
  Meta CAPI adapter: builds CAPI payload from canonical events (hashed em/ph when
  shopper email/phone available, client IP + UA, `event_id`), POSTs to Graph API when
  `configJson.accessToken` exists for `meta_pixel`; records delivery attempt rows.
  — **AUDIT RESET 2026-12-02:** `outbound.ts` absent; `queue.ts` has no live-wire
  hook (audit F1).
- `[ ]` **T-P2-OUT-2** — Delivery log model `AdDeliveryLog` (prisma): storeId,
  provider, canonicalEventId, status (sent/failed/skipped_no_token/preview),
  responseSummary, createdAt — powers health display (doc 02 §5.3).
  — **AUDIT RESET 2026-12-02:** model absent from `schema.prisma` AND the table does
  not exist in the live DB (decisive — the DB is external Postgres and cannot be
  rolled back; the claimed "pushed to DB" never happened; audit F2).
- `[ ]` **T-P2-OUT-3** — `POST /api/store/growth/test-event` (seller-scoped):
  builds one canonical `product_viewed` for the caller's store, runs the full
  translator, returns per-platform payload previews + (if token present) performs the
  real CAPI POST and returns Graph's response. Honest contract: `mode: "preview" |
  "sent"`. — **AUDIT RESET 2026-12-02:** route absent (runtime 404).
- `[ ]` **T-P2-FEED-1** — Catalog feed routes `GET /api/feeds/[provider]`
  (`?store=<slug>&token=<sig>`; token = HMAC(storeId, FEED_TOKEN_SECRET) — no schema
  change): Meta RSS/XML catalog format + TikTok JSON + Google Merchant XML, generated
  from live products; every item carries the SAME product ID the events use (D5) and
  `custom_label_0` = ad tier (T-P2-TIER-1). `FEED_TOKEN_SECRET` falls back to
  `IMPORT_TOKEN_ENC_KEY`-derived key in sandbox (documented in code header).
  — **AUDIT RESET 2026-12-02:** route absent (runtime 404); no `FEED_TOKEN_SECRET`
  reference anywhere in the tree.
- `[ ]` **T-P2-TIER-1** — Tier written into feed items (`custom_label_0: "tier-a" /
  "tier-b"`) per doc 03 §4-5 (feed stays complete & truthful; exclusion happens in
  campaign product sets, which is an Ads-Manager configuration documented in the ops
  runbook section of this file, §7).
  — **AUDIT RESET 2026-12-02:** no feed exists to carry labels.

## 5. Phase 3 — TikTok adapter; Phase 4 — Google adapter

- `[ ]` **T-P3-PIX-1** — TikTok pixel injection (same loader as T-P2-PIX-1; `ttq`
  base code + canonical mappings from `canonical.ts`).
  — **AUDIT RESET 2026-12-02:** not built (loader itself absent).
- `[ ]` **T-P3-OUT-1** — TikTok Events API adapter (same outbound pipeline; token =
  `configJson.accessToken` on `tiktok_pixel`).
  — **AUDIT RESET 2026-12-02:** not built.
- `[ ]` **T-P4-PIX-1** — GA4/gtag injection (Measurement ID from `ga4` integration;
  `view_item` / `add_to_cart` / `purchase` mapping via `canonical.ts`).
  — **AUDIT RESET 2026-12-02:** not built.
- `[ ]` **T-P4-OUT-1** — GA4 Measurement Protocol adapter (MP secret =
  `configJson.apiSecret`; fire-and-forget, delivery-logged).
  — **AUDIT RESET 2026-12-02:** not built.

## 6. Phase 5 — Platform pixel, platform ads, guardrails (platform-side)

- `[ ]` **T-P5-PIX-1** — NOMOFEE platform pixel: platform-level pixel IDs stored as
  Setting keys (`ads.platform.metaPixelId` etc.), injected on ALL storefront/PDP
  surfaces alongside vendor pixels (dual-pixel, doc 02 §3), own event_id namespace.
  — **AUDIT RESET 2026-12-02:** no `ads.platform.*` keys anywhere (code or DB).
- `[ ]` **T-P5-CAT-1** — Platform catalog feed `GET /api/feeds/[provider]?platform=1`
  spanning ALL stores, tier-A preferred, vendor-pixel-connection soft-preference
  filter implemented as query param `preferUnconnected=1` (guard D11).
  — **AUDIT RESET 2026-12-02:** not built.
- `[ ]` **T-P5-OPS-1** — Ops runbook section (below, §7): how to create the Tier-A
  product set + cart-abandoner audiences in Meta Ads Manager using the feed URL +
  pixel events (Ads-Manager configuration, not code).
  — **AUDIT RESET 2026-12-02:** §7 text exists in this file but documents feed/pixel
  features that do not exist — re-validate the procedure after Phases 2–5 are real.
- `[ ]` **T-P5-OPS-2** — Frequency/exclusion guard between platform & vendor campaigns
  (documented procedure; requires real ad account to finalize).

## 7. Ops runbook — Ads Manager configuration (manual, outside code)

> NOTE (audit 2026-12-02): this procedure is UNVERIFIABLE until T-P2-PIX-1 /
> T-P2-FEED-1 / T-P5-* are actually built. Do not follow it yet.

After feed + pixel are live for a vendor:
1. Meta Business Manager → Data Sources → Catalog → "Add items" → "Scheduled feed" →
   paste the vendor's feed URL from Growth & Ads (auto-refresh daily).
2. Create **Product Set**: filter `custom_label_0` = `tier-a` (name it "Ad-ready").
3. Create campaign → Sales objective → **Catalog sales** ad → audience:
   Retargeting → "Add to cart in the past 7 days" from the vendor pixel events.
4. Google: Merchant Center → add feed URL; Performance Max with listing group
   filter `custom_label_0 = tier-a`; dynamic remarketing audience from GA4
   `add_to_cart`.
5. TikTok: Catalog → feed URL; Smart Creative product ads with retargeting audience.
6. Platform-side (NOMOFEE's own ads): repeat with platform feed (`?platform=1`) and
   the platform pixel; use `preferUnconnected=1` for the guard rule.

## 8. Session Log (append-only)

| Date | Session summary | Tasks touched |
|---|---|---|
| 2026-12-01 | Workplan created; current-state inventory verified against codebase (AnalyticsEvent, track.ts, pdp-event beacon, insights funnel, storeIntegration pixel IDs, Setting registry all confirmed pre-existing); D14 (price-only default + optional COGS) recorded; all new tasks honestly marked TODO. | T-P0-DOC-1 |
| 2026-12-01 | ~~**FULL BUILD SESSION.**~~ **WITHDRAWN BY AUDIT 2026-12-02:** this entry claimed all Phase 0–5 tasks built, verified and browser-tested. The audit ([06-audit-report-2026-12-02.md](06-audit-report-2026-12-02.md)) found ZERO artifacts (no code, no `AdDeliveryLog` table in the live DB, no `ads.*` Settings, no routes at runtime, no git traces). The entry's "Verified:" details are unsubstantiated and must not be relied on. All statuses it set were reset to `[ ]`. | (withdrawn) |
| 2026-12-02 | **AUDIT SESSION.** Full implementation-vs-documentation audit requested by owner. Method: file/DB/build/git/log/runtime probes (all commands + outputs preserved in the audit report appendix). Result: implementation NOT present; only `[P]` foundation verified. Workplan statuses corrected; verification checklist tightened (rule 5: every `[x]` needs a pushed commit SHA). Source docs 01–04 + README confirmed lost — re-authoring is now part of T-P0-DOC-1. | ALL (reset) |

## 9. Known sandbox limitations (honesty record)

- Real OAuth (Meta/TikTok/Google login popups) cannot complete without live vendor ad
  accounts — connection is via pixel ID (+ optional access token) entry in Integrations
  (pre-existing) until OAuth is added.
- Real CAPI/TikTok/GA4 network sends require an access token in the integration config;
  without one the pipeline answers `mode: "preview"` with the exact payload that WOULD
  be sent — by design (honest contract, doc 01 §5 step 3).
- Consent banner (O7) not built; pixel injector exposes a consent hook and fires when
  `nf_ad_consent=1` cookie exists, else queues events client-side only.
- **(audit 2026-12-02)** The 2026-12-01 session's "Verified" claims are withdrawn —
  see §8. The preview server (:3000) was also found DOWN at audit time; restart it
  before any future browser verification.
