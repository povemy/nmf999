// Settings registry — single source of truth for every Setting key the admin
// Settings page knows how to render. PURE DATA (no server imports — the one
// import below is @/lib/psp, itself import-clean and client-safe) so both the
// API route and the client Settings UI can import it without pulling Prisma
// into the browser bundle.
//
// Honesty rule (RX-CHECKLIST addendum #6): a key may only ship `wired: true`
// when running code actually reads it. Unwired keys render with a "Not wired"
// badge instead of pretending to work.

import { PSP_SPLIT_CANDIDATES } from "@/lib/psp";

export type SettingField =
  | { kind: "boolean"; default: boolean }
  | {
      kind: "integer";
      default: number;
      min: number;
      max: number;
      /** Rendered as a major-unit money/quantity input (e.g. minor → RM). */
      major?: { label: string; factor: number; decimals: number };
    }
  | { kind: "enum"; default: string; options: { value: string; label: string }[] }
  | { kind: "string"; default: string }
  | { kind: "weights"; default: Record<string, number>; keys: { key: string; label: string }[] }
  | { kind: "string_list"; default: string[]; options: { value: string; label: string }[] }
  | { kind: "provider_map"; default: Record<string, boolean> }
  | { kind: "readonly" }
  | { kind: "json" };

export type SettingGroup = {
  id: string;
  label: string;
  description: string;
  icon: "store" | "banknote" | "shield" | "credit-card" | "sliders" | "activity" | "wrench";
  order: number;
};

export type SettingMeta = {
  key: string;
  group: string;
  label: string;
  description: string;
  field: SettingField;
  /** Consumed by running code? */
  wired: boolean;
  /** When it takes effect / why it is not wired yet. */
  wiredNote?: string;
  /** Destructive or test-only semantics — render with a warning accent. */
  danger?: boolean;
  /** Internal/test keys never rendered in the friendly UI. */
  hidden?: boolean;
  /**
   * Plain-language long-form help shown as an info-icon tooltip in the admin
   * settings UI. Unlike `description` (a short inline caption), this explains
   * WHAT the setting is in everyday terms, WHERE to get the value, what format
   * it expects, and what happens when it is left blank. Optional — settings
   * without it render without the tooltip icon.
   */
  help?: string;
};

export const SETTING_GROUPS: SettingGroup[] = [
  {
    id: "storefront",
    label: "Storefront",
    description: "Controls the shopper-facing web app chrome.",
    icon: "store",
    order: 1,
  },
  {
    id: "payouts",
    label: "Payouts",
    description: "Seller payout rules — amounts, method and cadence.",
    icon: "banknote",
    order: 2,
  },
  {
    id: "moderation",
    label: "Moderation",
    description: "Product review policy for new sellers.",
    icon: "shield",
    order: 3,
  },
  {
    id: "payments",
    label: "Payments & PSP",
    description: "Gateway rails — sandbox mock controls and payout mode. Managed in Finance → Payment Gateway → Rails & Settings.",
    icon: "credit-card",
    order: 4,
  },
  {
    id: "ranking",
    label: "Ranking",
    description: "Marketplace search ordering.",
    icon: "sliders",
    order: 5,
  },
  {
    id: "analytics",
    label: "Analytics",
    description: "Seller Insights event retention and maintenance.",
    icon: "activity",
    order: 6,
  },
  {
    id: "system",
    label: "System",
    description: "Read-only runtime state written by schedulers and workers.",
    icon: "activity",
    order: 7,
  },
  {
    id: "affiliate",
    label: "Affiliate",
    description: "Affiliate programme availability, rates and payout rules.",
    icon: "banknote",
    order: 8,
  },
  {
    id: "ads",
    label: "Ads & Retargeting",
    description: "Ad-Readiness price tiers and the NOMOFEE platform pixel (dual-pixel architecture).",
    icon: "sliders",
    order: 9,
  },
  {
    id: "returns",
    label: "Returns & Cancellations",
    description: "The strict, inspection-gated cancellation, return & refund policy — windows, fault gates, fee caps and the instant-refund kill-switch (docs/policy/returns-refunds-cancellations-policy.md).",
    icon: "shield",
    order: 10,
  },
  {
    id: "fulfilment",
    label: "Fulfilment & Buyer Protection",
    description: "The seller's 1-working-day fulfilment commitment, the missed-fulfilment cancel window and the payout-release rule (docs/policy/fulfilment-sla-and-payment-release-policy.md).",
    icon: "shield",
    order: 11,
  },
  {
    id: "media",
    label: "Media Processing",
    description:
      "Phase 2C image-optimization pipeline and product-video policy: output quality, enabled formats, pixel-safety limits, worker concurrency and upload quotas (validated ranges — never arbitrary executable options).",
    icon: "sliders",
    order: 12,
  },
  {
    id: "advanced",
    label: "Advanced",
    description: "Unrecognised keys — edit as raw JSON. Shown for forward compatibility.",
    icon: "wrench",
    order: 99,
  },
];

const WEEKDAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];

