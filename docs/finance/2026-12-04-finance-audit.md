# NOMOFEE — Finance Audit & Incident Report

**Date:** 2026-12-04 (Asia/Kuala_Lumpur)
**Scope:** Two reported incidents (mock payment "Not found"; "RM1 flat commission stated 8%") + full cross-check of every claim in `docs/finance/finance-master-reference.md` against the live codebase and database.
**Reference docs:** `docs/finance/finance-master-reference.md` (master), `docs/finance-refund-policy.md`, `docs/ops/production-readiness.md`, `docs/affiliate/commission-definitions.md`, `docs/late-payment-refund-runbook.md`.
**Verification surface:** production preview server (`127.0.0.1:3000`, NODE_ENV=production — the deployment the IDE preview actually serves), dev server (`:3002`), live PostgreSQL (Supabase) database, and end-to-end browser runs through the platform gateway (`:81`).

---

## Contents

1. [Executive summary](#1-executive-summary)
2. [Incident 1 — Mock payment shows "Not found"](#2-incident-1--mock-payment-shows-not-found)
3. [Incident 2 — "RM1 flat commission" vs "8%"](#3-incident-2--rm1-flat-commission-vs-8)
4. [Full finance cross-check — master reference vs code vs live DB](#4-full-finance-cross-check--master-reference-vs-code-vs-live-db)
5. [Ledger & money-integrity results](#5-ledger--money-integrity-results)
6. [New findings (this audit)](#6-new-findings-this-audit)
7. [Residual risks & recommendations](#7-residual-risks--recommendations)
8. [Change log](#8-change-log)

---

## 1. Executive summary

| # | Item | Verdict |
|---|---|---|
| 1 | Mock payment "Not found" on the sandbox gateway modal | **Root-caused & fixed.** Two stacked production-mode gates denied the mock rails: the simulate endpoints' fail-closed `psp.mock.enabled` check (404) and the webhook processor's `PROVIDER_SANDBOX_ONLY` check (403) — the operator opt-in Setting row was never written, and even if it had been, the second gate would still have refused. Fixed in code + by writing the opt-in row; verified end-to-end in production mode through the gateway. |
| 2 | "Configured fixed RM1 commission per checkout, still stated/charged ~8%" | **Root-caused & fixed.** The saved configuration (0.5% + RM 1.00 minimum floor) was a floor, not a flat fee, and seeded category rates (Beauty 9%, Fashion 10%, Electronics 6%, F&B 5%) plus a seller-scope override row (10%) sit ABOVE the global default in the resolution chain — a Beauty test order was charged 9% (RM 14.31). The platform is now a true flat **RM 1.00 per seller order (0% + RM1 fixed fee)**, verified against both stores including the previously-9% one. |
| 3 | Master-reference cross-check | **All §17 constants and §20 gap claims verified accurate** against current code (spot-list in §4). The doc's commission rows described the SEED defaults, not the live configured values — now updated. |
| 4 | Ledger integrity | **493/493 ledger transactions balanced · 0 duplicate dedup keys · 0 wallet cache drift** across 48 wallets. Order split invariant holds for 425/432 paid-status orders; the 7 exceptions are explained historical artifacts (§5). |
| 5 | New findings | 4 new findings (§6): orphaned affiliate liability RM 86.40 from 2026-10-30 load tests; two stale repo verification tools; one synthetic test order. **UPDATE 2026-12-05: F-1 and F-4 are now RESOLVED — the operator-directed load-test purge (`docs/finance/2026-12-04-loadtest-purge.md`) scraped all load-test data to none, including the orphaned liability (account now 0 lines / RM 0.00) and both NM-PDPATEST rows. The split invariant is now 34/34 exact.** |

**Both incidents are fixed, deployed to the preview the user sees, and verified end-to-end.** The platform's money math (checkout freeze → T1 ledger → hold → wallet) is internally consistent.

---

## 2. Incident 1 — Mock payment shows "Not found"

### 2.1 Symptom (as reported)

On the payment gateway sandbox modal ("NOMOFEE Secure Checkout — Sandbox"), clicking **any** button — *Pay Now* or *Simulate declined payment* — produced "Not found". The only working action was *Cancel and return*, so no mock payment could ever complete.

### 2.2 Reproduction & root cause

The modal itself loads fine — `GET /api/checkout/payments/[ref]` has no production gate. The failing call is the button action, `POST /api/checkout/payments/[ref]/simulate`, whose error toast surfaces the raw message "Not found".

The user's preview is served by the **production preview server** (`scripts/start-preview.ts` → `node .next-preview/standalone/server.js` with `NODE_ENV=production` on `127.0.0.1:3000`; the platform gateway `:81` hardwires its default route there). In production mode the mock payment path is blocked by **two stacked gates**:

1. **Simulate-route gate (the 404 the user saw).** `src/app/api/checkout/payments/[ref]/simulate/route.ts:35` refuses with `404 NOT_FOUND` when `NODE_ENV=production` and `mockPspAllowed()` is false. `mockPspAllowed()` (`src/lib/psp.ts:206-214`) reads Setting **`psp.mock.enabled`** and fails closed on a missing/malformed row (F-13 remediation — previously the absent row defaulted open, which is what older demo deployments relied on). **This deployment never wrote the row** (confirmed: no `Setting` row before this fix), so every simulate call returned 404 "Not found".
2. **Webhook-processor gate (latent second blocker).** Even with the row set, `processPaymentWebhook` (`src/app/api/webhooks/payments/process.ts:152-158`) threw `403 PROVIDER_SANDBOX_ONLY` for any provider resolving to the sandbox-only mock in production. The opt-in row alone would have changed 404 → 403 without restoring the demo. (The refund-reconcile cron already honoured `mockPspAllowed()` at `api/cron/refund-reconcile/route.ts:87` — the processor was the inconsistent one.)

Timing note: the `.next-preview` build had also been wiped (platform reboot), leaving the gateway 502 — the preview stack was rebuilt as part of this fix (`bun run build:preview` + supervisor), so the deployment the user sees is the fixed code.

### 2.3 Fix

**Code** — the provider-sandbox gate now honours the operator opt-in, exactly like the refund-reconcile cron (fail-closed default unchanged; explicit opt-in works end-to-end):

```ts
// src/app/api/webhooks/payments/process.ts
const psp = resolvePspProvider(input.provider);
if (psp.sandboxOnly && process.env.NODE_ENV === "production" && !(await mockPspAllowed())) {
  throw new ApiError(403, "PROVIDER_SANDBOX_ONLY", ...);
}
```

**Data** — the documented operator opt-in was written for this demo deployment (audited): `Setting["psp.mock.enabled"] = true`. The admin toggle for this exists at Admin → System → Settings → Gateway ("Sandbox mock payment rails"); `src/lib/psp.ts`'s stale pre-F-13 comment (which still described the default-open behaviour) was corrected.

**Security posture:** unchanged for real production — a missing or malformed row still denies the mock rails (404/403 fail closed). Only an explicit, audited Setting row enables them.

### 2.4 Verification (production mode, through the gateway)

| Step | Result |
|---|---|
| `POST /api/checkout/create` on `:3000` (NODE_ENV=production) | `NM-103697/103698` created, paymentRef `ref_fb66…` |
| `POST …/simulate {result:"succeeded"}` on `:3000` | **HTTP 200** — both orders `paid` (previously 404 "Not found") |
| `POST …/simulate {result:"failed"}` on `:3000` (second group) | **HTTP 200** — session `failed` (decline button works) |
| Browser E2E through gateway `:81`: sign-in → cart → 3-phase checkout → modal → **Pay Now** | **"Payment confirmed"** → order status page; no console/page errors |
| T1 ledger postings for the paid orders | Balanced; seller payable with 7-day `availableAt`; commission RM 1.00 |

---

## 3. Incident 2 — "RM1 flat commission" vs "8%"

### 3.1 What was actually configured (audit trail)

`AdminAuditLog` shows exactly one commission-settings change, on **2026-10-23 07:43 UTC** by `admin@nomofee.io`:

```json
before: { defaultPercent: 8,   fixedFeeMinor: 0, minCommissionMinor: 0,   … }
after:  { defaultPercent: 0.5, fixedFeeMinor: 0, minCommissionMinor: 100, … }
```

So the operator's "RM1 fixed commission" attempt was entered as **0.5% default + RM 1.00 minimum floor**.

### 3.2 Why that did not produce a flat RM1 (three stacked causes)

1. **A floor is not a flat fee.** `computeOrderCommissions` (`src/lib/commission.ts:567-581`) floors only the *percent part* at `minCommissionMinor`. At 0.5%, any order above **RM 200** pays more than RM 1 (e.g. RM 500 → RM 2.50) — the commission still scales with order value.
2. **Seeded scoped rates outrank the global default.** The M09 resolution chain is fee holiday → product → **category (and its ancestors)** → seller → global default. The seed data set category rates — Electronics **6%**, Fashion **10%**, Beauty **9%**, F&B **5%** — and a seller-scope `CommissionOverride` row (Glow Theory, **10%**). Category beats global, so e.g. the operator's own test order **NM-103694** (Glow Theory "Barrier Repair Serum", Beauty) was charged **9% = RM 14.31** on 2026-12-04 — *after* the RM1 configuration. This is the "somehow it still charged percentage" experience (the long-standing 8% default the platform carried since seeding is what made it read as "still 8%": historical orders, seeded data, and the finance master reference all say 8%).
3. **Config trap: floor + fixed fee stack.** Had the operator set *both* `fixedFeeMinor=100` and `minCommissionMinor=100` with `defaultPercent=0`, the engine would charge **RM 2** (percent part floored to RM 1, plus the RM 1 fixed fee). The floor had to be cleared for a true flat RM 1.

All live display surfaces were verified correct-but-incomplete: `/api/store/terms` and `/api/platform/terms` returned the real configured values (0.5%, min RM 1) — nothing displayed a hard-coded 8%. The seller-facing copy, however, printed only the percent ("Flat 0.5% platform commission…"), hiding the configured minimum/fixed parts — fixed as part of this incident (§3.3).

### 3.3 Fix (honouring the stated intent: flat RM 1.00 commission)

Applied by `scripts/remediate-2026-12-04-finance.ts` (idempotent, every mutation audit-logged, attributed to the superadmin):

| Change | Before | After | Why |
|---|---|---|---|
| `CommissionSetting.defaultPercent` | 0.5 | **0** | no percentage component |
| `CommissionSetting.fixedFeeMinor` | 0 | **100** | the flat RM 1.00 per order |
| `CommissionSetting.minCommissionMinor` | 100 | **0** | floor would stack with the fixed fee (RM 2) |
| `Category.commissionPercent` (×4) | 6 / 10 / 9 / 5 | **null** | so the global rule resolves for every product |
| `CommissionOverride` row (seller-scope, 10%) | active | **deleted** | so no seller percentage outranks the flat fee |
| `Setting["psp.mock.enabled"]` | absent | **true** | incident 1 opt-in |

Deliberately untouched: ByteBazaar's `holdDaysOverride=10` (a payout hold, not a commission) and the lapsed "Merdeka F&B Fee Holiday" (ended 2026-10-27; a holiday only waives the percent part, which is now 0 anyway).

**Semantics note for finance:** the fixed fee is **per seller order** (each seller group in a checkout is its own order with its own commission snapshot and T1). A single-seller checkout pays exactly RM 1.00; a 2-seller cart pays RM 1.00 per seller (RM 2.00 total) — this matches the admin UI label "Fixed fee per order (RM)" and the per-seller ledger accounting.

**Honesty fix in UI copy:** all seller-facing fee copy now composes the full effective fee (percent + fixed + min) via a new `platformFeePhrase()` helper (`src/components/seller/ui-bits.tsx`) — pre-auth landing, terms alert, dashboard stat card, wallet "commission paid" and order-credit explainer, and settings marketplace-opt-in copy. Under the new config these read: **"+ RM 1.00 fixed fee per order"**.

### 3.4 Verification

| Order | Store | Subtotal | Commission charged | Rule |
|---|---|---|---|---|
| NM-103695 (API, dev) | Lumina Living (was 0.5%+floor) | RM 89.00 | **RM 1.00** (fixed=100) | global |
| NM-103696 (API, dev) | **Glow Theory (was 9% → RM 14.31)** | RM 278.00 | **RM 1.00** (58+42 allocated) | global |
| NM-103699/700 (production `:3000`) | Lumina + Glow Theory | RM 89 / RM 159 | **RM 1.00 each** | global |
| NM-103701 (browser E2E via `:81`) | Glow Theory, 2 items | RM 337.00 | **RM 1.00** (53+47) | global |

T1 invariant holds on every one: `sellerNet + commission + affiliatePool === order total` (e.g. 33700 = 33600 + 100 + 0). The previously-9% Beauty products now resolve to the global flat fee.

---

## 4. Full finance cross-check — master reference vs code vs live DB

Every load-bearing claim in `docs/finance/finance-master-reference.md` was re-verified against the current code (file:line) and, where data-dependent, the live database.

### 4.1 §17 constants — verified accurate

| Constant | Doc claim | Verified at | Status |
|---|---|---|---|
| Default commission | 8% (seed) | `schema.prisma:30` default; **live DB now 0% + RM1 fixed (this remediation)** | ✓ (doc updated) |
| Payout hold | 7 days from payment | `schema.prisma:35`; `process.ts:392,758` | ✓ |
| Min seller payout | RM 10.00 | `settings-registry.ts:178-185`; `store/payouts/route.ts:63`; DB `payout.min_minor=1000` | ✓ |
| Payment window | 30 min | `checkout/create/route.ts:283` | ✓ |
| Webhook freshness | ±10 min | `process.ts:76` (`WEBHOOK_TS_WINDOW_MS = 10 * 60_000`) | ✓ |
| Webhook secret prod | fail-closed 503 | `process.ts:60-71` (`WEBHOOK_SECRET_UNSET`) | ✓ |
| Standard shipping | RM 8, free ≥ RM 100/group | `checkout/pricing.ts:12` | ✓ |
| Express shipping | RM 15, never free, not East MY | `pricing.ts:13,18` (`Sabah/Sarawak/Labuan` excluded) | ✓ |
| Auto-receipt / auto-complete | 14 d / 30 d | `order-completion.ts:30,33` | ✓ |
| Affiliate ceiling | 10% (1000 bps) | `affiliate.ts` DEFAULTS (`maxRateBps: 1000`) | ✓ |
| Affiliate attr / sponsor / review | 30 d / 30 d / 14 d | `affiliate.ts` DEFAULTS | ✓ |
| Affiliate min payout | RM 10.00 | `affiliate.ts` (`minPayoutMinor: 1000`) | ✓ |
| Affiliate sponsor split | 90/10, OFF by default | `affiliate.ts:145` (`sponsorEnabled: false` default) | ✓ |
| Voucher percent cap | ≤ 90% | `vouchers.ts:134,215` | ✓ |
| Review reward | 5 points (1 pt = RM 0.01) | `review-rewards.ts:29-31` | ✓ |
| Simulate / webhook rate limits | 10/min · 60/min per IP | `simulate/route.ts:29`; `webhooks/[provider]/route.ts:24` | ✓ |
| Split invariant | Σnet+Σcomm+Σaff === total | `commission.ts:420-451,583-597` + live check (§5) | ✓ |
| Money units | integer minor units, half-up commission | `money.ts` | ✓ |

### 4.2 §20 honest gaps — all still true

| # | Doc claim | Re-verified |
|---|---|---|
| 1 | No live PSP; only sandbox mock registered; Stripe-MY scaffold unregistered | ✓ (`PSP_PROVIDERS` registry unchanged) |
| 2 | Payouts fully manual; schedule setting unwired; no CSV endpoint | ✓ |
| 3 | No refund/dispute time window (status-gated only) | ✓ (no `Date.now` check in `refund-request`) |
| 4 | Fee-holiday `percent` dead — always full 0% waiver | ✓ (`commission.ts:301-308` forces `percent: 0`) |
| 5 | Override-row `fixedFeeMinor`/`holdDays` don't reach the money path | ✓ (`commission.ts:509` reads global settings only; hold from `seller.holdDaysOverride ?? settings` at `process.ts:392,758`) |
| 6 | Plan model inert | ✓ (zero `db.plan` reads in `src/`) |
| 7 | `graceDaysAfterDelivered` stored, unimplemented | ✓ (no money-path read) |
| 8 | Chargebacks not implemented | ✓ |
| 9 | KYC display-only; unverified bank still payable (warned) | ✓ (no `kycStatus` gate on payout routes; batch prefers `verified` but falls back to first account) |
| 10 | `reservedMinor` dead; T2 dormant; `failed→processing` allowed but unrouted | ✓ (no `reservedMinor` writes; no retry route) |
| 11 | No admin route for platform vouchers; no funder/budget fields | ✓ (no admin voucher route) |
| 12 | Tax scaffold (always 0) | ✓ |
| 13 | Stale "RM 100 payout" in `docs/ops/production-readiness.md:48` | ✓ (still stale — real min RM 10) |
| 14 | Courier booking free mock | ✓ |
| 15 | `docs/finance-refund-policy.md` §2 T5 journal omits affiliate debit lines | ✓ (code is truth) |

### 4.3 Doc drift found & corrected (this audit)

- **§3.1 / §17 / §21 described seed values, not live values.** The live CommissionSetting had been changed on 2026-10-23 (0.5% + RM1 floor) and is now the flat RM1 (this remediation). The master reference is updated to state both (seed default vs live configured) — see §8.
- **§5.2 / §21 `psp.mock.enabled` "unset (fail-closed)"** — now set to `true` for this demo deployment (audited). Doc updated.
- **`src/lib/psp.ts` stale comment** describing the pre-F-13 default-open behaviour — corrected (the FIN-2b/F-13 doc block now matches the fail-closed code).

---

## 5. Ledger & money-integrity results

Independent recomputation over the live database (2026-12-04):

| Check | Result |
|---|---|
| Ledger transactions balanced (DR=CR per transaction) | **493 / 493** ✓ |
| Duplicate `dedupKey` postings | **0** ✓ (idempotency holds) |
| Wallet cache vs ledger truth (`pendingMinor`/`availableMinor` recomputed from lines) | **48 / 48 wallets exact** ✓ |
| Order split invariant (Σ sellerNet + Σ commission + Σ affiliatePool === total) | **425 / 432** paid-status orders ✓ — 7 exceptions, all explained below |
| T1 hold windows | `availableAt = paidAt + 7 d` (10 d ByteBazaar override) on every recent posting ✓ |
| Webhook log / signature discipline | invalid+stale deliveries logged with `signatureValid=false` (spot-checked) ✓ |

**The 7 split-invariant exceptions (all historical, none from current code paths):**

- **NM-103656…103661 (6 orders, 2026-10-30, load-test runs):** each T1 balances internally but includes a `PLATFORM:AFFILIATE_LIABILITY` credit (RM 19.90 ×3, RM 8.90 ×3) that is **not backed by any `AffiliateCommission` entry** — the items' frozen `affiliatePoolMinor` is 0. These were minted during the 2026-10-30 k6 deployment-smoke runs, before the current freeze discipline (pool frozen on item + entry posted in the same payment transaction). See finding F-1.
- **NM-PDPATEST1 (2026-11-10):** a synthetic DB-inserted test order (zero-amount items, no payment, no T1). Not a checkout product.

**RESOLVED 2026-12-05 (see `docs/finance/2026-12-04-loadtest-purge.md`):** all seven exception orders (and every other load-test artifact) were purged; the split invariant now holds for **34/34** paid-status orders — the entire remaining dataset.

All orders created after 2026-11-01 — including every order minted during this audit's verification — satisfy the invariant exactly.

---

## 6. New findings (this audit)

| # | Finding | Severity | Detail |
|---|---|---|---|
| **F-1** | **Orphaned affiliate liability RM 86.40** | Medium (accounting) | `PLATFORM:AFFILIATE_LIABILITY` carried RM 86.40 of credits from the 6 load-test orders above with zero commission entries — it can never be paid out (payouts pay entries) and never be released. ~~Recommendation: a one-off T6-style adjustment entry~~ **RESOLVED 2026-12-05: resolved by deletion instead of adjustment — the load-test purge removed the load-test T1 credits themselves (the account is now 0 lines / RM 0.00; a follow-up survey also found RM 9.95 more of the same class, all purged). See `docs/finance/2026-12-04-loadtest-purge.md`.** |
| **F-2** | **`scripts/fin-reconcile.ts` is dead code** | Medium (tooling) | The repo's independent reconciliation suite references `CommissionSetting.defaultBps` / `Category.commissionBps` — columns that no longer exist (schema uses `*Percent`). It crashes on launch (Prisma validation). It silently rotted after the bps→percent schema change. Recommendation: update to the current schema or delete; until then it must not be cited as an active control. |
| **F-3** | **`scripts/verify-finance-hardening.ts` cannot run** | Medium (tooling) | Its admin login predates mandatory admin MFA: the login endpoint correctly returns `{mfaRequired: true}` without a token, and the script aborts. The FIN-4 gate it claims to provide is currently unrunnable. Recommendation: add a TOTP-aware login helper (env-provided code) or a service-account path. |
| **F-4** | **Synthetic order rows in the demo DB** | Low | `NM-PDPATEST1/2` (hand-inserted, 2026-11-10) pollute finance reports (they appear in order counts with zero splits; NM-PDPATEST1 is `completed` with a mismatched total). ~~Recommendation: delete or exclude from ledger-derived analytics~~ **RESOLVED 2026-12-05: both rows deleted by the load-test purge.** |
| **F-5** | **Flat-fee visibility gap (fixed here)** | Fixed | Seller-facing copy printed only the percent, hiding a configured fixed fee/minimum — the likely reason the operator's RM1 config "didn't show". All surfaces now compose the full fee via `platformFeePhrase()`. |
| **F-6** | **Preview stack was down (502)** | Fixed | The `.next-preview` build had been wiped and the supervisor was dead, so the user-facing preview 502'd. Rebuilt (`bun run build:preview`) and supervisor relaunched; verified serving. |

---

## 7. Residual risks & recommendations

1. **Mock rails are now enabled via a DB row on a production-mode deployment.** This is the documented, audited opt-in for a demo deployment. Before any REAL production launch: flip `psp.mock.enabled` off, register a real PSP adapter, and replace the simulate endpoints with hosted-checkout redirects (master reference §20.1). The fail-closed default remains in place for deployments without the row.
2. **Flat RM1 is per seller order, not per checkout.** If business intent is truly "RM 1 per checkout regardless of seller count", the engine needs a group-level fee change (net-new work; per-seller accounting must be preserved). Documented in §3.3.
3. **The floor+fixed-fee stacking trap** (RM 2 when both are RM 1) has no validation warning in the admin UI. Recommendation: warn in `SettingsDiffDialog` when `fixedFeeMinor > 0 && minCommissionMinor > 0`.
4. **Category/seller overrides silently beat the global config.** The admin Commission page states the resolution order, but a "flat fee platform" operator must now remember that any future category rate or seller override reintroduces percentage commission. Recommendation: consider an explicit "flat-fee mode" flag that ignores percentage sources.
5. **F-1 orphaned liability** (RM 86.40) — ~~book the adjustment after finance sign-off~~ **RESOLVED 2026-12-05 via the load-test purge (account at zero; see `docs/finance/2026-12-04-loadtest-purge.md`).**
6. **F-2/F-3 tooling rot** — the two finance verification suites are currently unusable; restore at least one before the next release gate.
7. Historical orders keep their frozen snapshots (by design — snapshots are never recomputed). Reports comparing "commission %" across time will show the old 8%/9%/6% rates on pre-2026-12-04 orders; that is correct behaviour, not drift.

---

## 8. Change log

**Code (committed working tree):**

| File | Change |
|---|---|
| `src/app/api/webhooks/payments/process.ts` | Provider-sandbox gate honours `mockPspAllowed()` (operator opt-in), matching the refund-reconcile pattern; audit comment |
| `src/lib/psp.ts` | Corrected stale pre-F-13 doc block on the mock-enabled setting |
| `src/components/seller/ui-bits.tsx` | New `platformFeePhrase()` — full effective-fee composition |
| `src/components/seller/seller-shell.tsx` | Pre-auth landing + terms alert use the full fee phrase |
| `src/components/seller/dashboard.tsx` | Commission stat card shows the full fee phrase |
| `src/components/seller/wallet.tsx` | "Commission paid" sub + order-credit explainer use the full fee phrase |
| `src/components/seller/settings.tsx` | Marketplace opt-in copy uses the full fee phrase |
| `scripts/remediate-2026-12-04-finance.ts` | New — idempotent, audit-logged data remediation (dry-run supported) |
| `docs/finance/finance-master-reference.md` | Live-config rows updated (§3.1, §5.2, §17, §21) + pointer to this report |
| `docs/finance/2026-12-04-finance-audit.md` | This report |

**Database (all audit-logged, actor `admin@nomofee.io`, note referencing this report):**

| Row | Change |
|---|---|
| `Setting[psp.mock.enabled]` | created = `true` |
| `CommissionSetting[1]` | `defaultPercent 0.5→0`, `fixedFeeMinor 0→100`, `minCommissionMinor 100→0` |
| `Category` ×4 (Electronics, Fashion, Beauty & Personal Care, Food & Beverage) | `commissionPercent → null` |
| `CommissionOverride` (seller-scope, 10%) | deleted |

**Infrastructure:** production preview rebuilt (`.next-preview`) and supervisor running; expiry-scheduler (:3005) and chat hub (:3003) mini-services restarted (chat deps reinstalled).

**Verification evidence:** simulate succeed/decline on `:3000` (production mode) both HTTP 200; full browser E2E through `:81` → "Payment confirmed"; flat RM 1.00 commission on 6 verification orders across both stores; 493/493 ledger transactions balanced; 0 wallet drift; lint 0 errors; main-project typecheck clean.

---

*Prepared 2026-12-04. Companion to `docs/finance/finance-master-reference.md` — the master reference remains the canonical money map; this report records the incident investigation, the remediation, and the audit snapshot as of this date.*
