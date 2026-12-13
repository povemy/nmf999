# NOMOFEE Payment Routing — Final Audit Report (Phases 1–11)

**Date:** 2026-12-13/14
**Spec:** `upload/NOMOFEE - Payment Routing (Curlec, EasyParcel,Fulfilment, Settlement, Integrity n Hardening).txt`
**Baseline:** `docs/assessment/2026-12-14-payment-routing-architecture-and-gap-report.md` (Phases 1–2)
**Suites:** `tests/smoke-payment-flow.test.ts` (**71/71 PASS**), `tests/exploit-payment-routing.test.ts` (**27/27 probes rejected, 0 findings**)
**Verification targets:** live dev server (`:3002`, current code) + production preview build (`:3000` — rebuilt from this codebase; verified via browser).

---

## 1. Final architecture

The complete financial journey is now implemented end-to-end and verified:

```
BUYER CHECKOUT (fpx_curlec)
→ AUTHORITATIVE ORDER SNAPSHOT (server pricing, stock CAS, Idempotency-Key)
→ CURLEC ORDER CREATION (adapter, providerOrderRef mapping)
→ NATIVE x-razorpay-signature WEBHOOK (Stage A) + PAYMENT/ORDER FETCH (Stage B)
→ VERIFIED CAPTURE → T1 allocation (DR GATEWAY:CURLEC | CR SELLER:PAYABLE + REVENUE_COMMISSION)
→ [settlement mode snapshot stamped per order at capture]
→ SELLER FULFILMENT (CAS paid→processing)
→ EASYPARCEL MASTER-ACCOUNT QUOTE (server-side rate card/API)
→ TWO-PHASE BOOKING (TX1 claim → provider submit+pay → TX2 finalize + AWB)
→ ACTUAL-COST RECONCILIATION (T-EP1..4; clearing nets ZERO per shipment)
→ DELIVERY WEBHOOK (Stage B tracking verification, write-once deliveredAt)
→ SETTLEMENT MATURITY (mode-aware worker: delivery-gated backstop / psp_split T7)
→ SELLER WITHDRAWAL (ledger-truth authorization; T7 excludes provider-settled funds)
→ EXTERNAL FINANCIAL RECONCILIATION (finint Pillar C incl. shipping + settlement checks)
```

## 2. Route-to-destination map (final)

| Surface | Destination | Notes |
|---|---|---|
| Checkout + Curlec order creation | `POST /api/checkout/create` | Adapter session path when configured; mock-rails fallback otherwise (fail-closed for real PSP on session failure) |
| Payment webhook (native) | `POST /api/webhooks/payments/[provider]` → `process.ts` | Stage A (x-razorpay-signature HMAC-SHA256 over raw body, constant-time) + Stage B (payment + order fetch); amount/currency/status/order-binding all verified; fail-closed 409/502 |
| Sandbox payment driver | `POST /api/checkout/payments/[ref]/simulate` | Curlec test-world branch (native rails); production 404 unless `psp.mock.enabled` |
| Provider test-world driver | `POST /api/dev/provider-simulator` | Curlec transfers/release/capture + EasyParcel tracking advance; same production gate + 20/min rate limit |
| Seller fulfilment | `POST /api/store/orders/[id]/fulfill` | Unchanged (CAS) |
| Shipping quotes | `POST /api/store/orders/[id]/shipping/quote` | Mock + EasyParcel rates (server-side; provider-scoped rate ids) |
| Two-phase booking | `POST /api/store/orders/[id]/ship` | TX1 claim (`bookingOpId` unique, PENDING_BOOKING) → provider call outside tx → TX2 (AWB + T-EP + CAS ship); timeout recovery queries `recoverBooking` BEFORE retry; unique `(providerId, awbNumber)` backstop |
| Delivery webhook | `POST /api/shipping/webhook/[provider]` | Platform HMAC + optional `EASYPARCEL_WEBHOOK_TOKEN`; Stage B delivery verification (`TRACKING_NOT_CONFIRMED`/`TRACKING_UNAVAILABLE` fail closed) |
| Settlement maturity | `POST /api/cron/settlement-maturity` (Route D2) | Mode-aware, cron-auth + 60 s throttle, CAS/dedup idempotent; scheduler rail registered (Kind `settlement`) |
| Seller withdrawal | `POST /api/store/payouts` | Ledger-truth + L-01 refund reserve + one-open-request (Serializable) + containment gate |
| Refund execution | Curlec `RefundAdapter` via `resolveRefundAdapterAsync` | Registered only when credentials resolve; unconfigured → mock rails (unchanged sandbox behaviour) |

## 3. Settlement policy (explicit, snapshot-frozen)

`src/lib/settlement-policy.ts` + `Order.settlementMode` (stamped at capture inside the payment tx — write-once):