export const SETTINGS_REGISTRY: SettingMeta[] = [
  // ---------------------------------------------------------- Storefront
  {
    key: "ui.footer_visible",
    group: "storefront",
    label: "Show global footer",
    description:
      "Toggles the teal footer at the bottom of the shopper web app (market home, search, product pages, store pages). Checkout and payment screens never show it.",
    field: { kind: "boolean", default: true },
    wired: true,
    wiredNote: "Takes effect the next time the shopper app loads (cached up to 60 s).",
  },
  {
    key: "home.section_order",
    group: "storefront",
    label: "Homepage section order",
    description:
      "The order sections appear on the marketplace homepage (work order 14). Reorder with the friendly list below — removing a section hides it from the homepage. Hero always stays first. The full editor (with live preview) lives in Marketing → Homepage Layout.",
    field: { kind: "json" },
    wired: true,
    wiredNote: "Read by /api/market/home on every homepage load (cached ≤ 60 s); changes apply within that window.",
  },
  {
    key: "home.featured_stores",
    group: "storefront",
    label: "Homepage featured stores",
    description:
      "The ordered list of stores shown in the homepage “Featured stores” section. Managed through the admin API (PUT /api/admin/featured-stores) — shown here read-only so the list is visible without editing raw JSON.",
    field: { kind: "readonly" },
    wired: true,
    wiredNote: "Read by /api/market/home — the homepage resolves each store id and skips dead ones.",
  },
  {
    key: "maintenance.mode",
    group: "storefront",
    label: "Maintenance mode",
    description: "Reserved for a storefront-wide maintenance screen. Not enforced by the current storefront build.",
    field: { kind: "boolean", default: false },
    wired: false,
    wiredNote: "Not wired yet — flipping this has no effect in the current version.",
  },

  // ------------------------------------------------------------- Payouts
  {
    key: "payout.min_minor",
    group: "payouts",
    label: "Minimum payout amount",
    description: "Sellers cannot request a payout below this amount. Stored in minor units (sen); edited as RM.",
    field: { kind: "integer", default: 1000, min: 0, max: 10_000_000, major: { label: "RM", factor: 100, decimals: 2 } },
    wired: true,
    wiredNote: "Enforced when sellers request payouts and when admin runs payout batches.",
  },
  {
    key: "payout.mode",
    group: "payouts",
    label: "Payout method",
    description: "manual_csv = finance exports a bank file and marks batches paid by hand. bank_transfer = staged for the PSP payout adapter.",
    field: {
      kind: "enum",
      default: "manual_csv",
      options: [
        { value: "manual_csv", label: "Manual CSV (bank file export)" },
        { value: "bank_transfer", label: "Bank transfer (PSP adapter)" },
      ],
    },
    wired: true,
    wiredNote: "Read when payout batches are created and when due payouts are listed.",
  },
  {
    key: "payout.schedule.day",
    group: "payouts",
    label: "Weekly payout run day",
    description: "Reserved for the weekly payout cadence. Batches are currently run manually or by cron ticks.",
    field: {
      kind: "enum",
      default: "monday",
      options: WEEKDAYS.map((d) => ({ value: d, label: d[0].toUpperCase() + d.slice(1) })),
    },
    wired: false,
    wiredNote: "Not wired yet — no scheduler reads this key in the current version.",
  },
  {
    key: "wallet.adjust_approval_threshold_minor",
    group: "payouts",
    label: "Wallet adjustment approval threshold",
    description: "Admin wallet adjustments at or above this amount do NOT post immediately — they park as a pending approval and post only when a SECOND finance admin (a different admin account) approves. Below the threshold the single-step audited path applies. Stored in minor units (sen); edited as RM.",
    field: { kind: "integer", default: 500_000, min: 0, max: 100_000_000, major: { label: "RM", factor: 100, decimals: 2 } },
    wired: true,
    wiredNote: "Read by POST /api/admin/wallets/[id]/adjust (maker-checker rail — Admin → Finance → Adjustment approvals).",
  },

  // ---------------------------------------------------------- Moderation
  {
    key: "moderation.first_n",
    group: "moderation",
    label: "New-seller review window",
    description:
      "A new seller's first N products (0–100) go to Product Moderation before they go live. Set 0 to publish immediately.",
    field: { kind: "integer", default: 5, min: 0, max: 100 },
    wired: true,
    wiredNote: "Applied every time a seller creates a product.",
  },

  // ------------------------------------------------- Payments & PSP
  {
    key: "psp.mock.enabled",
    group: "payments",
    label: "Sandbox mock payment rails",
    description:
      "Keeps the demo checkout / payout simulation endpoints available. Production guard: in a production deployment this must be OFF or the mock rails stay reachable.",
    field: { kind: "boolean", default: true },
    wired: true,
    wiredNote: "Read on every mock payment / payout simulate call (production deployments only).",
    danger: true,
  },
  {
    key: "psp.payouts.mode",
    group: "payments",
    label: "PSP payout mode",
    description:
      "manual = the current human payout flow (safe default). transfer / bank_payout engage the PSP payout adapter phases once a real provider is connected.",
    field: {
      kind: "enum",
      default: "manual",
      options: [
        { value: "manual", label: "Manual (human payout flow)" },
        { value: "transfer", label: "Transfer (adapter phase)" },
        { value: "bank_payout", label: "Bank payout (adapter phase)" },
      ],
    },
    wired: false,
    wiredNote:
      "Not yet wired — read only by the dormant PSP payout adapter scaffold (src/lib/psp-adapter.ts, resolvePayoutMode). No payout flow invokes the adapter today; it engages when a real provider payout phase ships. Unknown/missing values still fall back to manual, so money can never move on a malformed value.",
  },
  {
    key: "psp.mock.refund.behavior",
    group: "payments",
    label: "Mock refund behaviour (test control)",
    description:
      "Forces the sandbox mock PSP refund rails to succeed, reject, or hang. Used by the late-payment refund test suite — leave on Succeed outside testing.",
    field: {
      kind: "enum",
      default: "succeed",
      options: [
        { value: "succeed", label: "Succeed (normal)" },
        { value: "reject", label: "Reject (provider refuses)" },
        { value: "timeout", label: "Timeout (provider hangs)" },
      ],
    },
    wired: true,
    wiredNote: "Sandbox-only adapter; production refund execution replaces it entirely.",
    danger: true,
  },
  {
    key: "payments.providers",
    group: "payments",
    label: "Enabled payment providers (informational)",
    description:
      "Legacy list from the original seed — informational only. The checkout method list buyers actually see and the server accepts comes from the single source in src/lib/payment-methods.ts (F-14), and the runtime per-PSP switches live in payments.providers.availability (operated on the Payment Gateway console).",
    field: {
      kind: "string_list",
      default: ["fpx_toyyibpay", "tng", "grabpay", "card_stripe"],
      options: [
        { value: "fpx_toyyibpay", label: "FPX (ToyyibPay)" },
        { value: "fpx_ipay88", label: "FPX (iPay88)" },
        { value: "tng", label: "Touch ’n Go eWallet" },
        { value: "grabpay", label: "GrabPay" },
        { value: "card_stripe", label: "Cards (Stripe)" },
        { value: "card_curlec", label: "Cards (Curlec)" },
      ],
    },
    wired: false,
    wiredNote: "Not wired — informational only. Superseded by payments.providers.availability (wired).",
  },
  {
    key: "payments.providers.availability",
    group: "payments",
    label: "PSP availability (checkout routing)",
    description:
      "Runtime enable/disable per PSP — one switch each for mock, stripe_my, curlec and ipay88. A checkout method is buyer-selectable only while its mapped PSP (lib/payment-methods.ts routing map) is switched ON: hidden methods disappear from buyer checkout and the create route rejects them. Operated from the Payment Gateway console (Gateway Status).",
    field: {
      kind: "provider_map",
      // Default preserves today's buyer-facing list exactly (all five
      // catalog methods visible) — the rollout changes nothing until an
      // operator acts. ipay88 defaults OFF because it powers zero checkout
      // methods today (its methods ship with its adapter).
      default: { mock: true, stripe_my: true, curlec: true, ipay88: false },
    },
    wired: true,
    wiredNote:
      "Wired 2026-12-12: read by /api/checkout/methods (the buyer method list) and /api/checkout/create (400 PROVIDER_DISABLED). The gate applies to NEW checkout method selection only — in-flight payment groups and webhooks are never affected.",
    help: "Think of each switch as a checkout-exposure control for one PSP. Switch Curlec off and the Curlec-routed methods instantly disappear from buyer checkout (the server rejects them too). Availability is separate from connection status: a PSP still needs its adapter before it EXECUTES anything in production — in the sandbox every enabled method rides the NomoPay mock rails.",
  },

  // ------------------------------------------------------------- Ranking
  {
    key: "ranking.weights",
    group: "ranking",
    label: "Search ranking weights",
    description: "Reserved for marketplace ranking tuning. Search currently uses fixed internal weights.",
    field: {
      kind: "weights",
      default: { recency: 0.4, sales: 0.3, rating: 0.2, ctr: 0.1 },
      keys: [
        { key: "recency", label: "Recency" },
        { key: "sales", label: "Sales" },
        { key: "rating", label: "Rating" },
        { key: "ctr", label: "Click-through" },
      ],
    },
    wired: false,
    wiredNote: "Not wired yet — no search path reads this key in the current version.",
  },

  // -------------------------------------------------------------- System
  {
    key: "cron.expiry_sweep.last",
    group: "system",
    label: "Expiry sweep — last run",
    description: "Outcome of the most recent payment-window expiry tick (written by the expiry scheduler).",
    field: { kind: "readonly" },
    wired: true,
  },
  {
    key: "cron.refund_reconcile.last",
    group: "system",
    label: "Refund reconcile — last run",
    description: "Outcome of the most recent refund-reconciliation tick (written by the scheduler).",
    field: { kind: "readonly" },
    wired: true,
  },
  {
    key: "cron.analytics.last",
    group: "system",
    label: "Analytics retention — last run",
    description: "Outcome of the most recent Seller-Insights retention tick (written by the scheduler).",
    field: { kind: "readonly" },
    wired: true,
  },
  {
    key: "cron.orders.last",
    group: "system",
    label: "Order maintenance — last run",
    description: "Outcome of the most recent order-maintenance tick (auto-receipt, cleanup) written by the scheduler.",
    field: { kind: "readonly" },
    wired: true,
  },
  {
    key: "cron.auto_cancel.last",
    group: "system",
    label: "Auto-cancel — last run",
    description: "Outcome of the most recent no-fulfilment auto-cancel tick (candidates, cancels, refunds processed, degraded, errors) written by the scheduler.",
    field: { kind: "readonly" },
    wired: true,
  },
  {
    key: "cron.session_purge.last",
    group: "system",
    label: "Session purge — last run",
    description: "Outcome of the most recent expired-session purge tick (written by the scheduler).",
    field: { kind: "readonly" },
    wired: true,
  },
  {
    key: "cron.webhook_delivery.last",
    group: "system",
    label: "Webhook delivery — last run",
    description: "Outcome of the most recent webhook delivery sweep (retries, failures) written by the scheduler.",
    field: { kind: "readonly" },
    wired: true,
  },
  {
    key: "cron.affiliate.last",
    group: "system",
    label: "Affiliate tick — last run",
    description: "Outcome of the most recent affiliate commission sweep (approvals, maturations) written by the scheduler.",
    field: { kind: "readonly" },
    wired: true,
  },
  {
    key: "cron.review_moderation.last",
    group: "system",
    label: "Review moderation tick — last run",
    description:
      "Outcome of the most recent review auto-approve sweep (2-day pending-moderation SLA) written by the scheduler.",
    field: { kind: "readonly" },
    wired: true,
  },

  // ----------------------------------------------------------- Analytics
  {
    key: "analytics.retention_days",
    group: "analytics",
    label: "Analytics event retention (days)",
    description:
      "Seller Insights browsing/cart events older than this are permanently deleted by the scheduled retention tick. Order, payment and refund records are NEVER deleted by this rule — sales history is authoritative and permanent.",
    field: { kind: "integer", default: 180, min: 7, max: 730 },
    wired: true,
    wiredNote:
      "Enforced by /api/cron/analytics-tick (reads THIS key; env SI_RETENTION_DAYS is only the fallback when the row is absent — F-11). Called by the expiry scheduler service.",
    danger: true,
  },

  // ----------------------------------------------------------- Affiliate
  {
    key: "affiliate.enabled",
    group: "affiliate",
    label: "Affiliate programme enabled",
    description:
      "Master switch (kill switch). When off: no new commission liabilities are computed at checkout or posted at payment, promotional links still navigate but stop recording attribution, and the Affiliate Hub shows the programme as paused. Existing commission records are immutable and unaffected.",
    field: { kind: "boolean", default: true },
    wired: true,
    wiredNote: "Read by lib/affiliate.ts getAffiliateSettings() at checkout, payment posting, activation, discovery and hub gates.",
    danger: true,
  },
  {
    key: "affiliate.sponsor_enabled",
    group: "affiliate",
    label: "One-level sponsor override enabled (90/10 split)",
    description:
      "When on, the direct affiliate receives 90% of the commission pool and their one direct sponsor receives 10%. When off, the direct affiliate receives 100%. The decision is FROZEN PER ORDER at checkout (OrderItem.affiliateSponsorEnabled) — changing this never rewrites in-flight or historical orders. PRODUCTION LAUNCH GATE: legal clearance required before enabling (see docs/affiliate/rollout-checklist.md).",
    field: { kind: "boolean", default: false },
    wired: true,
    wiredNote: "Frozen onto each OrderItem at checkout; applied at commission POSTING time (webhook payment confirmation) from the frozen snapshot — the split is computed once, then immutable.",
    danger: true,
  },
  {
    key: "affiliate.collections_enabled",
    group: "affiliate",
    label: "Affiliate collections enabled (deferred feature)",
    description:
      "Curated affiliate collections are DEFERRED for the initial release. While off: collection creation, publishing and new collection promotional links fail closed, and public collection pages return not-found. Historical collections and their data are preserved (readable by their owner) — flipping this on deliberately re-enables the full feature.",
    field: { kind: "boolean", default: false },
    wired: true,
    wiredNote: "Read by /api/affiliate/collections*, /api/affiliate/links*, /api/affiliate/pub/collection/* and link tracking (lib/affiliate-attribution.ts).",
  },
  {
    key: "affiliate.showcase_enabled",
    group: "affiliate",
    label: "Affiliate public showcases enabled (deferred feature)",
    description:
      "Public affiliate showcase pages are DEFERRED for the initial release. While off: new showcase promotional links fail closed and public showcase pages return not-found. Product and store affiliate links are NOT affected by this switch. Historical data is preserved — flip on deliberately to re-enable.",
    field: { kind: "boolean", default: false },
    wired: true,
    wiredNote: "Read by /api/affiliate/links*, /api/affiliate/pub/showcase/* and link tracking (lib/affiliate-attribution.ts).",
  },
  {
    key: "affiliate.max_rate_bps",
    group: "affiliate",
    label: "Maximum commission rate (basis points)",
    description:
      "Platform ceiling for seller-funded affiliate commission rates. Seller product/store rates are clamped to this at every read (checkout, discovery, seller settings). 1000 = 10% (launch ceiling).",
    field: { kind: "integer", default: 1000, min: 0, max: 10000 },
    wired: true,
    wiredNote: "Enforced by effectiveAffiliateRateBps() (lib/affiliate.ts) at checkout and by the seller settings route.",
  },
  {
    key: "affiliate.attr_window_days",
    group: "affiliate",
    label: "Product attribution window (days)",
    description:
      "How long a promotional-link click stays eligible for last-click product-sale attribution. Default 30 days.",
    field: { kind: "integer", default: 30, min: 1, max: 365 },
    wired: true,
    wiredNote: "Applied when attribution touches are recorded and re-validated at checkout resolution.",
  },
  {
    key: "affiliate.sponsor_window_days",
    group: "affiliate",
    label: "Referral attribution window (days)",
    description:
      "How long a first-touch referral visit stays valid for sponsor assignment when the visitor activates as an affiliate. Default 30 days, first valid touch wins.",
    field: { kind: "integer", default: 30, min: 1, max: 365 },
    wired: true,
    wiredNote: "Applied at referral-touch recording and activation validation (lib/affiliate.ts activateAffiliate).",
  },
  {
    key: "affiliate.review_days",
    group: "affiliate",
    label: "Commission review window (days)",
    description:
      "Days after an order reaches an authoritative delivered/completed state before the approved affiliate commission becomes available for payout (return/refund review period).",
    field: { kind: "integer", default: 14, min: 0, max: 365 },
    wired: true,
    wiredNote: "Sets entry availableAt at approval (deliver/receive routes + /api/cron/affiliate-tick sweep).",
  },
  {
    key: "affiliate.min_payout_minor",
    group: "affiliate",
    label: "Minimum payout amount",
    description: "Minimum requestable affiliate payout. Payouts are executed manually by finance (bank transfer reference recorded on the payout row).",
    field: { kind: "integer", default: 1000, min: 0, max: 10000000, major: { label: "RM", factor: 100, decimals: 2 } },
    wired: true,
    wiredNote: "Enforced at payout request (lib/affiliate.ts requestAffiliatePayout).",
  },

  // ---------------------------------------------------------------- Ads
  {
    key: "ads.tier.enabled",
    group: "ads",
    label: "Ad-Readiness tiers enabled",
    description:
      "Master switch for price-based Ad-Readiness classification (Tier A = at/above threshold, eligible for paid campaigns; Tier B = below, free channels only). When off, every product is classified Tier A and feed custom_label_0 says tier-a. Products are NEVER hidden from feeds — exclusion happens in Ads-Manager product sets, never here.",
    field: { kind: "boolean", default: true },
    wired: true,
    wiredNote: "Read by the ad-tier engine (lib/ad-events/config.ts loadAdsTierConfig) on every Growth & Ads load and catalog feed render.",
    help: "Ad-Readiness tiers split the catalogue into two groups by price: Tier A (at or above the threshold below) is considered worth advertising with paid budget; Tier B (below it) is flagged for free channels only (email, push, in-site). This switch turns that classification on/off. OFF means every product counts as Tier A. Products are never hidden from catalog feeds either way — feeds stay complete and truthful, and the tier label (custom_label_0) is what ad platforms use to include/exclude products inside Ads Manager. If in doubt, leave ON — it powers the tier chips sellers see on their Growth & Ads page.",
  },
  {
    key: "ads.tier.defaultThresholdMajor",
    group: "ads",
    label: "Tier A price threshold (RM)",
    description:
      "Products priced at or above this amount (RM, major units) are Tier A (ad-ready for paid campaigns); below is Tier B (free channels: email, push, in-site). Price-only by decision D14 — COGS is never stored, it is only an optional input in each seller's break-even calculator.",
    field: { kind: "integer", default: 30, min: 1, max: 100000 },
    wired: true,
    wiredNote: "Read by loadAdsTierConfig; category overrides below take precedence per category.",
    help: "The price line that separates Tier A from Tier B, in whole Ringgit. A product priced AT or ABOVE this amount (e.g. RM 30.00 when set to 30) is Tier A — eligible for paid retargeting; anything below is Tier B — free channels only. Example: with the default 30, a RM 29.90 product is Tier B and a RM 30.00 product is Tier A. This is deliberately price-only (no cost data is ever stored). Sellers can override nothing here — this is the platform-wide default; per-category exceptions go in the setting below. It takes effect immediately on sellers' Growth & Ads pages and in catalog feeds.",
  },
  {
    key: "ads.tier.categoryThresholdsMajor",
    group: "ads",
    label: "Per-category threshold overrides (RM)",
    description:
      'JSON map of categoryId → threshold in RM (major units). Example: {"clxxxxxxxx": 50} raises the Tier A bar to RM 50 for that category only. Categories without an entry use the default threshold above.',
    field: { kind: "json" },
    wired: true,
    wiredNote: "Read by loadAdsTierConfig; effective per-product threshold = category override ?? default.",
    help: "Optional per-category exceptions to the default Tier A threshold above, as a JSON map of categoryId to Ringgit amount. Example: {\"clxyz123\": 50} means products in that category need RM 50+ to be Tier A, while every other category keeps the default. Use case: cheap-accessory categories with different ad economics. Find category IDs in Admin → Catalog → Categories. Leave empty ({}) to use one flat threshold everywhere. Invalid JSON or unknown category IDs are ignored safely — nothing breaks.",
  },
  {
    key: "ads.platform.metaPixelId",
    group: "ads",
    label: "NOMOFEE platform Meta Pixel ID",
    description:
      "The platform-owned Meta Pixel, injected on ALL storefront/PDP surfaces alongside vendor pixels (dual-pixel architecture — NOMOFEE never uses vendor pixels for its own ads). Numeric Pixel ID only; never a token.",
    field: { kind: "string", default: "" },
    wired: true,
    wiredNote: "Read by /api/sf/pixels (browser injection) and the outbound platform delivery (lib/ad-events/outbound.ts).",
    help: "A Meta (Facebook/Instagram) Pixel that belongs to NOMOFEE itself — NOT a seller's pixel. It runs on every storefront and product page in parallel with each seller's own pixel (the dual-pixel architecture), so NOMOFEE can build its own audiences and run its own marketplace-wide ads without ever touching seller data. WHERE TO GET IT: create a Pixel in Meta Events Manager (business.facebook.com → Events Manager → Data Sources → Add → Pixel), then copy the 15-16 digit numeric ID. FORMAT: digits only, e.g. 123456789012345 — never paste an access token here. WHEN BLANK: no platform Meta pixel is injected and platform-scope events are skipped — the marketplace simply runs without Layer-2 Meta tracking.",
  },
  {
    key: "ads.platform.tiktokPixelId",
    group: "ads",
    label: "NOMOFEE platform TikTok Pixel ID",
    description: "Platform-owned TikTok Pixel ID — same dual-pixel contract as the Meta pixel above.",
    field: { kind: "string", default: "" },
    wired: true,
    wiredNote: "Read by /api/sf/pixels and lib/ad-events/outbound.ts.",
    help: "The TikTok equivalent of the platform Meta Pixel: a TikTok Pixel owned by NOMOFEE, injected on every storefront/product page alongside seller pixels, powering NOMOFEE's own TikTok retargeting audiences. WHERE TO GET IT: TikTok Ads Manager (ads.tiktok.com → Assets → Events → Web Events → Manage → copy the Pixel ID, usually a 20-character string like CXXXXXXXXXXXXXXXXXXX). FORMAT: the Pixel Code/ID only. WHEN BLANK: no platform TikTok pixel loads and platform-scope TikTok events are skipped.",
  },
  {
    key: "ads.platform.ga4MeasurementId",
    group: "ads",
    label: "NOMOFEE platform GA4 Measurement ID",
    description: "Platform-owned GA4 measurement ID (G-XXXXXXX) — same dual-pixel contract as the Meta pixel above.",
    field: { kind: "string", default: "" },
    wired: true,
    wiredNote: "Read by /api/sf/pixels and lib/ad-events/outbound.ts.",
    help: "Google Analytics 4 is Google's free analytics tool that tracks website traffic and user behaviour. A Measurement ID is simply the code that identifies WHICH GA4 property your data goes to — every GA4 property has one, formatted G- followed by letters/numbers (e.g. G-ABC123XYZ9). This one belongs to NOMOFEE itself: when set, the GA4 tag loads on every storefront/product page (alongside seller pixels) so the platform gets its own analytics and can export audiences to Google Ads for retargeting. WHERE TO GET IT: analytics.google.com → Admin (gear icon) → Data Streams → click your web stream → copy the Measurement ID. FORMAT: starts with G- . WHEN BLANK: no platform GA4 tag loads and platform-scope GA4 events are skipped.",
  },
  {
    key: "ads.platform.metaAccessToken",
    group: "ads",
    label: "Platform Meta Conversions API token",
    description:
      "Server-only access token for the PLATFORM Meta pixel's Conversions API sends. When blank, platform deliveries are logged as skipped_no_token (nothing is sent) — the honest contract.",
    field: { kind: "string", default: "" },
    wired: true,
    wiredNote: "Read by lib/ad-events/outbound.ts (platform-scope deliveries only).",
    help: "Pixels alone only see what happens in the browser — ads blockers and iOS privacy cut off a large share of events. The Conversions API (CAPI) is Meta's server-to-server channel: NOMOFEE's server sends the SAME events directly to Meta, which both recovers blocked events and improves ad targeting accuracy. This token authorises those server-side sends for the PLATFORM pixel. WHERE TO GET IT: Meta Events Manager → your platform pixel → Settings → Conversions API → Generate Access Token. FORMAT: a long opaque string (EAAD...). Keep it secret — it can send events as you. WHEN BLANK: nothing is ever sent server-side; every platform-scope event is honestly logged as skipped_no_token instead of silently pretending. Browser PageView still works with just the Pixel ID above.",
  },
  {
    key: "ads.platform.tiktokAccessToken",
    group: "ads",
    label: "Platform TikTok Events API token",
    description: "Server-only access token for the PLATFORM TikTok pixel's Events API sends. Blank = skipped_no_token.",
    field: { kind: "string", default: "" },
    wired: true,
    wiredNote: "Read by lib/ad-events/outbound.ts (platform-scope deliveries only).",
    help: "The TikTok equivalent of the Meta CAPI token: authorises NOMOFEE's server to send events directly to TikTok's Events API (server-to-server), recovering ad-blocked traffic and improving audience accuracy for the PLATFORM pixel. WHERE TO GET IT: TikTok Ads Manager → Assets → Events → Web Events → your pixel → Settings → Events API → generate a token. FORMAT: a long opaque string. Keep it secret. WHEN BLANK: no server-side sends to TikTok — platform-scope events are logged as skipped_no_token (honest contract); browser pixel still works with just the Pixel ID above.",
  },
  {
    key: "ads.platform.ga4ApiSecret",
    group: "ads",
    label: "Platform GA4 Measurement Protocol secret",
    description: "Server-only API secret for the PLATFORM GA4 property's Measurement Protocol sends. Blank = skipped_no_token.",
    field: { kind: "string", default: "" },
    wired: true,
    wiredNote: "Read by lib/ad-events/outbound.ts (platform-scope deliveries only).",
    help: "The Measurement Protocol is Google's server-to-server channel — the GA4 equivalent of Meta's Conversions API. It lets NOMOFEE's server send events (purchases, add-to-carts) directly into Google Analytics even when the browser tag is blocked, keeping your GA4 reporting complete and your Google Ads audiences accurate. WHERE TO GET IT: analytics.google.com → Admin → Data Streams → your web stream → Measurement Protocol → create a new API secret. FORMAT: a short opaque alphanumeric string. Keep it secret. WHEN BLANK: no server-side sends to GA4 — platform-scope events are logged as skipped_no_token; the browser gtag still works with just the Measurement ID above.",
  },

  // ------------------------------------------- Returns & Cancellations
  // Strict, inspection-gated policy (docs/policy/returns-refunds-cancellations-policy.md §5, 2026-12-12 build).
  {
    key: "returns.self_serve_window_days",
    group: "returns",
    label: "Self-serve return window (days)",
    description: "Days from delivery within which buyers can open a return or exchange request. Anchored to deliveredAt (fallback receivedAt/shippedAt — never extends).",
    field: { kind: "integer", default: 7, min: 1, max: 30 },
    wired: true,
    wiredNote: "Enforced by the return-request route guards on every submission.",
  },
  {
    key: "returns.allow_change_of_mind",
    group: "returns",
    label: "Allow change-of-mind returns",
    description: "Platform gate #1 for the change_of_mind reason code. The product must ALSO opt in (allowChangeOfMind) — both default OFF.",
    field: { kind: "boolean", default: false },
    wired: true,
    wiredNote: "Checked at return creation; buyer-fault code, refund-deduction fee settlement.",
  },
  {
    key: "returns.allow_variant_exchange",
    group: "returns",
    label: "Allow wrong-variant exchanges",
    description: "Owner amendment 2026-12-10: default ON. 'Ordered the wrong size, colour or variant' exchanges — seller approval + replacement stock are the gates; buyer bears replacement shipping.",
    field: { kind: "boolean", default: true },
    wired: true,
    wiredNote: "Checked at return creation (exchange type, wrong_variant_ordered code).",
  },
  {
    key: "returns.max_fee_minor",
    group: "returns",
    label: "Maximum return/exchange fee",
    description: "Cap on the per-leg fee a seller may set at approval (return leg and redelivery leg each). Refund-context fees ride the existing T5; exchange legs are record-only in Phase 1.",
    field: { kind: "integer", default: 2500, min: 0, max: 10000, major: { label: "RM", factor: 100, decimals: 2 } },
    wired: true,
    wiredNote: "Enforced at seller approval (409 FEE_POLICY above the cap).",
  },
  {
    key: "orders.self_cancel_auto_refund",
    group: "returns",
    label: "Instant-cancel auto-refund (kill-switch)",
    description: "The GRANT for auto-processing the refund on a pre-packing self-cancel. A runtime PSP interlock (any real PSP switched ON) overrides it to admin-process automatically — the effective state is shown in Admin → After-sales → Cancellations.",
    field: { kind: "boolean", default: true },
    wired: true,
    wiredNote: "Read by the buyer cancel route together with the PSP interlock (lib/psp-availability.ts).",
    help: "This is the kill-switch for the C3 instant-refund chain. When ON (and no real payment provider is active) a pre-packing cancel refunds the buyer automatically in the same transaction. When a real PSP goes live the interlock degrades the chain to auto-approve + admin process with zero manual steps — the cancellation itself always succeeds.",
  },

  // ------------------------------------- Fulfilment & Buyer Protection
  // (docs/policy/fulfilment-sla-and-payment-release-policy.md, 2026-12-12 build)
  {
    key: "fulfilment.deadline_working_days",
    group: "fulfilment",
    label: "Fulfilment deadline (working days)",
    description: "The seller's public commitment shown in the Processing dialog: hand the parcel to the courier within this many WORKING days (Mon–Fri, minus national holidays) of clicking Processing. Default 1.",
    field: { kind: "integer", default: 1, min: 1, max: 5 },
    wired: true,
    wiredNote: "Drives Order.fulfilmentDueAt / cancelEligibleAt / acknowledgementDueAt (working-day calendar in lib/fulfilment-policy.ts).",
  },
  {
    key: "fulfilment.cancel_grace_hours",
    group: "fulfilment",
    label: "Buyer-protection grace (hours)",
    description: "Calendar hours added after the working-day deadline before the buyer's delayed-order Cancel button appears (and the late-collection penalty clock fires). Absorbs courier notification latency. Default 48.",
    field: { kind: "integer", default: 48, min: 1, max: 120 },
    wired: true,
    wiredNote: "cancelEligibleAt = WD+1(paidAt) + this many hours; late_collection ladder clock = fulfilmentDueAt + the same.",
  },
  {
    key: "fulfilment.watchdog_stall_days",
    group: "fulfilment",
    label: "Non-delivery watchdog stall (days)",
    description: "Days without tracking progress (after courier collection, before delivery) before the watchdog flags the parcel for admin review and the buyer's 'parcel delayed — get help' entry appears. Alert-only: the watchdog never cancels, never moves money.",
    field: { kind: "integer", default: 5, min: 2, max: 14 },
    wired: true,
    wiredNote: "Read by the fulfilment-watch sweep and the buyer order-detail surface.",
  },
  {
    key: "fulfilment.auto_cancel_enabled",
    group: "fulfilment",
    label: "Auto-cancel no-fulfilment orders (kill-switch)",
    description: "Master switch for the auto-cancel rail: paid orders with zero fulfilment progress past the protection deadline + buffer are force-cancelled with a full automatic buyer refund (industry ship-by enforcement). When off, dead paid orders again wait for a human (buyer/admin) cancel.",
    field: { kind: "boolean", default: true },
    wired: true,
    wiredNote: "Gate read at every /api/cron/auto-cancel tick (POST). When off the tick records a disabled outcome and touches nothing.",
    help: "The rail reuses the audited C3 cancel-refund chain (CAS claim, restock, voucher restore, refund auto-process behind the PSP interlock). The window closes the moment a parcel is genuinely shipped or collected — first-scan rule, same as Shopee/Lazada/Amazon.",
  },
  {
    key: "fulfilment.auto_cancel_extra_days",
    group: "fulfilment",
    label: "Auto-cancel buffer (days)",
    description: "Extra calendar days after the buyer-protection deadline (cancelEligibleAt) before the SYSTEM force-cancels an unfulfilled paid order and refunds the buyer in full. The buyer's own cancel window always opens this many days EARLIER — the system is the backstop, never the aggressor. Default 2 (total ≈ 4-6 days, inside the Shopee MY 2-7 day ship-by band).",
    field: { kind: "integer", default: 2, min: 0, max: 7 },
    wired: true,
    wiredNote: "Read at every /api/cron/auto-cancel tick: stamped deadline = cancelEligibleAt + this buffer; legacy orders (pre-2026-12-12, unstamped) get the deadline computed from paidAt with the same working-day math. A seller demerit (missed_fulfilment_protection) is recorded per cancelled order.",
  },
  {
    key: "ops.holiday_dates",
    group: "fulfilment",
    label: "National holiday dates",
    description: "Working-day calendar exclusions (owner decision Q5: fixed NATIONAL holidays only in Phase 1 — state holidays later). JSON array of ISO dates, e.g. [\"2027-01-01\",\"2027-01-31\"]. Buyer-facing copy says 'national holidays'.",
    field: { kind: "json" },
    wired: true,
    wiredNote: "Read by lib/fulfilment-policy.ts working-day math on every clock computation.",
    help: "Dates listed here are treated as non-working days when rolling fulfilment deadlines forward (WD+1). Seed with the fixed nationwide Malaysian public holidays (New Year, Thaipusam date is variable — add it per year, Labour Day, Agong's birthday, Malaysia Day, Christmas...). Variable-date holidays must be maintained by an operator each year. Weekends (Sat/Sun) are always non-working regardless of this list.",
  },


  // --------------------------------------------- PHASE 2C — Media Processing
  // All values are VALIDATED (kind+min/max/enum) — the admin API rejects
  // out-of-range values; nothing here exposes arbitrary executable options.
  // Worker/pipeline code reads them through lib/setting-read.ts (wired: true
  // only because running code reads them — see each wiredNote).
  {
    key: "media.image_processing.enabled",
    group: "media",
    label: "Image optimization enabled",
    description: "Master switch for the background image-processing pipeline (Sharp). Uploads are never blocked by processing — disabling only stops new jobs being enqueued.",
    field: { kind: "boolean", default: true },
    wired: true,
    wiredNote: "Read by lib/media/processing/image-jobs.ts enqueue and the image worker on every job cycle.",
  },
  {
    key: "media.image_processing.webp_quality",
    group: "media",
    label: "WebP quality",
    description: "Sharp quality setting for WebP variants (1-100). 75-82 is the measured sweet spot for marketplace imagery.",
    field: { kind: "integer", default: 78, min: 40, max: 95 },
    wired: true,
    wiredNote: "Read by lib/media/processing/image-processor.ts for every WebP output.",
  },
  {
    key: "media.image_processing.avif_quality",
    group: "media",
    label: "AVIF quality",
    description: "Sharp quality setting for AVIF variants (1-63 — AVIF perceptual scale differs from WebP; 50 ≈ visually comparable to WebP 78 at smaller sizes).",
    field: { kind: "integer", default: 50, min: 30, max: 63 },
    wired: true,
    wiredNote: "Read by lib/media/processing/image-processor.ts for every AVIF output.",
  },
  {
    key: "media.image_processing.jpeg_quality",
    group: "media",
    label: "JPEG fallback quality",
    description: "Sharp quality setting for JPEG fallback variants (1-100).",
    field: { kind: "integer", default: 80, min: 40, max: 95 },
    wired: true,
    wiredNote: "Read by lib/media/processing/image-processor.ts for every JPEG output.",
  },
  {
    key: "media.image_processing.formats",
    group: "media",
    label: "Enabled output formats",
    description: "Which derivative formats the pipeline generates. WebP + JPEG fallback is the default; AVIF adds the strongest compression at a higher per-image CPU cost.",
    field: {
      kind: "string_list",
      default: ["webp", "jpeg"],
      options: [
        { value: "webp", label: "WebP (modern baseline)" },
        { value: "avif", label: "AVIF (best compression)" },
        { value: "jpeg", label: "JPEG fallback (universal)" },
      ],
    },
    wired: true,
    wiredNote: "Read by lib/media/processing/image-processor.ts — the enabled-format gate for every variant decision.",
  },
  {
    key: "media.image_processing.max_dimension",
    group: "media",
    label: "Max input dimension (px)",
    description: "Images with width OR height above this are rejected by processing (and variants are capped below it). 4096 keeps every derivative well inside VPS memory limits.",
    field: { kind: "integer", default: 4096, min: 1024, max: 12000 },
    wired: true,
    wiredNote: "Read by lib/media/processing/image-validation.ts as the input dimension ceiling.",
  },
  {
    key: "media.image_processing.max_pixels",
    group: "media",
    label: "Max input pixel count",
    description: "Decompression-bomb guard: width × height of INPUT images may never exceed this (40 MP covers full-frame photos with huge safety headroom over marketplace needs).",
    field: { kind: "integer", default: 40000000, min: 1000000, max: 80000000 },
    wired: true,
    wiredNote: "Read by lib/media/processing/image-validation.ts as the pixel-count ceiling.",
  },
  {
    key: "media.image_processing.concurrency",
    group: "media",
    label: "Worker concurrency",
    description: "How many images the dedicated image worker processes at once. 1 is the deliberate default — raising it needs measured benchmark evidence on the production VPS.",
    field: { kind: "integer", default: 1, min: 1, max: 4 },
    wired: true,
    wiredNote: "Read by the image worker (mini-services/image-worker) every job cycle.",
  },
  {
    key: "media.video.max_size_mb",
    group: "media",
    label: "Max video size (MB)",
    description: "Seller video upload ceiling enforced at upload authorization (and re-checked against provider-reported size). 100 MB is the conservative Phase 2C default.",
    field: { kind: "integer", default: 100, min: 10, max: 2048 },
    wired: true,
    wiredNote: "Read by lib/media/video/video-service.ts at every upload authorization.",
  },
  {
    key: "media.video.max_duration_seconds",
    group: "media",
    label: "Max video duration (s)",
    description: "Duration ceiling verified from the PROVIDER's processed metadata (browser-declared metadata is never trusted). 120 s default.",
    field: { kind: "integer", default: 120, min: 10, max: 600 },
    wired: true,
    wiredNote: "Read by lib/media/video/video-service.ts when provider processing completes.",
  },
  {
    key: "media.video.per_product_limit",
    group: "media",
    label: "Max videos per product",
    description: "How many videos a product may carry (1 in Phase 2C — the schema is forward-compatible for more).",
    field: { kind: "integer", default: 1, min: 1, max: 4 },
    wired: true,
    wiredNote: "Read by lib/media/video/video-service.ts at every attach authorization.",
  },
  {
    key: "media.video.allowed_formats",
    group: "media",
    label: "Allowed video formats",
    description: "Container formats the upload authorization accepts (subject to provider support).",
    field: {
      kind: "string_list",
      default: ["mp4", "mov", "webm"],
      options: [
        { value: "mp4", label: "MP4" },
        { value: "mov", label: "MOV (QuickTime)" },
        { value: "webm", label: "WebM" },
      ],
    },
    wired: true,
    wiredNote: "Read by lib/media/video/video-service.ts at upload authorization.",
  },
  // ---------------------------------------------- hidden internal keys
  { key: "lt.seed.state", group: "system", label: "", description: "", field: { kind: "readonly" }, wired: false, hidden: true },
  { key: "recon.fault", group: "system", label: "", description: "", field: { kind: "readonly" }, wired: false, hidden: true },
  // PHASE 1 (media registry) — internal run timestamps, written by
  // lib/media/registry.ts markRegistryRun(), surfaced through the Media
  // Library stats endpoint (never rendered in the Settings UI).
  { key: "media.registry.last_backfill_at", group: "system", label: "", description: "", field: { kind: "readonly" }, wired: true, hidden: true },
  { key: "media.registry.last_reconcile_at", group: "system", label: "", description: "", field: { kind: "readonly" }, wired: true, hidden: true },
];

