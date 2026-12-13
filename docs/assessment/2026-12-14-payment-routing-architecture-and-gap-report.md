# NOMOFEE Payment Routing — Architecture Inspection & Settlement/Accounting Design (Phases 1–2)

**Date:** 2026-12-14
**Spec:** `upload/NOMOFEE - Payment Routing (Curlec, EasyParcel,Fulfilment, Settlement, Integrity n Hardening).txt`
**Scope:** End-to-end payment routing, Curlec Route, Master EasyParcel fulfilment, seller settlement, financial integrity hardening.
**Method:** exhaustive route/lib/schema inspection (4 parallel audits), zero code changes during inspection.

---

## 1. Phase 1 — Route-to-destination map (as-found)

| Surface | Actual destination | Status |
|---|---|---|
| Checkout + authoritative pricing | `POST /api/checkout/create` (1 PaymentGroup + N Orders, server pricing, stock CAS, Idempotency-Key required, single Serializable tx) | EXISTING, hardened |
| Curlec payment webhook | `POST /api/webhooks/payments/[provider]` → `process.ts` (platform HMAC `X-SM-Signature`, ±10 min replay window, log-first, claim-first Serializable tx, T1 posting) | EXISTING, mock-scheme only — **no Curlec-native signature** |
| Seller fulfilment | `POST /api/store/orders/[id]/fulfill` (CAS paid→processing) | EXISTING |
| AWB / courier booking | `POST /api/store/orders/[id]/ship` — **mock courier only** (`providerId !== "mock"` → 400), no EasyParcel | GAP |
| Shipping tracking webhook | `POST /api/shipping/webhook/[provider]` (platform HMAC `x-shipping-signature`) | EXISTING — designated EasyParcel surface; **no EasyParcel-native auth** |
| Seller settlement worker | Hold-release rails: `collection-release.ts` (collected/delivered anchors), `/api/cron/order-maintenance` (auto-receipt 14 d backstop) | EXISTING but **event-driven only — no explicit maturity sweep, no settlement-mode policy** |
| Seller withdrawal | `POST /api/store/payouts` (ledger-truth authorization, refund reserve L-01, one-open-request Serializable tx) → admin approve (Wallet FOR UPDATE + T3) → mark-paid (T4) | EXISTING, hardened |
| PSP split settlement (MODE A) | T2 `postGatewaySettlement` (dormant, `psp.split.auto_settle` false), `PSP_SPLIT_CANDIDATES` scaffold | GAP — no provider transfer evidence, no T7 per-seller external settlement |
| Financial Integrity Watchdog | `src/lib/finint/*` (12 verify + 5 reconcile checks, containment gates wired on 4 money paths, event hooks on 7 routes, `/api/cron/finint-watch`, admin Finint Center UI, `finance.integrity` cap) | EXISTING (committed `8e5db4d`, `df442b7`, `6b2f286`) |
| Double-entry ledger | `LedgerTransaction`/`LedgerLine` + DB triggers (immutability, balanced-commit) + dedupKey unique + recipes T1–T8 | EXISTING, hard trigger constraints live |

**Provider integrations (Curlec / EasyParcel): NONE.** Only the mock PSP (`mock`) and mock courier exist. Curlec appears solely as: checkout method `fpx_curlec`→PSP id `curlec`, `PSP_SPLIT_CANDIDATES` entry (`awaitingAdapter: true`), credential-field schema + AES-GCM vault staging (merchant_id / api_key / api_secret / webhook_secret), and commented env placeholders (`CURLEC_KEY_ID`, `CURLEC_KEY_SECRET`, `CURLEC_WEBHOOK_SECRET` — read by no code). EasyParcel appears solely as a comment in the shipping webhook route declaring the platform shared-secret scheme as its future inbound surface.

### 1.1 Gap list (Phase 1 verdict)

