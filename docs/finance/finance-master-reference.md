# NOMOFEE — Finance Master Reference

> **The complete money map of the platform** — every fee, every payment flow, every
> hold, every grace period, every window — extracted from the codebase (the
> authoritative source) for the finance team.
>
> **Verified against:** commit `6549e9e`, 2026-12-03. Every claim carries a
> `file:line` reference. Where something is dormant, unwired, or missing, this
> document says so explicitly — those items are collected in
> [§20 Honest gaps & risks](#20-honest-gaps--risks-for-the-finance-team).
>
> **UPDATE 2026-12-04:** operator remediation changed the live commission
> configuration to a **flat RM 1.00 per seller order** (0% + RM 1 fixed fee,
> floor cleared, seeded category rates and the seller-scope override row
> removed) and wrote Setting `psp.mock.enabled = true` for this demo
> deployment. See `docs/finance/2026-12-04-finance-audit.md` for the incident
> report, the full audit cross-check, and the exact before/after values.
> Seed/schema defaults below are unchanged unless flagged **[LIVE]**.
>
> **UPDATE 2026-12-05 (BUSINESS-MODEL REFACTOR — SUPERSEDES THE FLAT-RM1
> CONFIG ABOVE):** the platform now prices NEW orders with the **PROGRESSIVE
> PLATFORM FEE ENGINE** (`src/lib/platform-fee.ts`, versioned
> `PlatformFeeConfig` v1 active): **2% on the first RM100 of the eligible
> seller-order merchandise subtotal, 1% on the next RM400, 0.75% above RM500,
> minimum RM1.00 per successful seller order** (applied once per seller
> order, never per line; shipping/tax never commissioned). Optional
> **FeeCampaign** windows ("RM1 DAYS" — Black Friday/11.11/12.12) cap the fee
> at RM1 per qualifying order without touching the standard config. **PSP
> processing charges are now a separate seller-borne cost** booked to the new
> `PLATFORM:PSP_PASS_THROUGH` ledger account (T1 with-payment-event fees, T8
> settlement true-ups via `POST /api/admin/orders/[id]/psp-charge`), never
> merged with platform fee revenue; admin-configurable *estimates* (Setting
> `psp.fee_estimates`) power seller previews only. Orders freeze their
> `feeConfigVersion` + full progressive breakdown at checkout (legacy orders
> untouched). Refund/fee-reversal accounting policy:
> `docs/finance/psp-and-fee-refund-policy.md`. Verification:
> `bun scripts/verify-progressive-pricing.ts` (57 checks). The legacy
> percent/fixed chain (§3) remains as rollback + historical-order semantics.
>
> **Reading guide:** §1–2 are the mental model. §3 is the fee schedule. §4–6
> follow money inbound. §7–9 follow money outbound. §10–15 are the adjacent
> money systems. §16 is the consolidated grace-period table. §17 is the
> one-page constants cheat-sheet.

---

## Contents

1. [The money model in one page](#1-the-money-model-in-one-page)
2. [Currency, units & rounding](#2-currency-units--rounding)
3. [Fee schedule — every fee on the platform](#3-fee-schedule--every-fee-on-the-platform)
4. [Checkout: how an order total is built](#4-checkout-how-an-order-total-is-built)
5. [Inbound payments](#5-inbound-payments)
6. [Order lifecycle & money milestones](#6-order-lifecycle--money-milestones)
7. [Seller wallet & the double-entry ledger](#7-seller-wallet--the-double-entry-ledger)
8. [The payout hold (7-day clearing period)](#8-the-payout-hold-7-day-clearing-period)
9. [Payouts to sellers](#9-payouts-to-sellers)
10. [Refunds](#10-refunds)
11. [Disputes](#11-disputes)
12. [Vouchers & coupons — who funds discounts](#12-vouchers--coupons--who-funds-discounts)
13. [Affiliate programme finance](#13-affiliate-programme-finance)
14. [Shipping money](#14-shipping-money)
15. [Shopper-side money (dormant) & rewards](#15-shopper-side-money-dormant--rewards)
16. [GRACE PERIODS — master table](#16-grace-periods--master-table)
17. [Key constants — quick reference](#17-key-constants--quick-reference)
18. [Ledger transaction types (T-postings)](#18-ledger-transaction-types-t-postings)
19. [Admin finance tools map](#19-admin-finance-tools-map)
20. [Honest gaps & risks for the finance team](#20-honest-gaps--risks-for-the-finance-team)
21. [Appendix: seeded demo values](#21-appendix-seeded-demo-values)

---

## 1. The money model in one page

**NOMOFEE is NOT an escrow platform.** It runs the **"Option B" licensed-PSP
split model** (documented at `src/lib/psp.ts:4-15`): a single Payment Service
Provider collects the buyer's payment once, deducts the platform commission as
an "application fee" at payment time, and settles each seller their share.
**NOMOFEE never takes custody of buyer funds.** The platform's double-entry
ledger is an *accounting mirror* of the PSP's per-seller balances — not custody
(`src/app/api/webhooks/payments/process.ts:7-16`).

```
  BUYER                       PSP (licensed)                    NOMOFEE platform
   │  pays full total            │                                  │
   ├────────────────────────────►│  keeps commission (app fee)      │
   │                             │  owes each seller their net      │
   │                             │                                  │
   │                             │   signed webhook ────────────────►│  T1 ledger mirror:
   │                             │   "payment.succeeded"            │   • seller payable + net  (available in 7 days)
   │                             │                                  │   • platform revenue + commission
   │                             │                                  │   • affiliate liability + pool
   │                             │                                  │
   │                             │◄───────────────── payout (T3→T4)─┤  after hold + admin approval
```

**Money timeline for one order:**

| When | What happens | Where the money is |
|---|---|---|
| Checkout create | Totals recomputed server-side; commission, seller-net and affiliate pool **frozen** onto each order item; stock reserved; vouchers/coupons redeemed | Nothing charged yet |
| +0–30 min | Buyer pays at the PSP (payment session expires after 30 min) | At the PSP |
| Webhook (±10 min freshness) | Order → `paid`; **T1** posted: seller wallet credited (with 7-day hold), commission revenue booked, affiliate pool booked | PSP holds it; ledger mirrors |
| +7 days (default hold) | Seller's credit matures from *pending* → *available* (clock-driven, no cron) | Same |
| Seller requests payout (min RM 10) | Payout `requested` — no money moves yet | Same |
| Admin approves | **T3** reserves funds; payout `processing` | Same |
| Bank transfer confirmed (mark-paid / webhook) | **T4** clears; payout `paid` | Seller's bank account |

**Platform revenue = commission (+ optional fixed fee) only.** There is no
listing fee, no subscription charge in effect, no shopper service fee, no GST
collection, and no PSP fee markup today (§3.2).

---

## 2. Currency, units & rounding

| Rule | Detail | Source |
|---|---|---|
| Currency | **MYR (RM)** everywhere; `Order.currency` / `PaymentGroup.currency` default `"MYR"` | `prisma/schema.prisma:655, 926` |
| Representation | **Integer minor units (sen)** — RM 1.00 = `100`. Floats are forbidden in money paths | `src/lib/money.ts:1-3` |
| Seller-entered prices | Parsed with `Math.round(n × 100)` | `money.ts:20-24` |
| Commission rounding | **Round-half-up** (`divHalfUp`) | `money.ts:26-37` |
| Percent discounts (coupon/voucher) | **Floor**, capped at subtotal | `checkout/pricing.ts:221`; `vouchers.ts:215-221` |
| Order-level allocation | Discount / shipping / fixed fee split across lines proportionally, **remainder sen to the largest line** | `money.ts:40-55` |
| Split invariant | `Σ sellerNet + Σ commission + Σ affiliatePool === order total` — enforced at order time, drift rejected (`LEDGER_UNBALANCED`) | `commission.ts:420-451, 583-597` |

---

## 3. Fee schedule — every fee on the platform

### 3.1 Marketplace commission (the only fee actually charged today)

**Who pays: the seller** (deducted from proceeds; shoppers never see it).
**Default: 8.00%** of the commissionable base (`CommissionSetting.defaultPercent`,
`schema.prisma:30`; seeded `prisma/seed.ts:399-404`).
**[LIVE 2026-12-04]** the configured default is now **0% + a fixed RM 1.00 fee
per seller order** (`fixedFeeMinor: 100`, `minCommissionMinor: 0` — a floor
and a fixed fee stack if both are set, so the floor was cleared); the seeded
category rates and the seller-scope override row were removed so the global
rule resolves for every product (remediation audit trail: AdminAuditLog
2026-12-04). The resolution machinery below is unchanged.

**The rate for any given product is resolved through an 8-level precedence
chain** — first match wins (`src/lib/commission.ts:276-353`):

| # | Level | Example in seed data | Source |
|---|---|---|---|
| 1 | **Fee holiday** (active window, matching scope) | "Merdeka F&B Fee Holiday" — F&B category, **0%**, ~1 week | `commission.ts:298-310`; `seed.ts:499-506` |
| 2 | Product-scope override row (windowed) | — | `schema.prisma:55-70` |
| 3 | Product direct field `commissionPercentOverride` | — (read-only in this build) | `schema.prisma:419` |
| 4 | Category-scope override row | — | `schema.prisma:55-70` |
| 5 | Nearest **category ancestor** with a rate | Electronics **6%**, Fashion **10%**, Beauty **9%**, F&B **5%** | `seed.ts:118-127`; `schema.prisma:399` |
| 6 | Seller-scope override row | Glow Theory **10%** | `seed.ts:492-495` |
| 7 | Seller direct field `commissionOverridePercent` | — | `schema.prisma:137` |
| 8 | Global default | **8%** | `schema.prisma:30` |

**Commissionable base** (`CommissionSetting`, `schema.prisma:31-32`):

- `basePriceRule = "paid_price"` (default) → base = **item subtotal − allocated
  discounts** (post coupon/voucher — discounts reduce the platform's take too).
  Switchable to `"list_price"` (ignore discounts).
- `appliesToShipping = false` (default) → **shipping is NOT commissioned**.
  When true, allocated shipping joins the base.
- Tax is added into the base only if a tax were ever charged (always 0 today).

**Fee holidays** (`FeeHoliday`, `schema.prisma:72-83`) zero the commission for
their window and scope (`all` / `sellers` / `categories` — direct category
match only, no ancestor walk). A matching holiday also **skips the
min-commission floor** for the whole order (`commission.ts:567-581`).
⚠️ The holiday's `percent` field is stored/displayed but **ignored by the
engine — a matching holiday is always a full 0% waiver** (§20).

### 3.2 Fees that exist as mechanisms but are RM 0 today

| Mechanism | Default | Where it would bite |
|---|---|---|
| Fixed per-order platform fee | **[LIVE]** **RM 1.00** (`fixedFeeMinor: 100` — the flat platform commission since 2026-12-04; seed/schema default RM 0.00) | Added to commission, allocated across lines proportionally |
| Minimum commission floor per order | **[LIVE]** RM 0.00 (cleared 2026-12-04 — with a fixed fee configured, a floor STACKS on top; seed default RM 0.00) | Percent part of commission floored at this value |
| `Plan.monthlyFeeMinor` (subscription) | RM 0 — only the "Free Forever" plan is seeded; **no code reads it** | Nothing — dormant (§20) |

### 3.3 Fees that DO NOT exist (searched exhaustively)

| Fee | Status | Evidence |
|---|---|---|
| Listing / insertion fee | **None** | No fee path in product creation |
| Payout / withdrawal fee | **None** — payout pays out the full requested amount, no fee column | `schema.prisma:1141-1163` |
| Payment processing fee passed on | **None** — PSP costs are not modeled; the commission doubles as the PSP "application fee"; PSP rate model is "deferred per user decision" | `psp.ts:33-35, 75-76` |
| Shopper service / convenience fee | **None** — buyer pays items − discounts + shipping only | `checkout/pricing.ts:260` |
| GST / SST / VAT | **None collected** — `Order.taxMinor` exists but is always 0 (scaffold) | `commission.ts:475-477` |

### 3.4 Seller-funded costs that behave like fees

| Cost | Rate | Paid by | Notes |
|---|---|---|---|
| **Affiliate commission pool** | Seller-set bps, **platform ceiling 10%** (1000 bps) | Seller (carved from their net) | §13 |
| Voucher / coupon discounts | Face value | Seller absorbs (via reduced net) | §12 |
| Free-shipping vouchers | Parcel cost | Seller (explicitly "seller-funded") | §12, §14 |

---

## 4. Checkout: how an order total is built

`POST /api/checkout/create` (Idempotency-Key header required). **All totals are
recomputed server-side — client numbers are never trusted**
(`src/app/api/checkout/pricing.ts:301-511`).

```
Per seller group (one group per store in the cart):
  subtotal           = Σ variant.priceMinor × qty          (DB prices)
  − coupon discount  (ONE coupon per checkout, applied to the single
                      highest-subtotal group where it is valid)
  − voucher discount (one voucher per group, applied on top of the coupon,
                      total discount capped at the group subtotal)
  + shipping         (standard RM 8 / express RM 15; standard FREE if the
                      GROUP's own subtotal ≥ RM 100)
  = group total      (floored at 0)

Order total the buyer pays = Σ group totals          (one PSP charge)
```

At the same instant, per line, the commission engine freezes onto each
`OrderItem` (never recomputed later — `checkout/create/route.ts:579-611`):

- `commissionMinor`, `commissionPercent`, `fixedFeeMinor`
- `sellerNetMinor` = (subtotal − discount + shipping alloc + tax alloc) − commission − affiliate pool
- `affiliatePoolMinor` + sponsor-policy flag

**Worked example** — RM 120 home-living order, one seller, no discounts,
standard shipping (commission 8% default, no affiliate opt-in):

```
  Item subtotal                     RM 120.00
  Shipping (standard, ≥ RM100)     +   0.00   (free over RM 100)
  Commission 8% × 120.00           =   9.60
  Seller net (credited to wallet)  = 110.40   (available after 7-day hold)
  Platform revenue                 =   9.60
  Check: 110.40 + 9.60 = 120.00 ✔ (invariant enforced)
```

Same order with a 10%-off coupon: base becomes 108.00, commission 8.64,
seller net **99.36** (the seller absorbs the full RM 12 discount and the
platform's take shrinks proportionally, because `basePriceRule = paid_price`).

**Multi-seller carts:** one `PaymentGroup` (single buyer charge) creates **N
per-seller Orders** — the split lives in the per-order commission snapshots,
not in the payment (`create/route.ts:469-540`).

**Stock:** decremented at checkout via conditional update (oversell-proof CAS,
`create/route.ts:628-637`); restocked by the expiry sweep if unpaid.

**Voucher/coupon redemption:** atomic at order *create* (not at payment);
restored automatically if the payment session expires unpaid
(`src/lib/checkout-compensation.ts:48-88`).

---

## 5. Inbound payments

### 5.1 What the buyer sees

Five payment-method labels, all funnelling to the same (currently mock) rail —
`src/lib/payment-methods.ts:34-43`:

| Method id | Label |
|---|---|
| `fpx_toyyibpay` (default) | FPX Online Banking |
| `fpx_curlec` | FPX Online Banking (Curlec) |
| `tng` | Touch 'n Go eWallet |
| `grabpay` | GrabPay |
| `card_stripe` | Card (Stripe MY) |

### 5.2 Provider reality (important for finance planning)

| Provider | Status | Source |
|---|---|---|
| `mock` ("NomoPay Checkout", sandbox) | **The only registered provider** — production webhooks reject every provider with 403 `PROVIDER_SANDBOX_ONLY` until a real adapter is registered (or the operator opts in via `psp.mock.enabled`, honoured by the processor since 2026-12-04) | `psp.ts:116-131`; `process.ts:152-166` |
| `stripe_my` | **Complete scaffold, not registered** (REST, signature verification, 5-min tolerance) | `psp-adapters/stripe-my.ts` |
| `curlec`, `ipay88` | Documented candidates, no code | `psp.ts:126-127` |

**No real money moves today.** The sandbox simulate endpoints
(`/api/checkout/payments/[ref]/simulate`, `/api/webhooks/payments/payout-simulate`)
self-sign webhook payloads with the real HMAC formula and run the identical
pipeline. Both are production-refusing (404) unless Setting `psp.mock.enabled`
is deliberately switched on (`psp.ts:195-214`). **[LIVE 2026-12-04]** this
demo deployment has the row set to `true` (audited) — and the provider-sandbox
gate in the webhook processor now honours the same setting so the opt-in
works end-to-end; deployments without the row still fail closed.

### 5.3 Payment session lifecycle

| Step | Value | Source |
|---|---|---|
| Payment window | **30 minutes** from checkout create; unpaid → group `expired`, orders `payment_expired`, **stock restocked, voucher/coupon redemptions restored** | `create/route.ts:283`; `expiry-sweep.ts:83-168` |
| Expiry sweep cadence | Every **30 s** (scheduler mini-service :3005; batch 50) — releases happen within minutes | `mini-services/expiry-scheduler/index.ts:120` |
| Buyer retry | A `failed` (not expired) session can be retried; expired is terminal | `payments/[ref]/retry` |
| Webhook freshness | Signed events older than **±10 min** → 400 `STALE_EVENT` | `process.ts:76` |
| Webhook signature | HMAC-SHA256 over `providerRef.eventType.amountMinor.ts`, secret `PSP_WEBHOOK_SECRET`; **production without the secret fails closed (503)** | `process.ts:60-88, 177` |
| Idempotency | Claim-first conditional updates inside a Serializable transaction; every delivery logged to `PaymentWebhookLog` (even invalid signatures); ledger dedup keys backstop; serialization conflicts retried ≤ 3× | `process.ts:129-136, 347-351` |
| Amount guard | Webhook amount must equal the group/order/payout amount → else 409 `AMOUNT_MISMATCH` | `process.ts:296-298` |
| Rate limits | Gateway webhooks 60/min/IP; simulate 10/min/IP | route files |

### 5.4 Late payment after expiry (the refund-obligation path)

If a **verified** `payment.succeeded` arrives for a session the sweep already
expired, the money is refused (no ledger posting) with 409 — but the PSP really
captured funds, so a `PaymentReconciliation` row records a **durable refund
obligation to the buyer** (`schema.prisma:996-1027`; `psp-refund.ts:79-103`).
A cron (`/api/cron/refund-reconcile`, batch 25, max 8 attempts, 15 s backoff)
executes the provider-side refund with idempotency key `recon:{caseId}`.
Statuses: `requested → processing → succeeded | failed | unknown`.

### 5.5 Guest checkout money rules

- Email-OTP gate before any money moves (throttled; 30-min guest token bound
  to the verified email) — `src/lib/guest-otp.ts:73-76`.
- Guests **cannot use wallet vouchers** (account-bound); coupons are allowed.
- Idempotent replay of a guest checkout requires the same verified email (403
  otherwise) — `create/route.ts:138-186`.
- Post-purchase order access: OTP-issued grant valid **15 minutes**.

---

## 6. Order lifecycle & money milestones

Status vocabulary (`src/lib/reviews.ts:35-37`):

```
payment_pending ──pay(webhook)──► paid ──► processing ──► shipped ──► delivered
      │                                                                        │
      └─30 min unpaid──► payment_expired                            buyer taps │  or +14 days auto-receipt
                                       received ──rating or +30 days──► completed
                                       refunds from ANY paid..completed state:
                                       full → refunded · partial → partially_refunded
```

**Money milestones:**

| Milestone | When | Effect |
|---|---|---|
| Commission freeze | Checkout create | Commission/net/affiliate snapshot frozen on order items — never recomputed |
| **T1 wallet credit** | **Payment webhook** (not delivery!) | Seller wallet credited *with hold*; commission revenue + affiliate liability booked |
| Hold maturity | paid + 7 days (clock) | Pending → available |
| Affiliate approval | Deliver/receive (+ cron safety net) | Entries approved, then available after 14-day review |
| Refund (T5) | Admin processes an approved refund | Seller wallet debited, commission reversed proportionally |
| Auto-receipt | Delivered + **14 days** without buyer tap | `delivered → received` (buyer protection) — `order-completion.ts:30` |
| Auto-complete | Received + **30 days** without rating | `received → completed` — `order-completion.ts:33` |

Note: `graceDaysAfterDelivered` (default 2, `schema.prisma:37`) and
`holdReleaseRule: "days_after_delivered"` are **stored but not implemented** —
the runtime hold rule is strictly `days_after_paid` (`seller-terms.ts:16-18`).
See §20.

---

## 7. Seller wallet & the double-entry ledger

**One wallet per seller** (`Wallet`, `schema.prisma:1066-1078`): `pendingMinor`,
`availableMinor`, `lifetimeEarnedMinor`, `lifetimeCommissionMinor`. The wallet
row is a **display cache** — the ledger lines are the truth
(`walletTruth`, `src/lib/ledger.ts:217-246`): a credit with `availableAt > now`
is pending; matured credits − debits = available.

**Double-entry models** (`schema.prisma:1080-1127`): `LedgerAccount` (by code),
`LedgerTransaction` (with `dedupKey` — replays return the original posting),
`LedgerLine` (debit/credit, `availableAt`, memo). Postings must balance or the
write is rejected (`LEDGER_UNBALANCED`, `ledger.ts:146-150`).

**Account chart** (`ledger.ts:18-37`):

| Account | Type | Meaning |
|---|---|---|
| `GATEWAY:{provider}` | asset | The PSP's unsettled position (money the PSP owes/holds) |
| `SELLER:{walletId}:PAYABLE` | liability | What the platform/PSP owes the seller |
| `PLATFORM:REVENUE_COMMISSION` | revenue | Platform commission income |
| `PLATFORM:REVENUE_ADJUST` | revenue | Manual adjustments (T6) |
| `PLATFORM:AFFILIATE_LIABILITY` | liability | Owed affiliate commissions |
| `PLATFORM:PAYOUT_CLEARING` | liability | Payouts in flight (T3→T4) |
| `PLATFORM:BANK_MAIN` | asset | Platform bank (payout completion leg) |

An invariant checker (`runLedgerInvariants`, `ledger.ts:704-783`) classifies
cache drift as hard error vs benign time-maturity staleness — run after sweeps.

---

## 8. The payout hold (7-day clearing period)

**Every seller payment is held for 7 days by default before it becomes
withdrawable** — the platform's fraud/chargeback buffer:

| Rule | Value | Source |
|---|---|---|
| Default hold | **7 days** (`payoutHoldDays`) — counted **from payment**, not delivery | `schema.prisma:35`; `process.ts:384-385` |
| Per-seller override | `Seller.holdDaysOverride`, clamped display 0–60 (seeded example: ByteBazaar **10 days**) | `schema.prisma:138`; `seed.ts:496` |
| Mechanism | T1 credit carries `availableAt = paidAt + holdDays`; maturity is clock-driven on read — no cron releases anything | `ledger.ts:388-391` |
| Seller visibility | "Pending releases" page: per-order rows with "Releasing in N days" and progress bars | `src/components/seller/pending-releases.tsx` |
| `graceDaysAfterDelivered` (2 days) | **Dormant** — stored/displayed, never used | `schema.prisma:37`; §20 |

---

## 9. Payouts to sellers

### 9.1 Terms

| Term | Value | Source |
|---|---|---|
| Minimum payout | **RM 10.00** (`payout.min_minor` = 1000 sen) — *not* RM 100 (that figure is the free-shipping threshold; a stale ops doc repeats it wrongly) | `settings-registry.ts:178-185`; `store/payouts/route.ts:63` |
| Maximum payout | **None in code** — batches pay the full available balance; seller requests may be any amount ≤ available. (The "RM 2,000 cap" in the seed data is demo-only) | `admin/payout-batches/route.ts:214`; §20 |
| Open requests | One open `requested` payout per wallet (Serializable check) | `store/payouts/route.ts:144-147` |
| Reference numbers | `PO-{n}` — counter starts at 100002 (seed created PO-100001) | `store/payouts/route.ts:161-166` |
| Payout schedule | **Manual only** — `payout.schedule.day` ("monday") exists but is **not wired**; no payout cron exists | `settings-registry.ts:212-213`; §20 |
| Method | `manual_csv` / `manual_bank` — a human (finance) performs the transfer; no PSP payout automation | `psp-adapter.ts:48-71` |
| Seller-facing SLA copy | "usually within 1–3 working days" | `seller/wallet.tsx:203` |

### 9.2 Flow & state machine

```
seller requests (or admin batch sweep)
        │
   requested ──reject──► rejected (terminal)
        │ approve (T3: DR SELLER:PAYABLE | CR PAYOUT_CLEARING)
        ▼
   processing ──mark-paid / payout.succeeded webhook (T4: DR CLEARING | CR BANK_MAIN)──► paid
        │        └─paid → returned/reversed = future, webhook-only, NOT implemented
        └─fail / payout.failed (T4f: reversal credited back to seller payable,
           availableAt = now → funds immediately available again) ──► failed
                └─failed → processing: allowed by the state machine, but NO route triggers it today (§20)
```

### 9.3 Operational safeguards

| Safeguard | Detail |
|---|---|
| Batch dry-run | Admin "New Payout Batch" mandates a preview before the real run; wallets with open seller requests are excluded (no double-pay) |
| Stuck-payout sweep | `/api/admin/payouts/sweep` alerts on `processing` payouts older than **72 h** (`payout.stuck_hours`) — detect + alert only, never auto-moves money; also re-feeds unprocessed (signature-valid) weblogs with recovery flag |
| Reconciliation | `/api/admin/payouts/[id]/sync` — read-only wallet-truth vs cache check; verifies T3/T4/T4f presence via dedup keys; may only rebuild a malformed `statementJson` |
| Bank accounts | Masked storage (AES-256-GCM encrypted number); admin verification exists but is **a soft gate** — an unverified bank can still be paid (warned, not blocked) (§20) |
| KYC | `kycStatus` is **display-only** — never enforced by any gate (`admin/sellers/[id]/kyc/[docId]/route.ts:61-62`) (§20) |
| Admin RBAC | All payout routes require the `payouts.manage` cap (superadmin + finance) and **MFA (TOTP) is mandatory** for admins holding it (`admin-caps.ts:63-70`) |
| Notifications | Seller + ops notified on fail/success with dedup keys |

---

## 10. Refunds

### 10.1 Lifecycle — seller-initiated, admin-executed

Only **sellers** create refund rows (`POST /api/store/orders/[id]/refund-request`,
`requestedBy: "seller"`). Shoppers ask for money back via **Disputes** (§11) or
the seller volunteers. Statuses: `requested → approved → processed | rejected`.

- **Request** — allowed for orders in `paid…completed`; amount capped at
  `order.total − Σ non-rejected refunds`.
- **Approve** — pure status flip, no money (concurrent second approve → 409).
- **Reject** — claim-guarded; can never overwrite a processed refund.
- **Process** (the only money-moving step; RBAC `refunds.manage`): one
  Serializable transaction — order row lock → cumulative cap re-check → wallet
  lock → status claim → **ledger-truth sufficiency check** (409
  `INSUFFICIENT_WALLET` if the seller's available balance can't fund it) →
  **T5 posting** → order → `refunded`/`partially_refunded` → per-item
  allocation → variant-capped restock.

### 10.2 Who bears what (T5, `ledger.ts:571-620`)

```
DR  SELLER:PAYABLE        (amount − commissionReversal − affiliateReversal)   ← seller bears the net
DR  REVENUE:COMMISSION    (commissionReversal)                               ← platform gives back its take
DR  AFFILIATE_LIABILITY / PAYOUT_CLEARING  (affiliateReversal)               ← affiliate clawback
CR  GATEWAY:{provider}    (full amount)                                      ← mirror of buyer's refund
```

- **Commission reversal** is proportional to the frozen per-item breakdown
  (`reversal_i = halfUp(alloc_i × commissionMinor_i / gross_i)`), clamped to
  remaining reversible commission.
- **Affiliate reversal** mirrors it against the frozen pool; **already-paid**
  affiliate entries stay paid and become recovery offsets against future
  earnings (`affiliate.ts:826-837`).
- The buyer-side money return via the real PSP is **not executed** by this
  flow (the gateway account is the accounting mirror); in the sandbox the
  mock-PSP refund ledger (`PspRefundRecord`) provides completion evidence.
- **Post-payout refunds** are blocked by `INSUFFICIENT_WALLET`; the documented
  recovery is an audited **T6 admin wallet adjustment** followed by retry.

### 10.3 Refund window — there is NONE

Neither the seller refund path nor the shopper dispute path checks elapsed
time. Eligibility is purely status-based: any order still in
`paid | processing | shipped | delivered | received | completed` can be
refund-requested **indefinitely** — including orders auto-completed up to
44 days after delivery (14 + 30). See §20 (risk item).

### 10.4 Late-payment refunds

See §5.4 — separate machinery (`PaymentReconciliation` + refund-reconcile
cron), compensates the **buyer** when the PSP captured funds for an
already-expired session. Deliberately never routed through the order-level
Refund flow (those orders never had a T1).

---

## 11. Disputes

`Dispute` (`schema.prisma:1053-1064`): shopper opens via
`POST /api/me/orders/[orderNumber]/return-request` (reason ≥ 10 chars; one open
dispute per order; sets `Order.disputedFlag`). Admin resolves via
`PATCH /api/admin/disputes/[id]` (open → under_review → resolved | rejected).

**Financial impact: none automated.** The dispute record is metadata only — no
ledger linkage, no time window, no chargeback semantics. Any money movement
happens separately through the Refund flow (§10) or a T6 adjustment.
**Chargebacks: not implemented** — recorded as an external dependency for when
a real PSP supplies chargeback events (§20).

---

## 12. Vouchers & coupons — who funds discounts

### 12.1 Coupons (code-entry) — `Coupon` / `CouponRedemption`

| Property | Rule |
|---|---|
| Types | `percent` (1–100) / `fixed` sen / `freeship` (zeroes the group's shipping) |
| Scope | `platform` (admin-created, cap `campaigns.manage` — "a marketing-tier money lever") or `store` (seller-created) |
| Limits | `maxRedemptions` global cap; `perCustomerLimit` default **1** (counted by coupon + email; guests identified by OTP-verified email) |
| Validity | Optional `startsAt`/`endsAt` + `isActive` |
| Multi-seller rule | **One coupon per checkout**, applied to the single highest-subtotal group where valid — a platform code is never multiplied across sellers |
| Brute-force protection | 60 quotes/min/IP; 10 invalid-code failures/min/IP |

### 12.2 Wallet vouchers (claim-to-wallet) — `Voucher` / `UserVoucher`

| Property | Rule |
|---|---|
| Types | `discount` (flat sen XOR percent 1–90 with optional cap) or `freeshipping`; a `coinsback` kind is **explicitly invalid** platform-wide (buyer finance dormant) |
| Scope | `PLATFORM` (supported end-to-end, but **no admin route creates them** — DB/seed only today, §20) or `STORE` (seller-created, forced) |
| Claim | One claim per shopper (`@@unique([userId, voucherId])`); 409 `ALREADY_HELD` |
| Redemption | At order create; `quota` counts redemptions (not claims); **restored on unpaid expiry** |
| Constraints | `minSpendMinor` vs group subtotal; freeshipping vouchers with `regionLimit: "peninsular"` are **West-Malaysia addresses only** |

### 12.3 Stacking order & funding truth

1. Coupon verdict runs first (per-group discount).
2. Voucher applies **on top**, total discount capped at the group subtotal.
3. One voucher per seller group; an unusable selected voucher **fails the whole
   checkout** (hard mode).
4. Guests: no vouchers; coupons allowed.

**Funding:** there is **no funder/budget accounting field** — mechanically,
**the seller absorbs every coupon and voucher discount** (their net shrinks),
and under the default `paid_price` rule the platform commission shrinks
proportionally. Free shipping is explicitly "seller-funded". No platform
marketing-subsidy ledger exists anywhere.

### 12.4 The free-shipping cost-recovery tool

`POST /api/store/vouchers/price-adjust` — a seller running free-shipping
vouchers can mark up **all active variants** by a flat RM 1.00–RM 50.00 in one
shot (apply/revert; revert never takes a price negative; tracked on
`Store.fsPriceAdjustMinor`, `schema.prisma:327`). This is the "seller-funded
free-shipping programme (retention v1)".

---

## 13. Affiliate programme finance

**Model: seller-funded commission pools**, carved from seller net at payment.
The platform takes nothing extra; it only operates the programme.

| Term | Value | Source |
|---|---|---|
| Programme kill-switch | `affiliate.enabled` = true (default) | `affiliate.ts:69` |
| Rate | Seller sets bps per product or store default; **platform ceiling 10% (1000 bps)** | `affiliate.ts:74, 112-123` |
| Opt-in | Off by default — needs `Store.affiliateOptIn` + `Product.affiliateEnabled` | `schema.prisma:332-333, 444-445` |
| Pool | `floor(base × bps / 10⁴)` where base = item subtotal − discounts (shipping & tax excluded) | `affiliate.ts:128-140` |
| Split | **90% direct affiliate / 10% one-level sponsor** — but `sponsor_enabled` defaults **OFF pending legal clearance**; with no sponsor, the direct affiliate gets 100% | `affiliate.ts:70-73, 142-147` |
| Attribution window | **30 days**, last eligible click per product (httpOnly cookie `nm_ins_vid`); policy label `v1:lc30d` | `affiliate.ts:75`; `affiliate-attribution.ts:126` |
| Referral (sponsor) window | **30 days**, first valid touch wins, consumed once at activation | `affiliate.ts:76` |
| Earned | At **payment** (inside the payment-confirmation transaction; exactly once per order item) | `process.ts:408` |
| Approved | At deliver/receive (+ cron safety net) | `affiliate.ts:527-565` |
| Available | Approved + **14-day review hold** (`review_days`) | `affiliate.ts:77, 510-512` |
| Minimum payout | **RM 10.00** (`affiliate.min_payout_minor` = 1000); manual bank transfer only; one open payout per affiliate | `affiliate.ts:78, 931-1027` |
| Refund clawback | Proportional reversal of pending/approved/available entries; **paid entries stay paid** and become recovery offsets; in-flight payouts locked and shrunk (capped at the clearing-side amount) | `affiliate.ts:638-930` |
| Reconciliation | 7-point admin report: expected vs allocated vs held vs available vs paid vs reversals vs remaining liability, with invariants | `affiliate-queries.ts:328-389` |

Ledger: pools post to `PLATFORM:AFFILIATE_LIABILITY` as the 4th T1 line;
payouts use T-A3/T-A4/T-A4f (§18).

**[LIVE 2026-12-05]** the `PLATFORM:AFFILIATE_LIABILITY` account balance is
**RM 0.00 (0 lines)** — every historical credit on this deployment was minted
by load-test/e2e traffic, which was purged in the operator-directed scrape
(`docs/finance/2026-12-04-loadtest-purge.md`; this included the audit's F-1
orphaned RM 86.40). The account and the reconciliation report are now clean
zero — the correct baseline for backtesting.

---

## 14. Shipping money

### 14.1 What the buyer pays (platform-set flat rates)

| Option | Price | ETA | Free? | Source |
|---|---|---|---|---|
| Standard | **RM 8.00** | 2–4 working days | **Free when the seller-group's own subtotal ≥ RM 100** | `checkout/pricing.ts:9-14` |
| Express | **RM 15.00** | 1–2 working days | Never free; **unavailable to Sabah / Sarawak / Labuan** (server-enforced) | `pricing.ts:15-18` |

Rates are **platform constants** — sellers set neither checkout rates nor
zones. Each seller group in a multi-seller cart ships as its own parcel with
its own shipping line. A freeship coupon/voucher zeroes that group's parcel.

**Who receives the shipping money: the seller.** Shipping is part of the order
total, allocated into the seller's gross at T1 (`commission.ts:532`).
Commission on shipping is **off** by default (`appliesToShipping: false`).

### 14.2 What the seller books (courier network — mock)

Post-sale courier booking runs a **mock Malaysian courier rate card**
(`src/lib/shipping.ts:152-183`; J&T / Pos Laju / City-Link weight bands
RM 5.50–RM 45.00, East-MY multipliers ×1.9–×2.1). Booking is **free** — no
ledger entry, no seller charge exists (real courier billing not implemented,
§20).

---

## 15. Shopper-side money (dormant) & rewards

| Mechanism | Status | Detail |
|---|---|---|
| `ShopperWallet` (stored value, coins, PayLater) | **Dormant** — feature flag `NOMO_FINANCE_ENABLED = false` (FSA 2013 / BNM e-money + Consumer Credit Act 2025 licensing gates) | `feature-flags.ts:19-30`; `/api/me/wallet` returns a `disabled` envelope; **no code path moves `balanceMinor`**; no top-up, no withdrawal, no cashback anywhere |
| Daily coin check-in | Implemented but unreachable while dormant | 10 coins base + streak bonus (max +14), 24 h cooldown, 48 h streak reset |
| Refunds-as-credit | **Does not exist** — refunds always return via the gateway (T5) |
| Review rewards | **Ledger-visible but not spendable** — `MembershipReward` points, 5 points per review (1 point = RM 0.01), one per review, admin-reversible for fraud | `review-rewards.ts:5-32` |

---

## 16. GRACE PERIODS — master table

Every time-based rule on the platform, consolidated:

| # | Window | Duration | Consequence when it lapses | Source |
|---|---|---|---|---|
| 1 | **Payment session** | **30 min** | Unpaid → expired, stock restocked, vouchers/coupons restored; late PSP capture → buyer-refund obligation | `checkout/create:283`; `expiry-sweep.ts` |
| 2 | **Webhook freshness** (payments) | ±**10 min** | Stale signed event → 400 `STALE_EVENT` | `process.ts:76` |
| 3 | **Seller payout hold** | **7 days** from payment (default; per-seller override 0–60) | Funds mature pending → available (clock-driven) | `schema.prisma:35`; `process.ts:384` |
| 4 | `graceDaysAfterDelivered` | 2 days (stored) | **DORMANT — never applied** | `schema.prisma:37` |
| 5 | **Auto-receipt** | **14 days** after delivery | `delivered → received` (buyer protection) | `order-completion.ts:30` |
| 6 | **Rating / auto-complete** | **30 days** after receipt | `received → completed` | `order-completion.ts:33` |
| 7 | **Refund window** | **NONE** | Status-gated only — refundable indefinitely after payment | §10.3 |
| 8 | **Dispute window** | **NONE** | No time check at all | §11 |
| 9 | **Affiliate attribution** | **30 days** | Click expires → no commission attribution | `affiliate.ts:75` |
| 10 | **Affiliate sponsor referral** | **30 days** | First-touch expires → no sponsor lock | `affiliate.ts:76` |
| 11 | **Affiliate review hold** | **14 days** after approval | Entry matures → payout-requestable | `affiliate.ts:77` |
| 12 | **Stuck payout alert** | **72 h** in `processing` | Alert-once (no auto retry) | `payout.stuck_hours` |
| 13 | Expiry sweep cadence | 30 s ticks, batch 50 | Reservations released within minutes | `expiry-scheduler:120` |
| 14 | Refund-reconcile retries | 25/batch, ≤8 attempts, 15 s backoff | Exhausted → operator queue (never dropped) | `cron/refund-reconcile:47-49` |
| 15 | Email OTP | 10 min | Lapse → re-request | `guest-otp.ts:68-80` |
| 16 | Order-access grant (guest) | 15 min | Lapse → 401 | `guest-otp.ts:72` |
| 17 | Guest-checkout token | 30 min | Lapse → re-verify | `guest-otp.ts:73-76` |
| 18 | Session TTL | 7 days | Sign-in again | `auth.ts:13` |
| 19 | Admin MFA challenge | 5 min (throttle 15 min) | Expired → re-challenge | `mfa.ts:370` |
| 20 | Password-reset OTP/grant | 15 min | Lapse → restart | `password-recovery.ts:52` |
| 21 | Voucher validity | Seller-set `expiryAt` (+ optional start, quota, active) | Invalid / `EXPIRED` verdicts | `vouchers.ts:225-282` |
| 22 | Coupon validity | Optional `startsAt`/`endsAt`, caps | Rejected at quote & checkout | `pricing.ts:193-230` |
| 23 | Commission override window | Optional `validFrom`/`validTo` | Inactive outside window | `schema.prisma:64-65` |
| 24 | Store claim token (imported shops) | 14 days | Link dies | `import/runner.ts:515` |
| 25 | Analytics retention | 180 days (clamp 7–730); query window max 92 days | Purge / reject | `analytics-tick:31-44` |
| 26 | KYC / suspension / subscription | **No time-based grace** — manual admin actions only | — | §9.3, §20 |

---

## 17. Key constants — quick reference

| Constant | Value | Source |
|---|---|---|
| Default commission | **8.0%** seed/schema default (`schema.prisma:30`) · **[LIVE 2026-12-04] 0% + RM 1.00 fixed fee per order** (flat) | `schema.prisma:30`; audit 2026-12-04 |
| Seeded category rates | Electronics 6% · Fashion 10% · Beauty 9% · F&B 5% — **[LIVE] cleared 2026-12-04** (all categories resolve to the global rule) | `seed.ts:118-127` |
| Seeded seller override | Glow Theory 10% — **[LIVE] override row deleted 2026-12-04** | `seed.ts:492-495` |
| Seeded hold override | ByteBazaar 10 days | `seed.ts:496` |
| Seeded fee holiday | F&B 0%, ~1 week active window | `seed.ts:499-506` |
| Fixed fee / min commission | **[LIVE]** RM 1.00 / RM 0 (flat-fee configuration, 2026-12-04; seed defaults RM 0 / RM 0) | `schema.prisma:33-34` |
| Commission base rule | `paid_price` (post-discount); shipping excluded | `schema.prisma:31-32` |
| Payout hold | 7 days from payment | `schema.prisma:35` |
| Minimum seller payout | **RM 10.00** | `settings-registry.ts:178-185` |
| Maximum payout | none in code | §9.1 |
| Payout schedule | manual (weekly setting unwired) | §9.1 |
| Stuck payout threshold | 72 h | §9.3 |
| Payment window | 30 min | `checkout/create:283` |
| Webhook window | ±10 min | `process.ts:76` |
| Standard shipping | RM 8 (free ≥ RM 100 per group) | `pricing.ts:9-14` |
| Express shipping | RM 15 (never free; not East MY) | `pricing.ts:15-18` |
| Auto-receipt / auto-complete | 14 d / 30 d | `order-completion.ts:30,33` |
| Affiliate ceiling | 10% (1000 bps) | `affiliate.ts:74` |
| Affiliate attr / sponsor / review | 30 d / 30 d / 14 d | `affiliate.ts:75-77` |
| Affiliate min payout | RM 10.00 | `affiliate.ts:78` |
| Affiliate sponsor split | 90/10 (OFF by default) | `affiliate.ts:70-73` |
| Review reward | 5 points (1 pt = RM 0.01), not spendable | `review-rewards.ts:29-32` |
| Voucher percent cap | ≤ 90% | `vouchers.ts:211-221` |
| Coupon per-customer limit | default 1 | `schema.prisma:1192` |
| Seller payout SLA copy | "1–3 working days" | `seller/wallet.tsx:203` |

---

## 18. Ledger transaction types (T-postings)

| Type | When | Journal | Dedup key |
|---|---|---|---|
| **T1** `order_paid` | Payment webhook | DR `GATEWAY:{p}` total · CR `SELLER:PAYABLE` net (with `availableAt`) · CR `REVENUE_COMMISSION` · [CR `AFFILIATE_LIABILITY`] | `order_paid:order:{id}` |
| **T2** `gateway_settlement` | **Dormant** (Setting `psp.split.auto_settle`, default false) | DR `BANK_MAIN` · CR `GATEWAY:{p}` | — |
| **T3** `payout_initiated` | Payout approve / batch | DR `SELLER:PAYABLE` · CR `PAYOUT_CLEARING` | `payout_initiated:payout:{id}` |
| **T4** `payout_confirmed` | Mark-paid / `payout.succeeded` | DR `PAYOUT_CLEARING` · CR `BANK_MAIN` | `payout_confirmed:payout:{id}` |
| **T4f** `payout_failed` | Fail / `payout.failed` | DR `PAYOUT_CLEARING` · CR `SELLER:PAYABLE` (immediately available) | `payout_failed:payout:{id}` |
| **T5** `refund` | Refund process | see §10.2 | `refund:refund:{refundId}` |
| **T6** `admin_adjustment` | Admin wallet adjust | DR/CR `SELLER:PAYABLE` vs `REVENUE_ADJUST` | **none by design** (repeatable corrections) |
| **T-A3/A4/A4f** | Affiliate payout lifecycle | mirrors T3/T4/T4f against `AFFILIATE_LIABILITY` | `affiliate_payout_*:{id}` |

---

## 19. Admin finance tools map

| Admin Console area | What it does |
|---|---|
| **Finance → Commission** | Global settings (rate, base rule, fixed fee, min, hold days) with example math; analytics from ledger truth |
| **Finance → Overrides** | Scoped commission override rows (category/seller/product, windowed, 0–100%) |
| **Finance → Fee Holidays** | Zero-commission windows (all/sellers/categories) — "highest priority rule" |
| **Finance → Simulator** | Pure what-if: price/qty/discount/shipping/category/seller → commission, net, hold, full rule trace; nothing persisted |
| **Finance → Wallets** | Per-seller wallet truth + **T6 adjustment** |
| **Finance → Ledger Explorer** | Accounts & transactions (double-entry journals) |
| **Finance → Payout Batches** | Due-now panel, seller requests, batch dry-run + run, per-payout statements with Σ(lines)=net check, mark-paid / mark-failed |
| **Finance → Bank Verification** | Verify/reject seller bank accounts (masked) |
| **Reports & Exports** | sales / sellers / commission / payouts; `CommissionExport` immutable period snapshots (CSV regenerated from snapshot); bulk CSV export (orders/sellers/ledger) |
| **Refunds** | Approve / reject / process (T5) |
| **Disputes** | Resolve (metadata only) |
| **Affiliate** | Programme, accounts, commissions, payouts (approve → mark-paid with bank ref), 7-point reconciliation |

All money-touching routes require their RBAC cap and are admin-audited;
`payouts.manage` additionally **requires MFA**.

---

## 20. Honest gaps & risks for the finance team

Things that are dormant, unwired, inconsistent, or missing — verified, not
speculation. Worth a decision before scale:

1. **No live PSP.** Only the sandbox mock is registered; production webhooks
   fail closed (403 `PROVIDER_SANDBOX_ONLY`). The Stripe-MY adapter is
   complete but not registered. **No real money can move until this lands.**
2. **Payouts are fully manual** — no schedule, no bank-file export, no PSP
   automation; `payout.schedule.day` is an unwired setting. The `manual_csv`
   method label exists but no CSV endpoint does.
3. **No refund or dispute time window.** Orders are refundable indefinitely
   after payment (even post-`completed`, 44+ days after delivery). Consider a
   policy window.
4. **Fee holiday `percent` is dead** — the engine always applies a full 0%
   waiver when a holiday matches, though the admin UI lets you type 1–100%.
   The simulator and reality can disagree.
5. **Override `fixedFeeMinor` and `holdDays` don't fully reach the money
   path** — order math takes the fixed fee from global settings only, and the
   ledger hold recomputes from `seller.holdDaysOverride ?? settings` — a
   table-row override's hold shows in the simulator but not the real hold.
6. **Plan/subscription model is inert** — `Plan` rows exist (free plan, 8%,
   100-product limit) but nothing reads them; "Free Forever" is cosmetic.
7. **`graceDaysAfterDelivered` (2 d) and `holdReleaseRule: "days_after_delivered"`
   are stored but unimplemented** — hold is strictly days-after-paid.
8. **Chargebacks: not implemented.** Disputes are metadata; PSP chargeback
   events will need a webhook flow; interim recovery is manual T6.
9. **KYC and bank verification are soft gates** — `kycStatus` is display-only;
   an unverified bank account can still be paid (warned, not blocked).
10. **`Wallet.reservedMinor` is dead** (never written). **T2 settlement is
    dormant** (GATEWAY accounts intentionally carry the unsettled PSP
    position). **`failed → processing` payout retry** is allowed by the state
    machine but no route triggers it. **`paid → returned/reversed`** is
    webhook-only future work.
11. **Platform vouchers have no admin creation route** (DB/seed only), and no
    discount has a funder/budget field — platform-funded campaigns are not
    yet an accounting object.
12. **Tax (GST/SST) is a scaffold** — `Order.taxMinor` exists, always 0. No
    tax computation anywhere. If the platform must collect SST on
    marketplace services, that is net-new work.
13. **RM 100 payout claim in `docs/ops/production-readiness.md` is stale** —
    the real minimum is RM 10; RM 100 is the free-shipping threshold.
14. **Courier booking is a free mock** — no real courier billing.
15. **Docs drift:** `docs/finance-refund-policy.md` §2's T5 journal omits the
    affiliate debit lines that `postRefund` now writes (code is truth).

---

## 21. Appendix: seeded demo values

Useful for demos and training (from `prisma/seed.ts`):

- Commission settings: 8% default, hold 7 days, paid-price base, no fixed fee.
- Category rates: Electronics 6%, Fashion 10%, Beauty 9%, F&B 5%.
- Glow Theory: seller override **10%**. ByteBazaar: hold override **10 days**.
- "Merdeka F&B Fee Holiday": F&B **0%** for ~1 week (active in demo window).
- 14 seeded orders `NM-100001…NM-100014` (13 with ledger entries), 1 refund
  (RM 4,500, requested, Glow Theory), 1 dispute.
- Payout batch with reference `PO-100001`, statement-derived.
- Settings: `payout.min_minor` RM 10 · `payout.schedule.day` monday (unwired)
  · `payout.mode` manual_csv · `psp.mock.enabled` **set to true 2026-12-04 for
  this demo deployment** (was unset/fail-closed; removal restores fail-closed).
- 3 stores have marketing integrations configured; affiliate sponsor split
  OFF pending legal clearance.

**[LIVE 2026-12-05] load-test purge:** all load-test/e2e/probe data was
scraped to none (operator-directed) so the platform backtests on current
data only — the dataset is now: **39 orders, 5 stores, 27 products, 43
balanced ledger txns, 4 shopper accounts, 1 payout (the seeded PO-100001)**,
zero affiliate liability, zero test accounts. Pre-purge backup:
`db/backup/supabase-2026-12-04T03-15-36/`. Full record:
`docs/finance/2026-12-04-loadtest-purge.md`.

---

*Maintained alongside the codebase. When a money constant changes, update §17
and the relevant section — every row carries its `file:line` source so changes
are auditable. Extracted 2026-12-03 at commit `6549e9e`.*