- **MODE A `psp_split`** — Curlec Route transfer evidence → **T7 `postProviderSellerSettlement`** (DR SELLER:PAYABLE | CR GATEWAY). **Anti-double-payment by double-entry:** T7's debit removes the amount from `walletTruth().availableMinor` — validated in smoke PHASE 6 (`Δ === t7Amount`, overdraw withdrawal → `INSUFFICIENT_BALANCE`).
- **MODE B `delivery_gated`** — sentinel holds + collection/delivery anchors + the maturity worker backstop (full dispute window enforced; validated: 1-day window ⇒ T1 credit still future-dated).
- **MODE C `platform_managed`** (default) — wallet maturity → payout pipeline (unchanged rails).

Modes never mix per order. Default sandbox operating mode: `platform_managed`; toggles are `Setting` rows (`settlement.policy.mode`, `settlement.dispute_window_days`).

## 4. Accounting design (final)

New accounts: `PLATFORM:SHIPPING_CLEARING` (liability), `PLATFORM:EP_PREPAID` (asset) — plus existing accounts unchanged. New recipes (all balanced, dedupKey-unique, immutable):
- **T7** provider seller settlement · **T-EP1** shipping charge · **T-EP2** unused return · **T-EP3** shortfall (seller/platform-bearer policy; contra-revenue when platform) · **T-EP4** courier settlement.
- Per-shipment invariant: T-EP1 + T-EP3 − T-EP2 − T-EP4 ⇒ `SHIPPING_CLEARING` nets **ZERO** (asserted for all three cost cases in the suite; watchdog check C.5 enforces it continuously).

## 5. Database migrations

Additive only (`prisma db push` — non-destructive, all columns nullable/defaulted): `PaymentGroup.providerOrderRef`, `Order.settlementMode/providerSettledAt/providerSettledMinor`, `Shipment.bookingOpId(@unique)/courierCode/serviceLevel/quoteRef/weightGrams/quotedShippingMinor/actualShippingMinor/costBearer/reconciledAt + @@unique([providerId, awbNumber])`, `Store.pickupPostcode`. DB CHECK/trigger constraints unchanged.

## 6. Curlec integration status

**SIMULATED PSP VERIFIED** (sandbox) / **NOT CONFIGURED** for real traffic. Real REST adapter implemented (orders/payments/refunds/transfers, Basic auth, `x-razorpay-signature` scheme, idempotency keys, env + staged-vault credentials, endpoint bases env-configurable). Webhook pipeline runs the REAL two-stage verification against the deterministic test world; the signature/verification code paths are production-shaped. **Provider capability caveats** (documented, fail-closed): Curlec Route transfer semantics (on-hold/release) implemented against the Razorpay-compatible surface — exact merchant-approved endpoints/behaviour must be confirmed before production activation; no transfer is ever mirrored (T7) without positive provider evidence.

## 7. EasyParcel integration status

**SIMULATED** (sandbox) / **NOT CONFIGURED** for real traffic. `ShippingProvider` interface + real REST client (rate quotation, two-phase submit+pay, tracking, timeout recovery) + deterministic test world (including under/over actual-cost fixtures). Master-account credentials from `EASYPARCEL_API_KEY`; webhook inbound rail is the platform shared-secret scheme (documented intent in the route header) + optional `EASYPARCEL_WEBHOOK_TOKEN` provider layer. Actual courier cost always consumed from the authoritative provider response (never the quote, never client input).

## 8. Financial Integrity Watchdog integration

- New Pillar C checks: **C.5** shipping cost reconciliation (`EASYPARCEL_COST_UNRECONCILED`, `SHIPMENT_CLEARING_RESIDUAL` high) + **C.6** settlement-mode coherence (`PROVIDER_SETTLEMENT_LEDGER_MISSING`, `PROVIDER_SETTLED_AMOUNT_MISMATCH` high).
- Coverage gaps closed: affiliate payout route now gated (`assertPayoutsAllowed` at approve) + tripwired; C3/C4b cancel chains fire `finintPostCommitHook`; new event kinds `shipment_booked` / `settlement_matured`.
- Fix delivered during verification: `releasePayoutHold` now refreshes the wallet cache **in the same transaction** as the sanctioned line mutation (the drift check had a projection-staleness window — exposed by the smoke suite, root-caused, fixed, containment remediated with audit notes).

## 9. Files changed

New: `psp-adapters/curlec.ts`, `psp-adapters/curlec-test.ts`, `psp-registry.ts` (server-only lazy registry — client-graph safety), `shipping-providers/{types,easyparcel,easyparcel-test}.ts`, `shipping-cost.ts`, `settlement-policy.ts`, `api/cron/settlement-maturity/`, `api/dev/provider-simulator/`, `tests/smoke-payment-flow.test.ts`, `tests/exploit-payment-routing.test.ts`, `docs/assessment/2026-12-14-payment-routing-architecture-and-gap-report.md`.
Modified: `psp.ts`, `psp-refund.ts`, `ledger.ts` (T7 + T-EP recipes/accounts), `checkout/create`, `simulate`, `webhooks/payments/[provider]+process`, `shipping/webhook/[provider]`, `ship`, `shipping/quote`, `refund-reconcile`, `affiliate payouts process`, `cancel-refund-chain.ts`, `collection-release.ts`, `finint/{reconcile,verify,watchdog}.ts`, `prisma/schema.prisma`, `mini-services/expiry-scheduler/index.ts` (settlement rail).

