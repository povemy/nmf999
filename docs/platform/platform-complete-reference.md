# NOMOFEE — Complete Platform Reference Document

> **Purpose:** A complete, self-contained written description of the NOMOFEE platform — every service, surface, actor, money flow, and business rule — written so that an external party (analyst, investor, or AI) with **zero codebase access** can fully understand what this platform is and how it works.
>
> **Document type:** Technical + functional platform reference (objective, factual).
> **Companion document:** `docs/business/business-assessment-report.md` — the business-direction assessment built on top of this reference.
> **Verified against:** codebase + finance master reference + audit reports (state as of 2026-12-05).
> **Platform name:** NOMOFEE (a.k.a. "NomoPay Checkout" sandbox brand) — Malaysia-first multi-vendor e-commerce marketplace.

---

## Table of Contents

1. [Executive Summary](#1-executive-summary)
2. [Platform Architecture Overview](#2-platform-architecture-overview)
3. [Actor & Role System](#3-actor--role-system)
4. [Public (Guest) Surface](#4-public-guest-surface)
5. [Buyer (Shopper) Surface](#5-buyer-shopper-surface)
6. [Seller Surface](#6-seller-surface)
7. [Affiliate System](#7-affiliate-system)
8. [Admin (Operations) Surface](#8-admin-operations-surface)
9. [Payments & Money Architecture](#9-payments--money-architecture)
10. [Commission Engine](#10-commission-engine)
11. [Payout System](#11-payout-system)
12. [Refunds, Disputes & Buyer Protection](#12-refunds-disputes--buyer-protection)
13. [Data Model Overview](#13-data-model-overview)
14. [Background Services](#14-background-services)
15. [Security Architecture](#15-security-architecture)
16. [External Integrations](#16-external-integrations)
17. [Honest State of the Platform](#17-honest-state-of-the-platform)
18. [Key Business Rules Quick Reference](#18-key-business-rules-quick-reference)
19. [Glossary](#19-glossary)

---

## 1. Executive Summary

**NOMOFEE is a fully-built, Malaysia-first, multi-vendor e-commerce marketplace platform** — comparable in ambition to a Shopee/Lazada-style marketplace crossed with a Shopify-style store builder. It is built as a single Next.js 16 application with a PostgreSQL (Supabase) database of **100 data models**, a **double-entry accounting ledger**, a seller-funded **affiliate programme**, a **store generator** that imports sellers' existing Shopee/TikTok Shop catalogues, and an operations admin console with role-based access control and mandatory MFA on money routes.

The name reflects the commercial positioning: **"No Mo' Fee"** — sellers are charged a flat **RM 1.00 per seller order** (live configuration since 2026-12-04; the original seeded default was 8% commission), with **no listing fees, no subscription fees, no payout fees**, and shoppers are never charged a platform fee.

**Five actor types** use the platform:

| Actor | What they get |
|---|---|
| **Public / Guest** | Browse marketplace, search, storefronts, product pages, guest checkout (email-OTP), guest order lookup, affiliate public pages, "generate your store" import flow |
| **Buyer (Shopper)** | Account with orders, addresses, wallet (coins/vouchers), reviews with rewards, membership tiers, buyer-seller chat, returns, PDPA export/delete |
| **Seller** | KYC onboarding, product/catalog CRUD, order fulfilment, page builder, coupons/vouchers, affiliate programme, payout wallet, analytics, custom domains, webhooks, Shopee/TikTok import |
| **Affiliate** | A role *extension* of a shopper account (no store needed): trackable links, curated collections, public showcase, one-level sponsor network, earnings ledger, payout requests |
| **Admin** | 4-role RBAC console (superadmin/ops/finance/moderator): seller KYC, product moderation, commission config, payout approval, ledger explorer, dispute handling, campaigns, reports, audit logs |

**Critically important context for any assessment:** the platform is **pre-revenue by design at this stage**. The only registered payment provider is a **sandbox mock PSP** ("NomoPay Checkout"). Real Malaysian payment rails (Curlec, CHIP, ToyyibPay, Billplz) are **not yet integrated** — a Stripe-MY adapter exists as an unregistered scaffold. Payouts to sellers/affiliates are **manual bank transfers** executed by admins. Buyer-side finance features (NomoPay wallet, PayLater) are built but **dormant behind a regulatory feature flag** (`NOMO_FINANCE_ENABLED=false`) pending Malaysian licensing analysis. Subscription plans exist as a data model but are **inert** (nothing reads them).

The internal money architecture, however, is **audit-hardened and production-grade**: integer-sen arithmetic, exactly-once ledger postings with dedup keys, frozen financial snapshots at checkout, a T1–T6 posting recipe set, a 7-point affiliate reconciliation, and enforced split invariants (493/493 transactions balanced at last audit).

---

## 2. Platform Architecture Overview

### 2.1 Technology Stack

| Layer | Technology |
|---|---|
| Framework | Next.js 16 (App Router, Turbopack), React 19, TypeScript 5 |
| Styling | Tailwind CSS 4 + shadcn/ui (New York style) + Lucide icons |
| Database | PostgreSQL on Supabase via Prisma ORM (100 models, zero Prisma enums — all statuses are app-validated strings by convention) |
| Client state | Zustand (persisted surface/view state) |
| Real-time | Socket.io mini-service (chat hub) on port 3003 |
| Scheduling | Custom Bun mini-service (expiry-scheduler) on port 3005 — the only recurring job runner in the deployment |
| Email | Resend adapter (production) / Mailpit (dev); OTP + transactional templates + suppression list |
| File storage | Cloudflare R2 (SigV4), dormant until configured |
| Deployment tiering | Dev server (:3002, internal), production preview (:3000, gateway-routed), chat (:3003), scheduler (:3005) |

### 2.2 Application Shape — Single-Route SPA with Three Portals

There is exactly **one page route** (`/`). All "pages" are client-side state machines inside three portal shells, switched by a persisted `surface` value:

```
                        ┌─────────────────────────┐
     Gateway :81  ───►  │  Next.js app (SPA)      │
                        │  ┌────────┬────────┐    │
                        │  │Shopper │ Seller │    │
                        │  │ portal │ portal │    │
                        │  └────────┴────────┘    │
                        │  ┌──────────────────┐   │
                        │  │  Admin console   │   │
                        │  └──────────────────┘   │
                        └─────────────────────────┘
                              │ API (299 routes,
                              ▼  380 handlers)
        ┌──────────┬───────────┬──────────┬──────────────┐
        ▼          ▼           ▼          ▼              ▼
   PostgreSQL  Socket.io   Expiry      Resend       Mock PSP /
   (Supabase)  chat hub   scheduler   (email)      Stripe scaffold
```

- **Shopper portal** — 17 views with a history stack (market, category, search, storefront, PDP, checkout, pay, orders, messages, me-hub, affiliate hub…)
- **Seller portal** — 15 views gated by the seller status machine (`onboarding → pending_review → active / rejected / suspended / terminated`); suspended/terminated sellers are blocked at the API tier
- **Admin console** — 35 named views + 3 detail views, gated by a 4-role capability matrix, with a mandatory-MFA lock panel that replaces the entire console for money-capability roles until TOTP is enrolled

A draggable **portal FAB** switches surfaces; deep-link query params (`?sf=` storefront, `?sp=` product, `?claim_job=`, `?ref=`/`?al=` affiliate landings) force specific views.

### 2.3 API Surface

**299 route files, 380 HTTP handlers**, grouped by domain:

| Domain | Routes | Domain | Routes |
|---|---|---|---|
| Admin | 97 | Cron/scheduler | 8 |
| Seller store ops (`/api/store/**`) | 78 | Chat | 6 |
| Shopper self-service (`/api/me/**`) | 20 | Orders | 5 |
| Auth | 17 | Market (public) | 5 |
| Affiliate | 15 | Import | 5 |
| Storefront public (`/api/sf/**`) | 10 | Cart | 5 |
| Checkout | 9 | Health/metrics | 4 |
| Webhooks (payments/email/shipping) | 3 | Shipping/analytics/settings/… | ~14 |

Every handler is protected by one of the guard tiers described in §3.3.

---

## 3. Actor & Role System

### 3.1 Identity Model — Separate Tables Per Role

Roles are **separate identity tables**, not a single role flag:

- `AdminUser` — email/password + `role` string (`superadmin | ops | finance | moderator`) + TOTP MFA enrollment
- `Seller` — email/password + status machine + KYC status + risk tier + plan code; 1:1 `Store`, 1:1 `Wallet`
- `ShopperUser` — email/password + membership level; the buyer account
- **Affiliate is not a user type** — it is a 1:1 `AffiliateProfile` extension of a shopper ("an affiliate is an ordinary registered user: NO seller status or store ownership required")
- **Guests** — no account; checkout via email-OTP verification, order access via OTP grants

Sessions are unified via a polymorphic `Session` table (`userType ∈ {admin, seller, shopper}` + `userId`), with sha256-hashed tokens, 7-day TTL, delivered via an httpOnly cookie or Bearer bridge.

### 3.2 Seller Status Machine

```
onboarding ──► pending_review ──► active ⇄ suspended / terminated
                    │
                    └──► rejected (sessions revoked)
```

- `requireActiveSellerStore` blocks **all** `/api/store/**` routes for suspended/terminated sellers (a few read-only connection routes intentionally excepted)
- Store lifecycle: `generating → pending_verification → pending_claim → claimed → draft → live ⇄ maintenance` (+ `suspended`, `archived`)

### 3.3 Access Guard Tiers (Server-Enforced)

| Guard | Who passes | Used by |
|---|---|---|
| (none) | Public | Storefront, market, search, affiliate public pages, track links |
| Capability URL | Holder of a 64-bit secret ref | Payment status/retry/simulate, claim links |
| OTP grant | Email-verified guest | Guest checkout, guest order lookup (15-min in-memory grant) |
| `requireShopper` | Active shopper | `/api/me/**`, chat, reviews |
| `requireAffiliate` | Shopper + non-suspended affiliate profile | `/api/affiliate/**` |
| `requireSeller` | Any seller (identity tier) | Onboarding, email verification |
| `requireActiveSellerStore` | Active seller with store | All store operations |
| `requireAdmin` + `requireCap(x)` | Admin per RBAC matrix | `/api/admin/**` |
| HMAC signature + freshness | Payment/email/shipping providers | Webhooks |
| `x-cron-secret` (timing-safe) | Scheduler only | Cron rails |

### 3.4 Admin RBAC Matrix (16 Capabilities)

| Capability | Allowed roles |
|---|---|
| `sellers.approve`, `sellers.suspend`, `campaigns.manage`, `affiliate.manage` | superadmin, ops |
| `products.moderate`, `reviews.moderate` | superadmin, ops, moderator |
| `commission.manage`, `payouts.manage`, `affiliate.finance`, `reports.export` | superadmin, finance |
| `refunds.manage`, `disputes.manage` | superadmin, ops, finance |
| `settings.manage`, `logs.purge`, `impersonate` | superadmin only |
| `logs.view` | superadmin, ops, finance |

Money capabilities (`payouts.manage`, `commission.manage`, `refunds.manage`, `disputes.manage`, `affiliate.finance`, `reports.export`) force **mandatory TOTP MFA enrollment** — the console physically locks until enrolled. The same capability module gates both the server routes and the admin UI navigation ("UI == API").

---

## 4. Public (Guest) Surface

Everything an unauthenticated visitor can do:

### 4.1 Marketplace & Discovery
- **Market home** — hero, category grid, product rails, personalised feed (config-driven homepage layout managed by admins)
- **Category browsing** — global taxonomy tree + seller-defined store categories
- **Search** — relevance/newest/price/popularity sorting, deals filter, suggestion and related-product APIs
- **Storefronts** — every seller gets a public themed storefront (`?sf=slug` deep links) with CMS pages built via the seller Page Builder
- **Product detail pages (PDP)** — reviews, variants, stock, ad-retargeting pixel injection (GA4/Meta/TikTok, config-only), add-to-cart

### 4.2 Guest Commerce (No Account Needed)
- **Guest cart** — device-token cart with per-item selection for multi-seller checkout
- **Guest checkout** — email **OTP verification gate** before any money moves; 3-phase checkout (Information → Delivery → Payment); saved addresses via owner token
- **Guest order lookup** — email + order number + OTP → 15-minute access grant to order status, history, and PDF receipt
- **Order claiming** — guest orders can later be claimed into a registered account

### 4.3 Store Generator ("Generate Your Store") — Seller Acquisition Funnel
A unique acquisition flow: a prospective seller pastes their **existing Shopee/TikTok Shop URL**; the platform runs an import pipeline (14 states: validating → connecting → fetching shop → importing products → processing images → generating SEO → generating storefront → awaiting claim → completed) that builds a **claimable draft storefront**; the seller then claims it via a capability token and finishes onboarding into the seller portal. Connectors for Shopee Open Platform v2 and TikTok Shop 202309 API exist with real OAuth/signing (report `needs_credentials` without keys).

### 4.4 Public Affiliate Pages
- **Affiliate showcase** — public "Curated by @name" page per affiliate (feature-flagged)
- **Affiliate collection** — public curated product collection pages
- **Affiliate tracking links** — `/api/affiliate/track` (rate-limited 60/min) records money-grade attribution touches

### 4.5 Other Public Services
Platform terms, site settings, active campaigns/banners, newsletter signup (5/min), health endpoints, sitemap/robots, store follow counts.

---

## 5. Buyer (Shopper) Surface

### 5.1 Account & Profile
Register/login (or unified login that auto-routes to the right portal), password reset with recovery verification, email verification (OTP), profile management, address book CRUD, PDPA **data export** and **account deletion** (with safety strategy: hard delete vs anonymised when active orders/wallet/affiliate funds exist).

### 5.2 Orders & Post-Purchase
- Order history and detail, order status tracking
- **Mark received** (triggers affiliate commission approval), **reorder**, **return requests** (reason ≥ 10 chars, one open per order)
- Auto-receipt 14 days after delivery; auto-complete 30 days after receipt; rating-window enforcement

### 5.3 Reviews & Rewards
- One review per product per buyer (anti-farming unique constraint), verified-purchase eligibility, review moderation (pending → published/rejected), seller replies
- **Review rewards**: 5 points (≈ RM 0.05) per review — ledger-visible but **not spendable** while finance is dormant

### 5.4 Buyer Wallet (NomoPay) — Dormant
- `ShopperWallet` with `balanceMinor`, `coinBalance`, daily coin check-in with streaks, claimable vouchers, membership tiers **SILVER / GOLD (RM 500 lifetime) / PLATINUM (RM 2,000 lifetime)**
- **PayLater scaffold** (`payLaterLimitMinor/payLaterUsedMinor`) — built but hard-gated OFF by `NOMO_FINANCE_ENABLED=false` due to Malaysian e-money/consumer-credit licensing (FSA 2013 / BNM)
- Voucher engine: platform & store vouchers, quotas, region limits (e.g. peninsular-only free-shipping vouchers), one voucher per seller group at checkout

### 5.5 Communication & Engagement
- **Buyer ↔ seller chat** (socket.io real-time, one thread per shopper per store, unread tracking, order-context jumping)
- Notifications, store follows, activity log, personalised recommendations, likes/viewed products

---

## 6. Seller Surface

### 6.1 Onboarding & KYC
- Email-verified registration → onboarding wizard → submit for review → admin approval
- **KYC documents** (metadata-only by honest design — no real document ingestion yet) and **bank account** registration (account number encrypted at rest, admin verification queue)
- Rejection with reason; suspension/termination with session revocation

### 6.2 Catalog & Merchandising
- Product CRUD with variants (price, compare-at price, stock, **MOQ**, low-stock threshold, SKU), inventory logs, image management
- Collections, seller-defined categories, featured slots
- Product status machine with admin moderation gate (`draft` default; first-N products moderated; reject reasons surfaced)
- Import provenance fields for Shopee/TikTok-synced products (source platform/shop/product IDs, sync status, override tracking)

### 6.3 Storefront Customisation (Page Builder)
- **CMS page builder** — draft/publish/revert with version counters
- **Theme system** — store theme JSON, product-card style (typography/alignment), cart settings (layout, free-shipping bar with threshold, upsells, urgency widgets, trust badges), storefront display flags
- **SEO** per entity (products/pages/store) with structured data
- **Custom domains** (CNAME mode, verification, SSL status tracking)
- **Free-shipping cost recovery tool** — flat RM 1–50 price adjustment when enabling free shipping

### 6.4 Orders & Fulfilment
- Order management: fulfil → ship → deliver transitions; shipping label (mock courier booking: J&T/Pos Laju/City-Link rate card); tracking fields
- Shipment tracking with event timeline and proof-of-delivery photos
- **Refund requests** (seller-initiated → admin approves → admin processes money)
- Customer chat inbox with live presence

### 6.5 Money: Wallet & Payouts
- **Wallet** with three balances: `pending` (on hold), `available` (matured), `reserved` (scaffold); lifetime earned/commission trackers
- Ledger-truth balance (the UI never trusts the cached wallet alone)
- **Payout requests**: min **RM 10.00**, one open request at a time, manual bank transfer by admin, "1–3 working days" SLA copy, 72-hour stuck-payout alerting
- Pending-releases view showing which holds mature when (7-day default hold from payment)

### 6.6 Marketing Tools
- **Coupons** (code-based: percent/amount, min spend, redemption limits) and **vouchers** (claimable: platform/store scope, quotas, regions, expiry)
- **UTM campaign links** with codes per store
- **Seller-funded affiliate programme** (see §7): opt-in per store, default rate in basis points, per-product overrides/enrollment, performance report
- Growth & ads: ad-readiness checks, pixel test events, tier calculator, product feeds (signed-token provider feeds for Meta/TikTok/Google)

### 6.7 Analytics & Integrations
- Insights: overview, sales, funnel, cart analytics, campaign performance, product traffic, per-market breakdowns, CSV export
- Marketplace connections: Shopee/TikTok OAuth connect/disconnect, import jobs dashboard, publish flow
- **Outbound webhooks**: endpoint management with signing secrets + rotation; delivery logs with retry backoff (1m → 24h, 8 attempts via scheduler)
- API keys (scoped, hashed, revocable)

---

## 7. Affiliate System

The affiliate programme is a **seller-funded growth engine** — the platform takes no extra cut.

### 7.1 Model
- Any registered shopper can **activate** as an affiliate (no store required)
- Sellers opt in per store (`affiliateOptIn`, default rate in **basis points**) and per product (product rate overrides store default); **platform ceiling 10% (1000 bps)**
- Pool formula: `P = floor(B × R / 10⁴)` where `B` = item subtotal minus seller-funded discounts (excludes shipping/tax/platform fees)
- Rate, pool and attribution are **frozen at checkout** on the order item — never recomputed

### 7.2 Attribution
- **30-day last-click** per product via httpOnly attribution cookie; click touches recorded at 60/min rate limit
- **Sponsor referral**: 30-day first-touch, consumed at activation; self-purchase and self-referral blocked
- One generation only (no MLM depth) — **Direct Sales & Anti-Pyramid Scheme Act 1993** boundary

### 7.3 The 90/10 Split & Legal Hold
- Direct affiliate earns **90%** of the pool; one-level sponsor earns **10%** — computed at posting time
- `affiliate.sponsor_enabled` defaults **OFF pending legal clearance**; with no sponsor, the direct affiliate gets 100%
- Sponsor changes are audited (`AffiliateSponsorAudit`); held sponsor shares are never redistributed

### 7.4 Earnings Lifecycle & Payouts
```
earned (pending, at payment) → approved (at delivery/receipt) → available (after 14-day review hold) → paid
   │                                    │
   └──────── reversed / held (refund clawback, admin hold) ◄──┘
```
- Exactly-once posting per order item (`orderItemId @unique`; at most 2 entries: direct/sponsor)
- Refund clawback is **proportional and double-clamped**; already-paid entries stay paid and become **recovery offsets against future earnings** (never auto-debited, never negative)
- **Payouts**: min RM 10, manual bank transfer, one open request, 7-point admin reconciliation report

### 7.5 Affiliate Tools
Trackable links (product/store/collection/showcase), curated collections (feature-flagged), public showcase pages, discover-eligible-products browser, network view (direct referrals), earnings ledger, payout history.

---

## 8. Admin (Operations) Surface

35 views organised in 9 groups, all behind RBAC + MFA:

| Group | Capabilities |
|---|---|
| **Dashboard** | Command-centre KPIs, payment reconciliation view, system health |
| **Sellers** | Seller list/detail, approve/reject/activate, suspend/terminate (session revocation), KYC document queue, bank-account verification queue, internal CRM notes, risk tier & commission override & hold-days per seller |
| **Stores & Catalog** | Stores & domains management, product moderation (approve/reject/ban), review moderation, category CRUD |
| **Orders** | Order oversight, **refund queue** (approve = status flip; **process = the only money-moving step**, T5), dispute resolution (open → under_review → resolved/rejected) |
| **Finance** | Commission settings/overrides/fee holidays/simulator, commission exports (immutable snapshots), wallet list + **manual wallet adjust (T6, audited)**, **double-entry ledger explorer**, payout queue (**approve T3 / mark-paid T4 / fail T4f**), batch payouts with dry-run, sweep tool, payment reconciliation |
| **Affiliate** | Programme overview, account status/sponsor correction, commission ledger with hold/release, affiliate payout processing, 7-point reconciliation |
| **Marketing** | Homepage layout, banners, featured stores/slots, campaigns with media upload (R2), platform coupons |
| **Support** | Support ticket queue with replies |
| **Reports & System** | CSV report exports (`reports.export`), platform settings with **wired/unwired honesty badges**, feature flags, announcements, notification templates, audit log, activity log (with password-reverified purge), PDPA data requests, webhook delivery log + replay, admin MFA management |

---

## 9. Payments & Money Architecture

### 9.1 Custody Model — "Option B Licensed-PSP Split" (Not Escrow)

The platform **never takes custody of buyer funds**. A licensed PSP collects the buyer's payment, deducts the platform commission as an application fee, and settles sellers. The internal **double-entry ledger is an accounting mirror** of PSP per-seller balances, not a real money vault. The 7-day payout hold acts as the fraud/chargeback buffer.

### 9.2 Checkout → Payment Flow
1. **Checkout create** (`Idempotency-Key` required; totals server-recomputed): creates one order per seller + a `PaymentGroup`, CAS stock reserve, **freezes commission/sellerNet/affiliate pool on order items**, redeems voucher/coupon, records attribution
2. Buyer pays at PSP (30-minute session); five payment-method labels shown (FPX, TNG, GrabPay, card) — **all currently funnel to the mock PSP**
3. Signed **HMAC webhook** (±10-min freshness, amount guard, claim-first serialisable processing, dedup keys)
4. **T1 posting**: seller payable credited **with 7-day hold**, commission revenue booked, affiliate liability booked, gateway settlement (T2 dormant)

### 9.3 Ledger Posting Recipes

| Recipe | Trigger | Effect |
|---|---|---|
| **T1** | Payment confirmed | DR buyer → CR seller payable (held) + CR commission revenue + CR affiliate liability |
| **T2** | Gateway settlement | Dormant (PSP settlement mirror) |
| **T3** | Payout approved | DR seller payable → CR payout clearing |
| **T4** | Payout marked paid | DR payout clearing → CR bank main |
| **T4f** | Payout failed | Immediate reversal; funds re-available |
| **T5** | Refund processed | Seller bears net; commission reversed proportionally (incl. fixed fee); affiliate liability reversed |
| **T6** | Manual wallet adjust | Audited admin credit/debit (used for post-payout refund recovery) |

**Enforced invariant:** `Σ sellerNet + Σ commission + Σ affiliatePool === order total` (else `LEDGER_UNBALANCED`). Ledger state at last audit: **493/493 transactions balanced, 0 duplicate dedup keys, 0 wallet-cache drift**.

### 9.4 Money Discipline
- **Integer sen only** (RM 1.00 = 100) — no floats for balances anywhere
- Half-up rounding for commissions; floor for percent discounts; proportional allocation with remainder sen to the largest line
- Idempotency everywhere: `Order.idemKey`, `PaymentGroup.idemKey`, `LedgerTransaction.dedupKey`, webhook dedup — all unique-indexed
- **Late-payment safety**: a payment succeeding after session expiry posts nothing to the ledger — instead a durable **buyer-refund obligation** (`PaymentReconciliation`) is created and executed by the refund-reconcile cron against the provider

---

## 10. Commission Engine

### 10.1 Live Configuration (since 2026-12-04)
**Flat RM 1.00 per seller order, 0%** (`defaultPercent 0`, `fixedFeeMinor 100`, `minCommissionMinor 0`). Seeded category rates (Electronics 6% / Fashion 10% / Beauty 9% / F&B 5%) and seller overrides were deleted so the global rule resolves everywhere. Note: the RM 1 is **per seller order** — a 2-seller cart pays RM 2 total.

### 10.2 Rate Resolution Chain (first match wins)
```
Fee holiday → product override row → product field → category row
→ nearest category ancestor → seller row → seller field → global default
```
- Base rule: `paid_price` (post coupon/voucher); **shipping is never commissioned**
- Fee holidays force a full 0% waiver
- ⚠️ Config trap (documented, no UI validation yet): **floor + fixed fee stack** (both RM 1 ⇒ RM 2 charged); any future category/seller override silently reintroduces percentage commission

### 10.3 Admin Tooling
Commission settings, PSP split-settlement scaffold, holiday calendars, per-seller overrides (percent/fixed/hold-days), **commission simulator** (pure computation), immutable CSV export snapshots, analytics.

---

## 11. Payout System

| Aspect | Rule |
|---|---|
| Minimum | RM 10.00 (sellers & affiliates) |
| Maximum | None in code |
| Method | **Manual only** — `manual_csv` (sellers) / `manual_bank` (affiliates); a human performs the bank transfer |
| Open requests | One per wallet/affiliate (partial unique index) |
| Hold | 7 days from payment (per-seller override 0–60 days); maturity is clock-driven, no cron needed |
| SLA copy | "1–3 working days" |
| Alerts | Stuck-in-`processing` alert at 72h (alert-only; never auto-moves money) |
| State machine | `requested → processing → paid / failed / rejected / returned / reversed` with transition guards |
| Batch ops | Payout batches with dry-run support; bounded ops sweep |
| Audit | Every money mutation audited; ledger-truth sufficiency check before any debit |

**No automated PSP payouts exist yet** — a payout adapter scaffold is present but deliberately unwired. A `payout.schedule.day` setting exists but is unwired (honesty-badged in the settings registry).

---

## 12. Refunds, Disputes & Buyer Protection

### 12.1 Refunds
- **Seller-initiated** (`refund-request`) or **buyer return-request** (reason ≥ 10 chars, one open per order)
- Admin **approve = status flip only** (no money). Admin **process = the only money-moving step** (`refunds.manage` + MFA): order row lock → cumulative cap ≤ order total → wallet lock → ledger-truth sufficiency check → **T5 posting** → restock
- Commission reversed **proportionally including the fixed fee**; affiliate liability reversed proportionally
- **Post-payout refunds are blocked** — recovery path is an audited T6 wallet adjustment, then retry. The platform never silently claws back disbursed funds or creates negative wallets
- ⚠️ **No refund time window exists** — orders are refundable indefinitely (status-gated only). Flagged in audits as an open policy decision.

### 12.2 Disputes
- Shopper opens a dispute (reason required); admin resolves `open → under_review → resolved | rejected`
- **Metadata only — no ledger linkage, no money movement, no chargeback semantics** (chargebacks are an external PSP dependency and deliberately not faked)

### 12.3 Buyer-Side Safety Nets
- Guest OTP gating before money moves; 15-minute post-purchase access grants
- Expiry sweep: unpaid sessions expire (30 min), stock released, vouchers/coupons restored (idempotent compensation)
- Payment reconciliation for late captures → automatic buyer-refund obligation pipeline

---

## 13. Data Model Overview

**100 Prisma models** on PostgreSQL (Supabase). Highlights:

| Domain | Models (count) | Notes |
|---|---|---|
| Users/Auth/Security | 7 | Separate admin/seller/shopper tables; sessions polymorphic; OTP challenges HMAC-hashed; MFA secrets AES-256-GCM encrypted with replay protection |
| Sellers/KYC | 5 | Status machines, risk tiers, encrypted bank accounts, store claims |
| Stores/Multi-tenancy | 15 | `Store` is tenant root (1:1 seller); domains, CMS pages, API keys, integrations, webhook endpoints/deliveries, cart settings, card styles, SEO, campaigns |
| Catalog | 10 | Products with import provenance, variants (MOQ, low-stock), inventory logs, collections, featured slots, banners, campaigns |
| Cart | 2 | Device-token carts with per-item checkout selection |
| Orders/Fulfilment | 6 | 14-status order machine, frozen money snapshots per item, status history, shipments with event timeline + POD photos, disputes |
| Payments/Finance | 7 | Intents, multi-store payment groups, webhook logs, refunds, late-payment reconciliation, PSP refund records |
| Seller Money | 6 | Wallet (3 balances), double-entry accounts/transactions/lines (with hold-maturity clock `availableAt`), payout batches/payouts |
| Affiliate | 10 | Profiles, sponsor audits, referral touches, links, collections, attribution touches, commissions + entries, payouts |
| Vouchers/Coupons | 4 | Code coupons + claimable voucher engine with quotas/regions |
| Reviews/Rewards | 2 | One-review-per-buyer constraint; exactly-once reward ledger |
| Chat/Support | 4 | Threads/messages, support tickets/messages |
| Messaging ops | 4 | Templates, notification log with dedup, email delivery events, suppression list |
| Imports/Connections | 4 | OAuth marketplace connections, 14-state import jobs, export jobs |
| Analytics/Ads | 2 | Append-only events with dedup; ad delivery logs |
| Platform config | 8 | Plans (inert), commission settings/overrides/exports, fee holidays, settings, feature flags, counters, announcements |

**Cross-cutting conventions:** zero Prisma enums (string statuses + app validation); money in integer minor units; idempotency unique indexes everywhere; frozen financial snapshots (never backfilled); financial/audit rows never cascade-delete; soft `storeId` references on retention-outliving-store tables; PDPA-motivated anonymise-vs-delete strategy on account deletion.

---

## 14. Background Services

| Service | Port | Role |
|---|---|---|
| **Chat hub** (socket.io) | 3003 | Real-time buyer↔seller message relay. Persistence stays in the Next.js API; the hub authorises every connection via `POST /api/chat/hub-auth` and only fans events to rooms. Internal secret-gated relay on loopback :3103; split-brain guard exits if either listener fails |
| **Expiry scheduler** (Bun) | 3005 | The **only recurring invocation** in the deployment (no cron daemon). Every 30s it calls cron rails with `x-cron-secret`: expiry-sweep (unpaid sessions → expire, restock, restore vouchers), refund-reconcile (late-payment buyer refunds, 25/batch, ≤8 attempts), analytics-tick, affiliate-tick, session-purge, order-maintenance (14d auto-receipt / 30d auto-complete), webhook-delivery (seller webhook retries, 1m→24h backoff, 8 attempts), health-watch. Durable state file; throttled alert ring (`REFUND_STUCK`, `OVERDUE_SWEEP`, `HEALTH_DEGRADED`); externally monitorable via `/api/health/scheduler` (503 when stale) |

---

## 15. Security Architecture

| Control | Implementation |
|---|---|
| Sessions | DB-backed, sha256-hashed tokens, 7-day TTL, httpOnly `SameSite=None` cookie (iframe-safe) or Bearer bridge |
| Admin MFA | TOTP mandatory for money-capability roles; AES-256-GCM secrets; replay protection via used-counter; recovery hashes |
| CSRF | Same-origin gate on `/api/*`: Bearer bridge / client marker / Fetch-Metadata / Origin-host / JSON-only checks, with self-authenticated exemptions (HMAC webhooks, cron secrets, claim tokens) |
| Webhooks | HMAC-SHA256 + ±10-min freshness (PSP), Svix signature (Resend); fail-closed in production without secrets |
| Rate limiting | Per-route IP limits on public money-adjacent endpoints (track 60/min, OTP 5–10/min, simulate 10/min, etc.) — in-memory store (shared store flagged as pilot blocker) |
| Money-route safety | MFA + capability gates; `FOR UPDATE` row locks with CAS claims; ledger-truth checks before debits; audit log on every mutation |
| Secrets at rest | Encrypted bank accounts / MFA / OAuth tokens; OTP codes HMAC-hashed (never plaintext); import claim tokens hashed |
| Body cap | 8 MB API body cap at the proxy layer |
| PDPA | Data-export + account-deletion workflows with retention-aware strategies; activity/audit log purges behind password re-verification |

---

## 16. External Integrations

| Service | Status |
|---|---|
| **Mock PSP ("NomoPay Checkout")** | **The only registered payment provider.** Self-signs webhooks → runs the real processor. Gated by `NODE_ENV !== production OR psp.mock.enabled` (currently enabled on this demo deployment — must be flipped off before real launch) |
| **Stripe Malaysia + Connect** | Complete adapter scaffold, **unregistered** (inactive without keys); MY Connect coverage gap noted |
| **Curlec Route** | **Recommended primary PSP** (Linked Accounts = split-at-charge + automated reversals + settlement holds + provider-side seller KYC) — decision doc, owner authorisation pending |
| **CHIP Collect + CHIP Send** | Fallback PSP candidate |
| ToyyibPay / Billplz | Display labels only — **not integrated** (Billplz assessed: collection-only, no split/payout product) |
| **Resend** | Transactional email adapter (OTP, verification, notifications) with delivery-event webhooks + suppression list |
| **Cloudflare R2** | Object storage (campaign media), SigV4, dormant until configured |
| **Shopee Open Platform v2 / TikTok Shop 202309** | Real OAuth/signing connectors; report `needs_credentials` without keys |
| **GA4 / Meta / TikTok pixels** | Config-only browser-side; signed product feeds for ad channels |
| **Couriers** | Mock booking (J&T/Pos Laju/City-Link rate card) — no real courier API yet |

---

## 17. Honest State of the Platform

What is **real and production-grade** vs what is **scaffold/dormant**:

| Real & hardened | Scaffold / dormant / blocked |
|---|---|
| Double-entry ledger (T1–T6, balanced 493/493, dedup-safe) | Live PSP integration (mock only — **hard blocker for real money**) |
| Commission engine (flat RM 1/order live, 8-level resolution, frozen snapshots) | Automated payouts (manual bank transfers only; adapter unwired) |
| Affiliate programme end-to-end (attribution → ledger → payouts → reconciliation) | Buyer finance: NomoPay wallet spend, coins, PayLater (regulatory gate `NOMO_FINANCE_ENABLED=false`) |
| Checkout, guest OTP flows, expiry sweep, compensation | Subscription plans (model exists, nothing reads it — inert) |
| Refund pipeline with proportional reversals | Chargebacks (not implemented — external PSP dependency) |
| Admin RBAC + mandatory MFA on money routes | KYC document ingestion (metadata-only by design; PSP-managed KYC recommended) |
| Seller portal: catalog, orders, page builder, analytics, webhooks | Refund/dispute **time windows** (none exist — open policy gap) |
| Chat, scheduler, email OTP, PDPA workflows | Tax/SST (scaffold, always 0; policy undecided) |
| Store generator import pipeline (14-state machine) | Bank verification as a hard payout gate (currently soft/display-only) |

**Open owner decisions blocking the real-money pilot (from PSP readiness docs):** D1 provider choice · D2 commercial agreement · D3 KYC ownership · D4 payout model · D5 PSP-fee pass-through policy. Plus: `psp.mock.enabled=false` + real webhook secret, legal/accounting sign-offs (custody stance, SST on commission), shared rate-limit store, and the affiliate payout-ops runbook rehearsal.

---

## 18. Key Business Rules Quick Reference

| Rule | Value |
|---|---|
| Currency / geography | MYR (integer sen), Malaysia-first, Asia/Kuala_Lumpur |
| Commission (live) | **Flat RM 1.00 per seller order** (0%); shipping never commissioned |
| Commission (seed default) | 8% paid_price, no fixed fee, no floor |
| Payout hold | 7 days from payment (override 0–60d per seller) |
| Payout minimum | RM 10.00 (sellers & affiliates) |
| Payout method | Manual bank transfer; one open request; 72h stuck alert |
| Affiliate split | 90% direct / 10% sponsor (sponsor leg default OFF pending legal) |
| Affiliate ceiling | 10% (1000 bps) platform max; seller-funded pool |
| Attribution | 30-day last-click (product); 30-day first-touch (sponsor) |
| Affiliate review hold | 14 days after approval |
| Payment session | 30 minutes; webhook freshness ±10 minutes |
| Auto-receipt / auto-complete | 14 days after delivery / 30 days after receipt |
| Refund window | **None** (status-gated only — open policy gap) |
| Shipping | Platform flat rates: standard RM 8 (free ≥ RM 100), express RM 15 (not East MY); money goes to seller, not commissioned |
| Guest checkout | Email-OTP gated; 30-min token; 15-min order-access grant |
| Session TTL / OTP TTL | 7 days / 10 minutes |
| Reviews | One per buyer per product; 5-point reward (not spendable) |
| Membership tiers | SILVER / GOLD RM 500 / PLATINUM RM 2,000 lifetime spend (cosmetic) |
| Ledger invariant | Σ sellerNet + Σ commission + Σ affiliatePool === order total |
| Tax | Always 0 (scaffold; SST policy undecided) |

---

## 19. Glossary

| Term | Meaning |
|---|---|
| **Affiliate** | A shopper who activated an affiliate profile; earns seller-funded commissions on attributed sales |
| **Affiliate pool** | The RM amount carved out of the seller's net at checkout for affiliates (frozen per order item) |
| **bps** | Basis points (100 bps = 1%) |
| **Capability URL** | A URL whose secret token (e.g. a 64-bit payment ref) is itself the authorisation |
| **Guest grant** | Time-limited (15-min) in-memory access to guest order data after OTP verification |
| **Hold / maturity** | Money credited to a seller but not yet withdrawable; matures by clock (`availableAt`), no cron needed |
| **Idempotency key** | Unique token preventing duplicate financial effects on retries |
| **Ledger truth** | The double-entry ledger's balance for a wallet — the authoritative number the UI must agree with |
| **Minor units** | Integer sen (RM 1.00 = 100) — all money arithmetic avoids floats |
| **PaymentGroup** | One checkout grouping multiple per-seller orders under one payment |
| **PSP** | Payment Service Provider (e.g. Curlec, CHIP, Stripe, ToyyibPay) |
| **RM** | Malaysian Ringgit (MYR) |
| **Sponsor** | The one-level-up affiliate in the referral tree (earns 10% of a direct affiliate's pool) |
| **Store generator** | The import funnel that converts a seller's existing Shopee/TikTok shop into a NOMOFEE storefront |
| **T1–T6** | The ledger posting recipes (order paid, settlement, payout approve, payout paid, payout fail, refund, manual adjust) |
| **Wired/unwired** | Settings-registry honesty badge: whether an admin setting actually affects runtime behaviour |

---

*End of platform reference. Companion business assessment: `docs/business/business-assessment-report.md`.*
