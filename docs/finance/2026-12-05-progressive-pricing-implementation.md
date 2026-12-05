# NOMOFEE — Business Model Refactor & Progressive Pricing Implementation Report

**Date:** 2026-12-05
**Scope:** Master implementation prompt "NOMOFEE — BUSINESS MODEL REFACTOR & PRICING IMPLEMENTATION" (all 12 sections, Phases 1–8)
**Result:** **COMPLETE — 57/57 automated checks pass, lint clean, browser-verified end-to-end** (a real RM178 checkout charged the exact progressive fee RM2.78 and posted a balanced T1; the test artifact was surgically removed afterwards to keep the dataset clean).

---

## 1. What Was Changed

### 1.1 Progressive platform pricing (the launch fee model) — LIVE
- **New shared engine** `src/lib/platform-fee.ts` — THE single authoritative pricing source used by checkout, admin simulator, seller preview API and reporting: **2% first RM100 · 1% next RM400 · 0.75% above RM500 · minimum RM1.00 per successful seller order**, marginal-tier math in integer sen with a single final half-up rounding.
- **Versioned config** (`PlatformFeeConfig` model; v1 "Launch progressive pricing" seeded and **active**). Activation is exclusive + audited; every order freezes its `feeConfigVersion`, campaign trace and full calculation breakdown — pricing changes are always NEW versions; historical transactions are never modified.
- `computeOrderCommissions` (lib/commission.ts) now computes the fee **per seller order** and allocates it across items (proportional to eligible base, remainder to largest line). The RM1 minimum applies **once per order — never per product line**; different sellers calculate independently; fee holidays still force 0%.
- The Option-B ledger invariant **Σ sellerNet + Σ commission + Σ affiliatePool === order total is preserved unchanged** (verified live).

