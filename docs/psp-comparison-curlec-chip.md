# PSP Comparison — Curlec vs CHIP for NOMOFEE

> Research date: 2026-11-16 · Method: 4 parallel doc-crawling agents (Curlec docs / CHIP Collect / CHIP Send / both pricing pages) + v2 direct verification against primary sources (CHIP Collect OpenAPI spec re-fetched, Curlec refund-idempotency docs).
> Context: NOMOFEE has NO PSP configured yet (sandbox runs a mock provider behind the swappable `src/lib/psp.ts` abstraction). This analysis selects the first real PSP.
> Verdict in one line: **CHIP is the more suitable primary PSP — one vendor covers BOTH rails (Collect 收款 + Send 付款) with fully public pricing and a real, documented payout product; Curlec is the better raw API-contract fit (HMAC webhooks + native refund idempotency) but its Malaysia payout leg is undocumented/sales-gated. Keep the psp.ts adapter so Curlec stays a drop-in backup.**

---

## 1. Curlec (Razorpay Curlec Malaysia) — buyer checkout 8/10

**Payments** — base `https://api.razor.com/v1` (Basic auth `key_id:key_secret`, minor units, `notes` metadata):
- Methods (MY): FPX B2C/B2B (maker-checker), cards 3DS2, wallets (`wallet`: TnG, GrabPay, Boost, MCash, Alipay+ → GCash/DANA/TrueMoney), DuitNow QR (approval-gated), DuitNow Pay (early access), Apple Pay, PayLater/instalments (Atome).
- Modes: Standard Checkout (hosted, web/Android/iOS/RN), Custom SDK, S2S JSON, Payment Links/Pages/Invoices; `callback_url` for WebView redirect.
- Lifecycle: `POST /orders` → checkout with `order_id` → payment `created/authorized/captured/failed`; **1 order = 1 payment attempt (retry = new order)**; server must verify `razorpay_payment_id/order_id/signature` before fulfilment.
- Refunds: `POST /v1/payments/:id/refund` (full = omit amount, partial = pass amount, min RM1); **native idempotency via `X-Refund-Idempotency` header** (≥10 chars, documented for Normal + Instant; same payload required on retry); `speed: normal | optimum (instant — flagged in API docs but MY refund-types page lists only Normal + Batch; confirm with sales)`; only on captured payments; >6-month-old payments can't normal-refund; **post-settlement refunds work — funded from merchant Current Balance (Dashboard top-up if insufficient)**; RM0.50/refund fee and original MDR is NOT reversed.
- Settlement: **MYR only, T+2 working days**; partial settlements, break-up reports.
- Webhooks: **HMAC-SHA256 raw-body** → `X-Razorpay-Signature` (per-endpoint secret) — matches NOMOFEE's existing HMAC receiver pattern 1:1; `x-razorpay-event-id` dedup; 2XX within 5s; exponential-backoff retries 24h then **auto-disable** (polling fallback mandatory — already designed); ordering NOT guaranteed; 30 URLs max.
- Marketplace: **Razorpay Route available in MY** — Linked Accounts (sub-accounts), split/deferred transfers, LA-level refunds + Route webhooks (PSP-native seller splits possible later).
- Errors: structured `{code, description, field, source, step, reason, metadata}`; 429 documented; numeric rate limits not published.
- Sandbox: immediate at sign-up, separate test keys, same base URL, test cards, unlimited duration.

**Fees (Basic / Premium)**: setup RM0 / RM999 one-time; FPX 1.50% min RM1 / 1.00% min RM1; local cards 2.40% / 2.00%; foreign 3.30% / 3.10%; DuitNow Pay 1.20% min RM0.30 / 1.00%; e-wallets 1.50% / 1.30%; Alipay+ 2.70% / 2.50%; BNPL 6% / 5%. Page carries an "18% GST" line (India template residue — MY SST is 8%; confirm with sales). Payouts tab pricing is JS-only → **not published**.

**Gaps**: DuitNow enablement timing; guest-checkout-with-OTP undocumented; India residue (UPI/INR) in docs; Route split economics unpublished; webhook auto-disable after 24h failure.

## 2. CHIP Collect — buyer checkout 8/10