## 10. Smoke-test results — 71/71 PASS

Phases 1–7 of spec §13 all green, including: snapshot identities (RM8 shipping fixture, idempotent replay, one PaymentGroup per idem key); native two-stage capture with T1 balancing to the sen (D=C=3700); the full invalid matrix (BAD_SIGNATURE / PSP_EVIDENCE_UNAVAILABLE / STALE_EVENT / AMOUNT_MISMATCH / payment.failed); two-phase booking + AWB + cost cases A/B with clearing net-zero; concurrent duplicate booking (exactly one shipment/AWB, loser 409); delivery Stage B + duplicate/forged/stale/ghost-webhook rejection; delivery-gated maturity + concurrent worker safety + dispute-window holding; withdrawal guards (zero/negative/fractional/unauthenticated/overdraw/concurrent-one-wins) + T7 anti-double-pay. Ledger invariants: `ok`, `hardDrift=0`, unbalanced=0.

## 11. Exploit-prober results — 27/27 rejected, 0 findings

Auth/ownership (unauthenticated money surfaces, cron without/with wrong secret, cross-seller fulfilment/ship/quote, wallet leak probe), payment manipulation (client 1-sen pricing ignored, forged HMAC, underpaid confirmation, wrong currency), replay idempotency (capture ×3 → zero new journals), concurrency (fulfilment/booking), shipping exploits (unpaid fulfill/ship, price tampering in ship body ignored, ghost-AWB delivery). One robustness defect found and fixed during probing (concurrent-booking loser surfaced 500 → now 409 `ALREADY_BOOKED`).

## 12. Before/after vulnerability comparison (§15 regression status)

- finint regression suite: **A1–A10 + B1–B3 all PASS** (ledger CHECKs, immutability triggers, unbalanced-commit trigger, containment gates incl. global pause — the L-13/X-item protections remain fixed).
- 2 probes (C1/C2 — watchdog scan/health smoke) fail **only on `EMAXCONNSESSION`** (Supabase session-mode pool 15 saturated by preview+dev+scheduler+chat+script under concurrent load) — an environment constraint, not a code defect: the watchdog engine itself completed event-hook scans during the suites (FinScan rows recorded; the finint rails keep ticking).
- Pre-existing data findings surfaced honestly (not regressions): two legacy zero-amount commission-reversal lines (LEDGER_LINE_INVALID, from 2026-12-13 02:1x, before this work), three pre-existing stuck `processing` payouts (PAYOUT_STUCK_PROCESSING), plus the pre-existing order/seller containments from the RRC audit — all already in the open-finding queue with the watchdog watching.

## 13. Remaining unresolved findings / decisions needed

1. **Curlec merchant agreement + Route capability confirmation** before MODE A becomes production default (T7 fires only on positive provider evidence until then).
2. **EasyParcel merchant credentials + exact webhook authentication shape** (the optional token layer is configured by ops at integration time).
3. **Checkout-time EasyParcel live quotation** — deliberately deferred: buyer shipping pricing stays on the platform model (a pricing-engine + fee-bearer business decision); ship-time master-account quotation + reconciliation is implemented end-to-end.
4. Checkout-level `settlementMode` stamps default to the operating mode at capture — orders created under one mode keep it forever (by design; no mode mixing).
5. Pre-existing data findings (zero-amount lines, stuck payouts) — ops queue, tracked by the watchdog.

## 14. Production readiness assessment

- **Sandbox verified end-to-end.** Ledger balanced to the sen at every stage; every money path idempotent; every webhook authenticated + replay-protected; every provider claim verified server-side; provider calls never inside DB transactions.
- **Real-PSP activation checklist:** stage Curlec credentials (vault or env) → confirm Route transfer semantics against the merchant agreement → set `payments.providers.availability` → flip `settlement.policy.mode` to `psp_split` when seller onboarding exists → point the Curlec webhook at `/api/webhooks/payments/curlec` with `CURLEC_WEBHOOK_SECRET` set. EasyParcel: `EASYPARCEL_API_KEY` (+ optional webhook token) → `shipping.charge_provider=easyparcel`.
- **Honest classes per spec §16:** Curlec + EasyParcel = SIMULATED PSP VERIFIED in this sandbox; bank settlement NEVER claimed; delivery only recorded on independently verified status; the mock rails remain clearly labelled sandbox-only with production fail-closed gates.