### 1.2 PSP cost separation (seller-borne, never platform money)
- New ledger account **`PLATFORM:PSP_PASS_THROUGH`**, completely separate from `PLATFORM:REVENUE_COMMISSION`.
- **T1** (`postOrderPaid`) accepts an optional actual PSP charge reported with the payment event: seller payable credit reduced by the fee, PSP line booked to the pass-through account (group-level fee allocated across orders by total).
- **T8** (`postPspCharge`, new recipe): settlement-time true-up with per-order+sequence dedup keys; recorded via audited admin endpoint `POST /api/admin/orders/[id]/psp-charge` (`payouts.manage` + MFA). Webhook processor reads an optional `pspFeeMinor` field — **no invented rates anywhere**.
- **Seller pricing preview API** (`POST /api/store/pricing/preview`): shows estimated PSP charges ONLY when an admin configures real provider rates (`psp.fee_estimates` Setting, admin UI included, ships empty by honesty rule); otherwise a clear "charged separately by your provider" note. Estimated vs actual disclosure built in.
- Accounting policy documented: `docs/finance/psp-and-fee-refund-policy.md` (PSP fees are NOT reversed on refunds — providers don't return them; platform fee reversals stay proportional from frozen snapshots).

### 1.3 Seller pricing experience (Phase 3 UI)
- **Live pricing preview panel** in the seller product form (`src/components/seller/pricing-preview.tsx`): debounced backend calls (backend = source of truth), quantity selector for order-level estimates, per-stage breakdown, minimum-fee adjustment line, **effective NOMOFEE rate displayed separately from PSP**, estimated earnings before/after PSP, campaign banner with savings, bundling hint, disclaimer. Browser-verified against both prompt examples:
  - RM20 → raw RM0.40, min adjustment +RM0.60, fee **RM1.00**, effective **5.00%**, proceeds RM19.00 ✓
  - RM600 → RM2+RM4+RM0.75, fee **RM6.75**, effective **1.125%**, proceeds RM593.25 ✓
  - RM20 ×2 → ONE RM1 minimum across the order (not RM2) ✓

### 1.4 RM1 DAYS campaign engine (Phase 5)
- **`FeeCampaign` model + engine**: during an active eligible window the platform fee is **capped** (default RM1) per qualifying seller order — standard pricing untouched; PSP never discounted; defensive window re-validation inside the pure engine (a stale campaign can never cap a fee).
- Eligibility: all sellers or a seller list; optional category filter; **Asia/Kuala_Lumpur** admin input stored as exact UTC instants (expiry deterministic); status derivation (scheduled/active/expired/disabled); per-campaign reporting (qualifying orders, seller savings).
- Seeded example: **"RM1 Days — 12.12 Year-End Sale"** (12–14 Dec 2026, scheduled).

### 1.5 Operations restructure (Phase 4 — seller-first after-sales)
| Domain | Model implemented |
|---|---|
| **Returns & exchanges** | NEW `ReturnRequest`/`ReturnMessage` models + buyer submit → **routed to seller** (48h response SLA flag) → seller approve/reject/request-info/resolve with conversation; buyer cancel; **escalation → linked Dispute → admin mediation** (`/api/admin/returns/[id]/resolve`). Money never moves here. |
| **Refund processing** | PRESERVED seller-requested flow (seller request → admin approve → admin process = only money step, T5, proportional reversal from frozen snapshots incl. progressive/campaign amounts). Partial refunds + cumulative cap + exactly-once T5 dedup intact. |
| **Dispute mediation** | Dispute statuses extended (`seller_review`, `escalated`), linked to ReturnRequests, full audit trail; admin resolution clears both. |
| **Fraud investigation** | NEW `FraudReport` model; sellers request investigations (`/api/store/fraud-reports`); admin queue + findings/assignment (`disputes.manage`). Baseline payment-security monitoring untouched. |
| **Counterfeit/prohibited** | NEW `ProductReport` model + buyer report endpoint (`POST /api/products/[id]/report`, wires the previously dead `Product.reportsCount`) + admin enforcement queue with one-click **listing ban** (`products.moderate`). |
| **Buyer complaints** | SupportTicket extended (`openedByType`, `buyerEmail`, `escalatedAt`); buyer files complaints against a store/order → **seller responds first** → buyer escalates → admin tickets view with source filter. |

### 1.6 Admin console (Phase 6)
- **New "Platform Pricing" view** (Finance group): 4 tabs — Progressive Pricing (version history, create, exclusive activation, orders-priced-per-version), RM1 Days Campaigns (CRUD + reports), PSP Estimates (per-method rate configuration with honesty guardrails), **Revenue Summary** (platform fee revenue net of reversals vs PSP pass-through vs campaign discounts — separate by design).
- **New views:** Returns & Exchanges (mediation queue), Fraud Reports, Product Reports (Orders/Catalog groups).
- Refunds view unchanged (money flow untouched); simulator + legacy commission views now render progressive traces.
- Every mutation audited (`auditAdmin`), all admin routes cap-gated + MFA-gated as before.

### 1.7 Seller & buyer surfaces
- Seller: **Returns tab** in Orders (full queue + respond dialog + messages), **Buyer Complaints inbox** (settings-adjacent panel), pricing panel in product form, seller terms now render the progressive phrase everywhere (`platformFeePhrase` updated; terms API carries `pricingMode`/stages/min).
- Buyer: **"My Returns" + "My Complaints"** in the Me hub (submit, converse, cancel, escalate).

## 2. What Was Reused (nothing rebuilt)

- The entire checkout/payment/webhook/ledger/refund/payout architecture — the progressive engine plugs into `computeOrderCommissions` exactly where the legacy chain computed, and `postOrderPaid` gained an optional line (legacy callers byte-compatible).
- Money helpers (`divHalfUp`, `allocateProportionally`), rate-context batching (extended, not replaced), seller-terms plumbing, admin audit/log/notification helpers, RBAC + MFA gates, all shadcn/ui patterns.
- The legacy percent/fixed/holiday/override chain is **retained as rollback + historical-order semantics** (deactivate the progressive config to return to it).

## 3. What Was Removed/Deprecated

- **Nothing removed.** The legacy Commission settings UI is relabelled "Commission (Legacy)". The old buyer return-request → Dispute sink is superseded (the endpoint now creates ReturnRequests; legacy Dispute rows remain readable in order detail).

## 4. Database Changes (prisma db push — additive only)

**New models:** `PlatformFeeConfig`, `FeeCampaign`, `ReturnRequest`, `ReturnMessage`, `FraudReport`, `ProductReport`.
**Extended:** `Order` (+`feeConfigVersion`, `feeCampaignId`, `campaignSavingsMinor`, `pspFeeMinor`, `pspFeeNote`, `pspFeeRecordedAt`), `OrderItem` (+`pspFeeMinor`), `PaymentGroup` (+`pspFeeMinor`, `pspFeeSource`), `Dispute` (+`returnRequestId`, `escalatedAt`, status values), `SupportTicket` (+`openedByType`, `shopperId`, `buyerEmail`, `escalatedAt`).
**Seeded:** fee config v1 (active) + scheduled 12.12 campaign. All new columns default safely for existing rows.

## 5. API Changes (all additive)

- **Admin:** `/api/admin/fee-configs` (GET/POST) + `/[id]/activate`; `/api/admin/fee-campaigns` (GET/POST) + `/[id]` (PATCH/DELETE); `/api/admin/psp-fee-schedule` (GET/PUT); `/api/admin/pricing/revenue-summary` (GET); `/api/admin/orders/[id]/psp-charge` (POST); `/api/admin/returns` (GET) + `/[id]/resolve` (POST); `/api/admin/fraud-reports` (GET) + `/[id]` (PATCH); `/api/admin/product-reports` (GET) + `/[id]` (PATCH); `/api/admin/tickets` (+`source` filter, complaint fields).
- **Seller:** `/api/store/pricing/preview` (POST); `/api/store/pricing/status` (GET); `/api/store/returns` (GET) + `/[id]/respond` + `/[id]/message`; `/api/store/complaints` (GET) + `/[id]/reply` + `/[id]/resolve`; `/api/store/fraud-reports` (GET/POST).
- **Buyer:** `/api/me/orders/[orderNumber]/return-request` (rewritten → ReturnRequests; GET returns new + legacy); `/api/me/returns` (GET) + `/[id]/message|cancel|escalate`; `/api/me/complaints` (GET/POST) + `/[id]/message|escalate`; `/api/products/[id]/report` (POST).
- **Webhook:** optional `pspFeeMinor` body field on payment events.

## 6–7. Dashboard Changes

Seller: pricing preview panel (products), Returns tab (orders), complaints panel, progressive terms phrasing everywhere. Admin: Platform Pricing view, Returns/Fraud/Product-Reports views, tickets source filter.

## 8. Financial & Accounting Changes

- New account `PLATFORM:PSP_PASS_THROUGH` (liability) + T8 recipe; T1 optional PSP line; revenue summary reports fee revenue and PSP pass-through **separately**.
- Refund reversals unchanged mechanically (snapshot-proportional) — now correctly reverses progressive-allocated and campaign-capped fees by construction.
- Policy doc: `docs/finance/psp-and-fee-refund-policy.md`. Ledger re-verified after the live e2e test: **43 txns, 0 unbalanced, 0 duplicate dedup keys**.

## 9. Tests Performed & Actual Results

1. **`bun scripts/verify-progressive-pricing.ts` — 57 passed / 0 failed**, covering: every prompt-specified order value (RM1→RM10,000 incl. RM49.99/RM100.01/RM500.01 boundary cases); minimum-once-per-order (multi-line vs split orders, bundling benefit); threshold continuity (+1 sen never reduces the fee); marginal tier rates; half-up rounding (RM333.33/.35/.50); effective percentages (5.00%, 1.125%); PSP estimate separation & no-invented-rates fallback; campaign cap/savings/expiry/timezone/idempotency/no-PSP-discount; live-DB commission-engine progressive mode; the ledger invariant on a 3-line order; **rollback-safe T1 (with PSP line, balanced, seller payable reduced) and T8 (balanced) postings**; dedup-key shapes; zero duplicate ledger dedup keys; historical-order preservation.
2. **End-to-end live test:** registered shopper → cart (RM178) → checkout → mock-PSP payment → **order frozen with `pricing_mode: "progressive"`, fee RM2.78 (2%×RM100 + 1%×RM78), sellerNet RM175.22, effective 1.5618%** → **T1 posted balanced** (DR GATEWAY 17,800 / CR PAYABLE 17,522 + CR COMMISSION 278). Test artifact then surgically removed (T1 deleted, stock restored, wallet cache refreshed, throwaway account deleted) — ledger integrity re-verified.
3. **Browser verification (agent-browser):** marketplace loads; seller login → product form → **pricing preview panel matches prompt Examples A & B exactly** (incl. qty=2 order-level estimate); seller Returns tab renders; admin MFA re-enrolment + login → **Platform Pricing view** (v1 active, campaign table with 12.12 entry, revenue summary showing real ledger numbers with separated PSP line).
4. **Lint:** 0 errors (39 pre-existing warnings unchanged). **Typecheck:** clean across app + both mini-services.

## 10. Outstanding Legal / Operational / PSP Dependencies

1. **PSP integration unchanged** — mock provider still the only registered rail; the optional `pspFeeMinor` webhook field and T8 flow activate with a real provider. PSP selection (D1–D5) remains the launch blocker.
2. **PSP estimate schedule ships EMPTY by policy** — an administrator must enter real provider rates (admin → Platform Pricing → PSP Estimates) before sellers see estimated processing figures.
3. **Legal review needed** on: the PSP-fees-non-refundable-on-refunds clause (seller agreement + buyer refund policy), the seller-first returns/complaints model (consumer-protection obligations preserved — platform mediation retained), and the affiliate terms page (pre-existing gap).
4. **Refund window policy** (no time limit) remains open (pre-existing).
5. **Seller-facing campaign visibility** currently lives in the pricing preview panel; a dashboard-wide banner could be added later.
6. The old buyer return-request GET keeps returning legacy disputes alongside new returns — remove after a transition period.

**Non-negotiables honoured:** no rebuild; no broken stores; no weakened financial safeguards (invariants/dedup/idempotency all re-verified); no invented PSP rates; no per-line minimums; no accumulated-sales pricing; no historical modifications; no silent payment-workflow changes; legally gated finance services remain dormant.

---

# Amendment — Integer Arithmetic Audit (2026-12-05, post-implementation)

**Trigger:** owner question — *"Have you ensured the implementation is using 100% integers and NOT floating-point decimals, especially for the %?"*

**Honest pre-audit answer:** amounts were 100% integer minor units (sen), but **percentage rates were stored, transported and snapshotted as floats** (`percent: 0.75`), converted to integer basis points only inside the calculation via `Math.round(percent × 100)`. While mathematically safe for ≤2-decimal rates, that design (a) was not "100% integers" as required, and (b) had a real gap: `validateStages` accepted ANY float, so an admin entering `0.125%` would silently be priced at `0.13%`.

**Remediation — integer basis points (bps) end-to-end** (1% = 100 bps, 0.75% = 75 bps — same convention as the existing `affiliateRateBps`):

| Layer | Before | After |
|---|---|---|
| `FeeStage` type | `percent: number` (float) | `bps: number` (integer) |
| `PlatformFeeConfig.stagesJson` storage | `[{"uptoMinor":10000,"percent":2},…]` | `[{"uptoMinor":10000,"bps":200},…]` (single config row migrated, lossless, asserted) |
| Fee computation | `portion × Math.round(percent×100)` | `portion × bps` — pure integer accumulation, ONE final half-up division by 10⁴ |
| Effective rate | `effectivePercent` float division | `effectiveBps` = ⌈fee×10⁴/subtotal⌉½ and `effectivePermille` = ⌈fee×10⁵/subtotal⌉½ — both integers (1125 → "1.125%") |
| PSP estimate schedule | `{percent: 0.5}` floats | `{bps: 50}` integers (read boundary converts legacy rows) |
| Admin API input | float percent accepted | integer bps required; legacy percent accepted ONLY when exactly convertible (≤2 dp) — `0.125` is REJECTED, never rounded |
| Order item snapshot (`breakdownJson`) | `effective_percent` float, float stage rates | `effective_bps` / `effective_permille` / `stage_parts[].bps` — all integers |
| `OrderItem.commissionPercent` (Float column) | effective float percent | unchanged semantics, now derived from integer permille (÷1000); documented **display-only** — the authoritative snapshot is the integer breakdown |
| UI forms (admin pricing, PSP schedule) | `Number(form.percent)` floats | strict `percentStrToBps` parser (regex ≤2 dp) → integer bps payload |
| UI display | `percent.toFixed(3)` | `formatBps`/`formatPermille` — integer math + string ops, no float division |
| Display fallback | — | admin simulator trace shows legacy `effective_percent` as "(legacy snapshot)" for pre-audit records |

**Backward compatibility:** `parseStages`/`parsePspRate` convert pre-audit float rows exactly once at the read boundary (non-convertible values are dropped, never rounded); historical order snapshots are never recomputed (none existed in progressive mode at audit time — all 34 paid orders were legacy mode, untouched).

**Where floats legitimately remain:** (1) the DORMANT legacy `CommissionSetting`/`CommissionOverride`/`FeeHoliday` Float columns and `commissionOf()` — rollback path only, inactive while a PlatformFeeConfig is active; (2) display strings produced FROM integers; (3) the informational `OrderItem.commissionPercent` Float column (display-only, documented in schema).

**Verification — `bun scripts/verify-progressive-pricing.ts`: 108 passed / 0 failed** (was 57). New section H asserts: `percentToBps` exact-conversion/rejection cases; `validateStages` integer-bps enforcement (112.5 bps rejected); legacy-shape parse conversion; formatter outputs; the engine equals an INDEPENDENTLY recomputed integer implementation across 11 subtotals (1…1,000,000 sen); all stage parts/effective rates are integers.

**Live e2e re-verification after the refactor:** browser checkout (RM199 Pulse ANC Earbuds, mock PSP) → order `NM-103703` frozen with `stage_parts: [{bps:200, fee:200},{bps:100, fee:99}]`, `effective_bps: 150`, `effective_permille: 1503`, fee RM2.99 exact, `sellerNet 19601 + commission 299 === subtotal 19900`; seller pricing preview renders `2%`/`0.75%` stage labels, effective `5.000%` (RM20) and `1.125%` (RM600) from integer permille; ledger T1/T8 rollback-safe postings re-verified. **Lint 0 errors; `tsc --noEmit` 0 errors in src/.**