1. **No `PspProvider` adapter for Curlec** — no order creation at provider, no native webhook signature verification, no server-to-server payment fetch, no provider refund execution, no Curlec Route transfer tracking.
2. **No shipping-provider abstraction at all** — `src/lib/shipping.ts` is a hardcoded 3-courier mock; `ship` route rejects every other provider id.
3. **No provider-order-id mapping** on `PaymentGroup` (Curlec order id vs internal `ref`), so provider-native webhooks cannot resolve the group today.
4. **No two-phase shipment booking state machine** — `bookShipment` goes straight to `BOOKED`; schema's `PENDING_BOOKING` status is unused; no booking operation id; no timeout recovery; no duplicate-AWB unique constraint (`providerRef`/`awbNumber` unindexed-uniques absent).
5. **No shipping-cost accounting** — courier is free in the mock; no shipping reserve consumption, no actual-cost reconciliation, no courier expense/clearing accounts.
6. **No explicit settlement policy modes** — MODE A/B/C exist only as scattered settings (`psp.split.auto_settle`, `holdReleaseRule`, payout pipeline) with no single policy surface, no per-seller provider-settlement records, and **no guard against paying a provider-settled entitlement again internally**.
7. **No maturity sweep worker** (spec Route D2) — hold release is event-driven + 14 d backstop only.
8. **No smoke/exploit suites** at `tests/smoke-payment-flow.test.ts` / `tests/exploit-payment-routing.test.ts` (equivalents exist as `scripts/fin-*.ts` and `scripts/readiness/*` — they will be reused as regression baselines).
9. Finint coverage gaps: affiliate payout route lacks `assertPayoutsAllowed`/event hook; C3/C4b cancel-refund chain lacks event hook; event-hook scope is `full` (comment says targeted).
10. Wallet `reservedMinor` vestigial column (real reserve = `openRefundReserveMinor`) — documented, not blocking.

---

## 2. Phase 2 — Settlement & accounting design

### 2.1 Policy modes (explicit, configurable — spec §1.1)

| Mode | Rails (existing/new) | Default |
|---|---|---|
| **A — Standard PSP split settlement** | Curlec Route transfers at capture (transfer evidence → T7 per-seller external settlement posting); PSP balance sweep T2 on settlement confirmation; after-sales controls stay independent | **Intended production default** (subject to Curlec Route merchant agreement — see §6 open decisions) |
| **B — Delivery-gated seller transfer** | Existing hold machinery: T1 credit `availableAt` = sentinel; `holdReleaseRule` = `days_after_delivered` / `courier_collection`; release via collection-release anchors + **new** `/api/cron/settlement-maturity` backstop sweep | Sandbox/selected arrangements only |
| **C — Platform-managed seller payout** | T1 → wallet maturity → `/api/store/payouts` request → admin approve (T3) → mark-paid (T4) — the current sandbox model | Current sandbox default |

**Anti-double-pay invariant (non-negotiable):** a seller entitlement settled externally (T7 debits `SELLER:{w}:PAYABLE`) is removed from the internal withdrawable balance automatically by double-entry — `walletTruth()` re-derives from ledger lines, so T3 payout authorization can never re-pay a provider-released amount. Modes never mix per-order: the policy snapshot is stamped per order at capture-time.

### 2.2 Chart of accounts — additions (existing preserved, no duplicates)

| Code | Type | Purpose |
|---|---|---|
| `PLATFORM:SHIPPING_CLEARING` (NEW) | liability | EasyParcel courier liability — order-specific shipping funds awaiting courier settlement |
| `GATEWAY:CURLEC` (pattern `GATEWAY:{provider}`) | asset | Curlec clearing/receivable position |
| Existing: `PLATFORM:BANK_MAIN`, `PLATFORM:PAYOUT_CLEARING`, `PLATFORM:REVENUE_COMMISSION`, `PLATFORM:REVENUE_ADJUST`, `PLATFORM:AFFILIATE_LIABILITY`, `PLATFORM:PSP_PASS_THROUGH`, `GATEWAY:{p}`, `SELLER:{walletId}:PAYABLE` | — | unchanged |