**Payments** — base `https://gate.chip-in.asia/api/v1/` (Bearer secret + brand_id; OpenAPI spec published; official Node/PHP/Java/C# libs):
- Methods (MY): FPX B2C + B2B1 (full per-bank code lists), cards (visa/mastercard/maestro local+foreign), DuitNow QR (`dnqr`), e-wallets (GrabPay, TnG, ShopeePay, Maybank QR), Atome BNPL, Apple/Google Pay (`mpgs_*`), crypto; currency = ISO 4217 field (examples all MYR; list not enumerated). **v2 caveat: Boost is ABSENT from the `payment_method_whitelist` enum (verified in the 187KB OpenAPI spec) despite CHIP marketing claiming it — needs sales confirmation; SPayLater also absent.**
- Flow: `POST /purchases/` (client, products in minor units, `payment_method_whitelist`, `success/failure/cancel_redirect`, `skip_capture`, `metadata`, `due_strict`) → hosted `checkout_url` (doubles as payment link) → `GET /purchases/{id}/` polling; **21 statuses** (created→paid→cleared→settled, plus hold/preauthorized/refunded/chargeback…).
- UX options: `?preferred=<method>` skips the payment page (direct FPX bank select, card direct-post form, wallet via `razer_bank_code`); `?active=` pre-selects.
- Pre-auth: `skip_capture:true` → hold → `capture/` (partial, remainder auto-released) / `release/`. Recurring: `charge/` with `recurring_token`.
- Refunds: `POST /purchases/{id}/refund/` (optional amount ≤ `refundable_amount`), async `pending_refund → refunded` + `payment.refunded` webhook.
- Reconciliation: `GET /account/json/balance/` (gross/net/available/reserved), `GET /account/json/turnover/`, scheduled company statements (csv/xlsx) with `download_url`.
- Webhooks: **RSA PKCS#1 v1.5 over SHA-256(raw body)** → `X-Signature` (public key via `GET /public_key/`; NOT HMAC — receiver must add RSA verify); ~26 events incl. `purchase.paid/settled`, `payment.refunded/charged_back`; ACK 2xx; **8 retries up to ~36h**; at-least-once (dedupe purchase id + event_type); strict per-object ordering; **callback URLs reject explicit ports**.
- Idempotency: **NONE native in Collect** (v2 verification: zero matches for "idempotency" in the full OpenAPI spec — the earlier draft's `Idempotency-Key` claim was wrong). Dedupe on purchase id + event_type is mandatory on our side; use `reference` as the duplicate-prevention key on create. Structured error table; 429 with `Retry-After`.
- Sandbox: separate test/live keys, simulated hosted page, test cards `4444 3333 2222 1111` / `5555 5555 5555 4444` (CVC 123).
- Marketplace: `clients/` = customer records (NOT sub-merchants); **no split settlement in Collect** — payouts live in CHIP Send.

**Fees**: **RM0 setup/monthly/annual**; FPX B2C **RM1.00 flat**, B2B1 RM2.00; local credit **2.0%** / local debit **1.0%**; foreign 3.0%; DuitNow QR 1.0%; e-wallets 1.4%; Atome 5.3%; all +8% SST; FPX refund re-charges RM1/RM2.

## 3. CHIP Send — seller payouts 8/10

- **MYR-only** payouts to MY bank accounts (36 institutions incl. TNG Digital eWallet); recipient = holder name + account no. (5-17 digits) + BIC; **CHIP verifies with the beneficiary bank** (name-match; RM1 one-time verification fee).
- Auth: Bearer + `epoch` (±30s) + `checksum` = HMAC-SHA512(`epoch+apiKey`) per request.
- Flow: `GET /send/accounts` (balance incl. `convertible_balance_from_statement`) → `POST /send/send_limits` (**budget allocation gated by EMAIL approvals**, 12:00 MYT cut-off) → `POST /send/bank_accounts` (bank verification webhook) → `POST /send/send_instructions` (per-payout; `reference` = duplicate-prevention key; states received→enquiring→executing→accepted→completed|rejected) → `send_instruction_status` webhooks + `receipt_url`; poll by id (**list endpoint cached hourly**).
- No batch endpoint (rate limit 100 creates / 5 min); RM1 per successful transfer; funding = Collect settlement balance → budget allocation (approval-driven, not API transfer).
- Staging sandbox: virtual RM1,000/day balance, checksum test vectors, webhook fixtures. Send account creation is off-docs (via CHIP account manager).
- **Collect↔Send coupling**: settlements from Collect become Send spendable balance via allocation — one vendor covers both rails.

## 4. Cost comparison (RM50 order, ~50 payouts/mo)

| Scenario | Curlec Basic | CHIP | Winner |
|---|---|---|---|
| RM50 FPX | RM1.00 (floor binds) | RM1.00 + 8% SST = RM1.08 | Curlec by RM0.08 |
| RM50 local credit card | RM1.20 | RM1.08 | CHIP |
| RM50 local debit card | RM1.20 | RM0.54 | **CHIP** |
| RM50 e-wallet | RM0.75 | RM0.76 | tied |
| 50 payouts/month | **not published** | RM50 + RM1/verification | CHIP (only published option) |
| Entry cost | RM0 (Premium: RM999) | RM0 | tied |

Watch-outs: Curlec RM999 Premium setup trap + RM1 FPX floor (≈2% effective at RM50, worse at RM10 orders); CHIP 8% SST on every fee + FPX refund re-charge RM1/RM2; page shows "18% GST" template residue on Curlec pricing.

## 5. Fit matrix vs NOMOFEE services

| NOMOFEE need | Curlec | CHIP |
|---|---|---|
| Buyer checkout (FPX/DuitNow/cards/wallets) | ✓ 8/10 (DuitNow approval-gated) | ✓ 8/10 (full set incl. DuitNow QR) |
| Webhook receiver fit | **HMAC-SHA256 = matches existing `X-SM-Signature` pattern** | RSA public-key verify (receiver needs RSA support) |
| Retry/polling fallback | mandatory (webhook auto-disable 24h) | built-in (36h retries + polling guidance) |
| Refunds (incl. late-payment) | ✓ partial + speed control, idempotent receipt | ✓ partial, async, refund_availability check |
| Guest checkout OTP | unclear in docs | unclear in docs (both need sales confirmation) |
| Seller payouts | RazorpayX-style payouts unclear in MY docs | **CHIP Send: native, MYR, RM1/txn, bank-verified** |
| Commission splits | Route Linked Accounts (PSP-native, economics unpublished) | app-side splits then Send payout (fits current design) |
| Reconciliation | settlements break-up + reports | balance/turnover APIs + scheduled statements |
| Sandbox | immediate, test cards | staging + virtual balance + fixtures |
| Docs quality | strong (minor India residue) | strong (OpenAPI + llms.txt, cleanest) |

## 5b. Scored deep-dive (v2, 2026-11-16)

| Dimension | Curlec | CHIP | Edge |
|---|---|---|---|
| Buyer acceptance | 8.5 (FPX/DuitNow/TnG/Boost/GrabPay/cards/Apple Pay/Atome; ShopeePay & SPayLater missing; DuitNow QR + Atome approval-gated) | 9 (FPX/DuitNow QR/cards/Apple/Google Pay/TnG/GrabPay/ShopeePay/Maybank QR/Atome; Boost missing from enum; SPayLater missing) | **CHIP** |
| Refunds incl. overdue | 8 (partial+full, `X-Refund-Idempotency`, balance top-up = post-settlement OK, RM0.50 fee, 6-month hard limit) | 8 (partial+full, `refund_availability: pis_all/pis_partial` **confirmed in spec = post-settlement refunds supported**, no fee except FPX re-charge) | tie |
| Seller payouts | 6.5 (Route Linked Accounts split/hold/reverse — but **created via Support, not self-serve API**; RazorpayX payouts referenced in MY site nav yet **no public API docs** → sales-gated) | 8 (Chip Send: real-time MYR payouts to 37 BICs incl. TNG eWallet + digital banks, bank-verified beneficiaries, receipts, RM1/transfer, approval-gated budget from Collect settlements) | **CHIP** |
| Marketplace / split fit | 6.5 (PSP-native splits via Route, economics unpublished, onboarding gated) | 6 (fully DIY: compute seller nets app-side → one send instruction per seller; no sub-merchant model, no batch endpoint, 100 creates/5 min ≈ 1,200 payouts/hr ceiling) | Curlec (potential), CHIP (certainty) |
| Webhook architecture | 8 (HMAC-SHA256 raw body = **1:1 match with existing `X-SM-Signature` HMAC receiver**; `x-razorpay-event-id` dedupe; 24h exponential retry then **auto-disable**; ordering not guaranteed) | 8.5 (RSA PKCS#1 v1.5: SHA-256 on Collect, SHA-512 on Send — two verification paths + adapter work; per-webhook PEM keys; Collect 8 retries/~36h, Send 25 retries/~21d; offline test fixtures) | Curlec (fit), CHIP (resilience) |
| Integration ergonomics | 9 (mature Razorpay REST v1, 7 server SDKs, drop-in JS checkout + mobile SDKs, native refund idempotency, structured error catalog) | 8 (clean REST + published OpenAPI, hosted redirect + Direct Post, trivial guest checkout (email only), official Node/PHP/Java/C# libs; **no current JS SDK, no Collect idempotency keys**) | Curlec |
| Pricing transparency | 8 (full public MDR table; but RM999 Premium setup, payout/instant-refund fees unpublished, "18% GST" template residue) | 9 (everything public incl. RM1/payout + RM1 verification; RM0 setup/monthly/annual, no contracts) | **CHIP** |
| Docs quality | strong (`.md` suffix works; but `docs.curlec.com` is DEAD — live docs at `curlec.com/docs`; base URL is `api.razorpay.com`) | cleanest (Mintlify + `llms.txt` + published OpenAPI + agent conventions) | **CHIP** |
| Sandbox | immediate test keys, same base URL, test cards, webhook test OTP 754081 | separate test/live keys, simulated hosted page, test cards, **Send staging with virtual balance + checksum vectors + webhook fixtures** | **CHIP** |

**v2 verified corrections:** (1) Curlec refund idempotency is the `X-Refund-Idempotency` header (not the `receipt` field). (2) CHIP Collect has NO native idempotency mechanism — earlier draft was wrong. (3) CHIP Collect enum lacks Boost. (4) CHIP `pis_*` refund_availability values confirm post-settlement refund support. (5) Curlec Route linked accounts are support-gated.

## 6. Recommendation

1. **Primary candidate: CHIP** — one vendor covers buyer checkout AND seller payouts with public pricing at every step; cheapest cards (esp. debit); RM0 fixed fees; published OpenAPI spec; post-settlement refunds confirmed in spec (`pis_*`); Send staging sandbox ships checksum vectors + webhook fixtures. Caveats we absorb in the adapter: RSA (not HMAC) webhook verification, no native Collect idempotency (dedupe on purchase id + event_type), no Boost in enum, no batch payout object (100/5-min cap is ample at current scale).
2. **Strong alternative: Curlec** — webhook contract drops into NOMOFEE's existing HMAC receiver pattern with zero adaptation; native `X-Refund-Idempotency` protects the cron-driven refund reconciler; Razorpay-grade SDKs and drop-in checkout; Route gives PSP-native splits later if wanted. BUT the Malaysia payout leg (RazorpayX) has no public docs/pricing and Route linked accounts require Support — the seller-payout pillar rests on sales promises, not documentation.
3. **Integration prep (either)**: extend `src/lib/psp.ts` adapter with: order/purchase creation → hosted checkout redirect → signed webhook receiver → refund API → status polling fallback. For CHIP add RSA-signature verification + `epoch+checksum` HMAC-SHA512 client for Send; for Curlec reuse the HMAC verifier.
4. **Sales questions to confirm**: (a) guest-checkout OTP flow (both unclear); (b) Curlec DuitNow enablement timing + Route fee economics + payout pricing; (c) CHIP currency list beyond MYR + Collect rate limits; (d) MDR handling on refunds (both unstated); (e) Curlec "18% GST" vs MY 8% SST discrepancy.

*Companion analysis to docs/worldfirst-enterprise-fit-analysis.md (WorldFirst = payout/FX rail only, not checkout) and docs/marketplace-integration-research.md.*
