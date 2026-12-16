// ============================================================================
// FUNNEL WEIGHTS — the realistic A-to-Z marketplace transition model.
// ----------------------------------------------------------------------------
// Part 3 §6 requires realistic funnel transitions rather than "every visitor
// completes every step". The programme's illustrative funnel
// (50k → 40k → 30k → 20k → 10k) is expressed here as PER-VISITOR stage
// probabilities (25k→10k scale factors identically):
//   homepage 100%  →  browse 80%  →  add-to-cart 60%  →  checkout 40%  →  pay 20%
// i.e. half of checkout-proceeders abandon after creating the order — those
// unpaid orders are REAL expiry-sweep work (F3 release) during the run.
//
// THINK TIME: exponential-ish human pauses per stage (min/modal/max seconds),
// shorter for impatient repeat actions (cart ops) and longer for considered
// ones (PDP reading, checkout review).
// RETRY: §6.8 — after 503/429/busy the client honours Retry-After (capped),
// retries ONCE with the SAME idempotency key (never re-keys a checkout intent),
// and abandons after one failed retry.
// ============================================================================
export const FUNNEL = {
  enter: 1.0, // every simulated visitor lands on the storefront
  browse: 0.8,
  addToCart: 0.6,
  checkout: 0.4,
  pay: 0.2,
};

export const THINK = {
  afterHome: { min: 0.5, modal: 1.5, max: 4.0 }, // s
  betweenBrowsePages: { min: 1.0, modal: 3.0, max: 8.0 },
  afterPdp: { min: 1.0, modal: 2.5, max: 7.0 },
  cartOps: { min: 0.4, modal: 1.0, max: 2.5 },
  beforeCheckout: { min: 1.0, modal: 3.0, max: 8.0 },
  beforePay: { min: 0.5, modal: 2.0, max: 5.0 },
};

/** Triangular-ish human pause (k6 sleep seconds). */
export function thinkTime({ min, modal, max }) {
  const u = Math.random();
  return min + u * (modal - min) + (u * u) * (max - modal);
}

// Browse behaviour mix inside the browse stage — a visitor flips through
// several of these before settling on a product (or leaving).
export const BROWSE_MIX = {
  listingPages: { weight: 5, pages: [1, 2, 3], sizes: [12, 24, 24] },
  searchSuggest: { weight: 2, queries: ["serum", "mug", "backpack", "cushion", "speaker", "sambal", "spf", "earbuds"] },
  storeFront: { weight: 1, stores: ["bytebazaar", "lumina-living", "glow-theory", "warung-satu", "trailkit-outdoors"] },
  productDetail: { weight: 4 }, // slug list is injected from live catalogue at setup
  relatedSearch: { weight: 1, queries: ["vitamin c", "hand made", "carbon", "linen", "ceramic"] },
};

// Cart behaviour inside the cart stage.
export const CART_MIX = {
  addQty: { min: 1, max: 3 },
  updateCartChance: 0.4, // visitor changes quantity once
  removeCartChance: 0.15, // visitor removes a line
  reFetchCartChance: 0.6, // drawer re-opens before checkout
};

// Payment behaviour inside the pay stage.
export const PAY_MIX = {
  duplicateWebhookChance: 0.05, // §6.5 duplicate delivery must converge (idempotent)
};

// Seller-side concurrent activity (§6.6) — read-heavy polling that mirrors the
// dashboards sellers keep open. Authenticated via seeded sandbox seller
// accounts (read-only endpoints — LT never mutates seller state).
export const SELLER_MIX = {
  emails: ["byte@nomofee.io", "lumina@nomofee.io", "glow@nomofee.io"],
  password: "Seller123!",
  poll: { dashboard: { weight: 3 }, orders: { weight: 3 }, me: { weight: 1 }, products: { weight: 2 } },
};