/** Metadata for a key. Unknown keys fall back to the Advanced raw-JSON editor. */
export function settingMetaFor(key: string): SettingMeta {
  const found = SETTINGS_REGISTRY.find((m) => m.key === key);
  if (found) return found;
  return {
    key,
    group: "advanced",
    label: key,
    description: "Unrecognised setting — edit the raw JSON value carefully.",
    field: { kind: "json" },
    wired: false,
  };
}

/** Default valueJson for a registry entry (used when the key is absent from the DB). */
export function defaultJsonValue(field: SettingField): string {
  switch (field.kind) {
    case "boolean":
      return JSON.stringify(field.default);
    case "integer":
      return JSON.stringify(field.default);
    case "enum":
      return JSON.stringify(field.default);
    case "string":
      return JSON.stringify(field.default);
    case "weights":
      return JSON.stringify(field.default);
    case "string_list":
      return JSON.stringify(field.default);
    case "provider_map":
      return JSON.stringify(field.default);
    default:
      return "null";
  }
}

/** Server-side type validation for a draft value. Returns the normalized
 *  valueJson to store, or an error message when the draft is invalid. */
export function validateSettingValue(key: string, draft: string): { ok: true; valueJson: string } | { ok: false; error: string } {
  const meta = settingMetaFor(key);
  const field = meta.field;
  const trimmed = draft.trim();

  const parsed = (() => {
    try {
      return JSON.parse(trimmed) as unknown;
    } catch {
      return undefined;
    }
  })();

  switch (field.kind) {
    case "boolean": {
      if (typeof parsed === "boolean") return { ok: true, valueJson: trimmed };
      if (trimmed === "true" || trimmed === "false") return { ok: true, valueJson: trimmed };
      return { ok: false, error: "Value must be ON or OFF." };
    }
    case "integer": {
      const n = typeof parsed === "number" ? parsed : Number(trimmed);
      if (!Number.isFinite(n) || !Number.isInteger(n)) return { ok: false, error: "Enter a whole number." };
      if (n < field.min || n > field.max) return { ok: false, error: `Must be between ${field.min} and ${field.max}.` };
      return { ok: true, valueJson: String(n) };
    }
    case "enum": {
      if (typeof parsed === "string" && field.options.some((o) => o.value === parsed)) return { ok: true, valueJson: JSON.stringify(parsed) };
      return { ok: false, error: "Pick one of the listed options." };
    }
    case "string": {
      if (typeof parsed === "string") return { ok: true, valueJson: JSON.stringify(parsed) };
      if (typeof parsed === "undefined" && trimmed !== "") return { ok: true, valueJson: JSON.stringify(trimmed) };
      return { ok: false, error: "Enter a text value." };
    }
    case "weights": {
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return { ok: false, error: "Expected an object of weights." };
      const obj = parsed as Record<string, unknown>;
      const out: Record<string, number> = {};
      for (const k of field.keys) {
        const v = Number(obj[k.key]);
        if (!Number.isFinite(v)) return { ok: false, error: `${k.label} must be a number.` };
        if (v < 0 || v > 1) return { ok: false, error: `${k.label} must be between 0 and 1.` };
        out[k.key] = v;
      }
      return { ok: true, valueJson: JSON.stringify(out) };
    }
    case "string_list": {
      if (!Array.isArray(parsed) || parsed.some((v) => typeof v !== "string")) return { ok: false, error: "Expected a list of provider ids." };
      return { ok: true, valueJson: JSON.stringify(parsed) };
    }
    case "provider_map": {
      // payments.providers.availability — per-PSP enable/disable switches.
      // Strict shape: keys must be known PSP ids (PSP_SPLIT_CANDIDATES — no
      // new PSP ids can be planted from the settings surface), values must
      // be booleans. Partial maps are fine: readers merge with the registry
      // default, so a row written before a new PSP ships degrades safely.
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return { ok: false, error: "Expected an object of PSP switches." };
      const obj = parsed as Record<string, unknown>;
      const known = new Set(PSP_SPLIT_CANDIDATES.map((c) => c.id));
      for (const [k, v] of Object.entries(obj)) {
        if (!known.has(k)) return { ok: false, error: `Unknown PSP id '${k}'.` };
        if (typeof v !== "boolean") return { ok: false, error: `'${k}' must be true or false.` };
      }
      return { ok: true, valueJson: JSON.stringify(obj) };
    }
    case "readonly":
      return { ok: false, error: "This setting is written by the system and cannot be edited." };
    case "json":
    default: {
      if (parsed === undefined) return { ok: false, error: "Value must be valid JSON." };
      return { ok: true, valueJson: trimmed };
    }
  }
}