### 2.3 New postings (recipes; all with unique dedupKeys, all balanced)

- **T7 `postProviderSellerSettlement`** — DR `SELLER:{w}:PAYABLE` | CR `GATEWAY:{p}` — records Curlec Route transfer to seller's linked account (MODE A); removes the same amount from internally withdrawable entitlement (the double-payment guard).
- **T-EP1 `postShippingCharge`** — DR `SELLER:{w}:PAYABLE` | CR `PLATFORM:SHIPPING_CLEARING` — consumes the locked shipping reserve (buyer-paid shipping passed to seller) when the master EasyParcel account is charged for the order's shipment.
- **T-EP2 `postShippingDiffReturn`** — DR `PLATFORM:SHIPPING_CLEARING` | CR `SELLER:{w}:PAYABLE` — returns unused shipping (actual < quoted) to the seller per `shipping.unused_policy` (default `seller_credit`; **never** default platform revenue).
- **T-EP3 `postShippingShortfall` — DR `SELLER:{w}:PAYABLE` | CR `PLATFORM:SHIPPING_CLEARING`** — courier overcharge borne by the seller per `shipping.shortfall_bearer` policy (`seller`|`platform`); seller-borne shortfall is a legitimate receivable deduction, blocked from withdrawal by ledger truth, **never** a fabricated wallet top-up.
- **T-EP4 `postShippingSettlement`** — DR `PLATFORM:SHIPPING_CLEARING` | CR `GATEWAY:shippay`/`BANK_MAIN` — EasyParcel settlement/top-up confirmation.

### 2.4 RM108.00 baseline reconciliation fixture (spec §4.5)

```
item_subtotal_sen = 10000   quoted_shipping_sen = 800
platform_fee_sen  = 300     gateway_fee_sen     = 0
seller_net_sen     = 9700    total_payable_sen   = 10800
```
T1 (capture, hold rule sentinel): DR `GATEWAY:{p}` 10800 | CR `SELLER:{w}:PAYABLE` 9700 (availableAt=hold) | CR `REVENUE_COMMISSION` 300 → debits = credits = 10800. Shipping RM8.00 rides inside the seller credit (buyer-paid shipping pass-through); on master-account EasyParcel booking, T-EP1 splits it out: DR `SELLER:{w}:PAYABLE` 800 | CR `SHIPPING_CLEARING` 800. If actual = RM7.50, T-EP2 returns 50 sen to the seller. If actual = RM9.50 and seller-borne, T-EP3 collects the RM1.50 shortfall. No unexplained residual at any stage. `hardDrift` stays 0 (ledger invariant scan).

Gateway fee ≠ 0 case: PSP fee is **expense/pass-through, never hidden**: seller-borne share posts CR `PLATFORM:PSP_PASS_THROUGH` inside T1 (existing, L-03 remediation preserved); platform-absorbed share posts DR `PLATFORM:PSP_EXPENSE` (new expense account when first needed — documented, zero balance until a platform-fee-bearer policy exists).

### 2.5 Route ownership map (spec §11) — new operations

| Operation | Actor | Auth | Provider verification | Idempotency | Watchdog rule |
|---|---|---|---|---|---|
| Curlec order creation | system (checkout) | internal | — | `checkout:{groupRef}` + providerOrderRef unique | C.1b |
| Curlec payment webhook | provider | native HMAC (Stage A) + payment fetch (Stage B) | payment captured/amount/currency/order match | claim-first + dedupKeys + webhook log | C.1/C.1b/C.2 |
| EasyParcel booking | seller | session + ownership | provider booking+payment confirm | bookingOpId unique + `(providerId,awbNumber)` unique | C.5 cost reconciliation |
| Delivery webhook | courier | HMAC (+ provider tracking fetch when configured) | tracking authority | terminal-status guard | B checks |
| Settlement maturity sweep | cron | `assertCronAuth` | provider transfer status before release | CAS on settlement row | B/A pillar |
| Seller withdrawal | seller | session + ledger truth | — | one-open-request + T3 dedup | B.3 reserve funding |

---

## 3. Provider capability verification status (spec §12 — honest classes)

- **Curlec REST surface** (Basic-auth `CURLEC_KEY_ID`/`CURLEC_KEY_SECRET`, orders/payments/refunds/transfers, webhook header `x-razorpay-signature` = HMAC-SHA256 hex over **raw body** with `CURLEC_WEBHOOK_SECRET`): implemented per the Razorpay-compatible Curlec API family. Endpoint bases are env-configurable (`CURLEC_API_BASE`) so ops can pin exact merchant-approved URLs without code change. **Status: SIMULATED PSP VERIFIED in sandbox (test-mode simulator), NOT_CONFIGURED for real traffic until merchant credentials are staged.**
- **Curlec Route transfers** (linked seller accounts, on-hold/release semantics): capability **NOT confirmed** against the merchant agreement → fail-closed: no transfer posting (T7) executes without positive provider evidence; the code path exists and is exercised only through the test simulator.
- **EasyParcel API** (bulk rate check / order submit / pay / track, API-key auth, master account): endpoint bases env-configurable (`EASYPARCEL_API_BASE`); **status: SIMULATED in sandbox (deterministic test adapter), NOT_CONFIGURED for real traffic.** Actual-cost fields consumed from provider response per documented shape, cross-checked in reconciliation.
- **EasyParcel webhook auth**: the provider's exact callback authentication is not confirmable offline → the **platform-side shared-secret HMAC scheme** (already declared in `shipping/webhook/[provider]/route.ts` as the intended EasyParcel surface) is the authenticated inbound rail, plus an optional provider token check when `EASYPARCEL_WEBHOOK_TOKEN` is configured. Limitation documented in the final report.

## 4. What this session implements (Phase mapping)

- Phase 3 → Curlec adapter + native webhook two-stage verification + provider-order mapping + checkout session path.
- Phase 4 → shipping-provider abstraction, EasyParcel adapter + test simulator, two-phase booking with timeout recovery, cost reconciliation postings, unique-AWB constraint, native-token webhook auth option.
- Phase 5 → `settlement-policy.ts` (modes A/B/C + snapshots), T7, `/api/cron/settlement-maturity` + scheduler rail.
- Phase 6 → withdrawal double-payment guard validation (T7 interplay with wallet truth).
- Phase 7 → finint reconcile extensions (EasyParcel cost reconciliation, Curlec evidence, settlement-mode coherence) + coverage gaps (affiliate payout gates, cancel-chain event hooks).
- Phases 8–9 → `tests/smoke-payment-flow.test.ts`, `tests/exploit-payment-routing.test.ts`.
- Phase 10–11 → fixes + final audit report.

## 5. Do-not-do (observed from Phase 1 inspection — preserved as-is)

No second ledger, no second wallet table, no float money, no replacement of `process.ts`/`bookShipment` semantics for the mock rails, no DB pool growth, no destructive migration, no locks held across provider network calls (booking/transfer/payment fetches all run outside tx, exactly like the existing refund-reconcile pattern).

## 6. Open business decisions (documented, not silently assumed)

1. **Curlec Route merchant approval + linked seller onboarding** — required before MODE A becomes production default (T7 fires only on positive provider evidence; until then MODE C remains the operating model).
2. **Dispute-window / hold policy values** — existing Commission settings remain authoritative; the new policy layer only *reads* them into an explicit snapshot.
3. **`shipping.shortfall_bearer` and `shipping.unused_policy`** — default `seller`-borne / `seller_credit`; platform-bearer variants implemented but off by default.
