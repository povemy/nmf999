# PSP Vendor Due-Diligence — Interview Question Bank

> **Purpose:** a structured question set for the PSP person-in-charge, mapped 1:1 to NOMOFEE's *actual* payment architecture (file references inline so engineering can trace every requirement). The goal: establish, before signing, whether their service can **completely** cover NOMOFEE's PSP servicing needs — buyer checkout, webhook-driven confirmation, two-stage evidence verification, marketplace commission splits, holds/delivery-gated release, refunds (including late-payment refunds), seller payouts, reconciliation and fee reporting.
>
> **How to use:** send Part 0 plus the questions to the PSP; ask them to answer in writing where possible. Any question answered "no" or "sales-gated" maps to a concrete engineering workaround on our side — collect them all in Appendix 1 before the follow-up call. Bring this doc to the meeting; the interviewer does not need the codebase.

---

## Part 0 — Context brief for the PSP (what NOMOFEE is)

Share this verbatim so their answers map to our questions:

1. **Model (Option B — "licensed PSP split").** NOMOFEE is a multi-vendor marketplace. A buyer pays **once** per checkout; that single charge covers **N per-seller orders**. The PSP collects the funds, deducts the platform's **application fee (commission)** at payment time, and settles each seller their share. **NOMOFEE never takes custody of buyer funds** — this is deliberate, to stay outside BNM's Merchant Acquiring Services registration scope (FSA 2013 s.17), e-money issuance and money-broking.
2. **Currency & amounts.** MYR only, all money in integer **sen (minor units)**. A verified payment whose amount or currency deviates from the checkout session is *rejected*, not adjusted.
3. **Checkout window.** Each checkout session (a "payment group") has a **30-minute payment window**. If payment completes after expiry, the platform refuses fulfilment (stock may already be re-sold) — but the PSP has already captured the buyer's money, so the platform records a **durable refund obligation** and must refund through the PSP. This "late payment after expiry" path is a first-class feature, not an edge case.
4. **Confirmation model — two stages.** Money never moves on webhook payload alone:
   - **Stage A:** webhook signature verification (constant-time compare, replay window) — the webhook is only the *trigger*.
   - **Stage B:** server-to-server API fetch of the **payment** and **order** objects from the PSP — the authoritative source of truth (status `captured`, amount, currency, receipt echoing our reference).
5. **Settlement modes (three supported, chosen per business phase):**
   - **MODE A `psp_split`** — the PSP settles sellers externally via per-seller transfers; we mirror only **provider-confirmed** transfer evidence (incl. on-hold status) in our ledger.
   - **MODE B `delivery_gated`** — credits carry hold sentinels released on collection/delivery anchors (time or event-based holds).
   - **MODE C `platform_managed`** — entitlement matures internally; withdrawals run a request → admin approve → PSP payout pipeline confirmed by `payout.succeeded` / `payout.failed` webhooks.
6. **Seller payouts.** Sellers withdraw matured MYR balances (minimum RM10 today) to their MY bank accounts; the payout lifecycle is `requested → processing → paid|failed`, confirmed **only** by signed PSP events keyed by our payout reference, never by "we sent an HTTP request".
7. **Refunds.** Full and partial buyer refunds on captured payments (incl. **post-settlement** refunds), plus the automated late-payment refund path with **provider-side idempotency keys** so a retry can never double-refund.
8. **Accounting invariant we must be able to reconcile daily:** `seller_net + platform_fee + gateway_fee = buyer_paid` per order, and group-level actual PSP fees must be **reportable per payment event** (we book them as a pass-through cost allocated across orders).

---

## Part A — Licensing, merchant onboarding & KYC

- **A-1.** Is your acquiring registered/notified with **BNM** (Merchant Acquiring Services under FSA 2013)? Can you name the acquiring bank/rails behind you, and provide the registration reference for our compliance file?
- **A-2.** What entity documents do you require from us (SSM certificate, DTA/director particulars, board resolution, bank statements, business plan)? Exact list and expected turnaround per document?
- **A-3.** Merchant onboarding: how long from signed contract to live transactions, realistically (KYC queue, risk review, site inspection, integration review)? What are the most common causes of delay?
- **A-4.** **Seller/sub-merchant KYC (critical for MODE A):** if we use your split-settlement capability, what KYC do you run per seller (sole proprietors vs Sdn Bhd)? Can sellers be onboarded **via API** (self-serve through our seller onboarding flow), or only through your dashboard/support manually? Is there a per-sub-merchant fee?
- **A-5.** Do you impose MCC/category restrictions that would affect a general marketplace (mixed physical goods, some digital, affiliates)? Any prohibited verticals we should know about?
- **A-6.** Reserve requirements: do you impose a rolling reserve or minimum balance on our merchant account? What triggers an increase (chargeback ratio, volume, refund ratio)?
- **A-7.** Contract essentials: minimum term, termination-for-convenience, what happens to unsettled balances and pending payouts at termination, data/portability of transaction history on exit?

## Part B — Payment method coverage (buyer checkout)

*Platform need: the checkout radio list + per-method PSP routing (`src/lib/payment-methods.ts`); methods ride the PSP mapped for them and can be switched per-PSP at runtime.*

- **B-1.** Full method list you support for **MY online checkout today**, with per-method live status (not roadmap): FPX B2C, FPX B2B/B2B1, **DuitNow QR**, DuitNow Pay/Transfer, cards (Visa/MC/AmEx? local vs foreign, 3DS2 enforcement), e-wallets — TnG, GrabPay, Boost, ShopeePay, Maybank QR, MCash — BNPL (Atome, SPayLater), Apple Pay, Google Pay, PayLater/instalments. Which are **approval-gated or in beta**?
- **B-2.** For each method: exact **MDR and fixed floor** (e.g., "1.5%, min RM1"), and what SST/service tax applies on the fee. Is the floor charged per transaction even on failed/retried attempts?
- **B-3.** Which methods settle **T+? working days**? Is settlement timing per-method or one merchant settlement cycle? Partial settlements supported?
- **B-4.** **Guest checkout:** can a buyer pay with **only an email** (no account on our side, no OTP at your side)? Is there any buyer OTP/verification step in your hosted flow, and is it configurable? *(Our checkout supports guest buyers — an unremovable OTP wall on your side would break it.)*
- **B-5.** Method availability control: can we enable/disable individual methods **without** a support ticket (API or dashboard), and how fast does it propagate to the hosted page?
- **B-6.** Do you support **method pre-selection or direct method links** (skip your method-selection page, go straight to the bank list / card form / wallet)? Can we pass a whitelist per checkout session?
- **B-7.** What does your hosted page localize (EN/BM/zh)? Mobile WebView behaviour, and does the redirect round-trip survive in-app browsers (Shopee/Grab/Lazada webviews, Facebook in-app)?

## Part C — Hosted checkout session mechanics

*Platform need: `createCheckoutSession` in the adapter contract (`src/lib/psp.ts`); one session per payment group; we stamp our internal reference and expect it echoed back.*

- **C-1.** Session creation API: exact endpoint, auth style (Basic/Bearer/HMAC), and **median + p95 latency** for session creation. *(Our transport timeout is 10s per call; the buyer is waiting on a redirect.)*
- **C-2.** Can we stamp our **internal group reference onto the order/purchase object** (receipt/notes/metadata field) and get it echoed in **both** the webhook payload **and** the server-to-server order/payment fetch? This is how we map your events to our checkout — name the field.
- **C-3.** Is there a **native idempotency key on session creation**? If not, what duplicate-prevention do you offer on our reference (we treat duplicate buyer charges as a P1 incident)?
- **C-4.** Session expiry: can we set the **payment window per session** (we need 30 minutes, configurable)? What happens on your side at expiry — auto-cancel, or does a late capture still succeed? If a buyer completes payment at minute 31, what exactly does your system do?
- **C-5.** Redirect behaviour: `success_url` / `cancel_url` / `failure_url` — what parameters come back on the redirect (payment id? signature? status?), and is the **redirect itself** verifiable or do we must treat it as cosmetic (we do — but we want to know what you put in it)?
- **C-6.** Retry semantics: if a payment attempt fails, can the **same session/order** be retried, or must we create a new session each attempt? (We budget checkout UX around this.)
- **C-7.** Amount format confirmation: integer minor units (sen), and currency code field — confirm MYR constant behaviour and that you **reject** mismatches (amount/currency tampering) rather than auto-converting.
- **C-8.** Can the session carry a **buyer email** for receipts, and a statement descriptor (what the buyer sees on their bank/CC statement)? Can the descriptor be per-marketplace rather than your name? *(Dispute driver — buyers who don't recognize the charge are our #1 chargeback source.)*

## Part D — Webhook architecture (the money trigger)

*Platform need: `src/app/api/webhooks/payments/process.ts` — constant-time signature compare, ±10-minute replay window, per-event logging, claim-first idempotent processing. Our current receiver pattern is HMAC-SHA256 over the raw body (`X-Razorpay-Signature`-style); CHIP-style RSA PKCS#1 v1.5 over SHA-256 is also implementable.*

- **D-1.** Signature scheme: exactly what do we verify — HMAC (which header, hash, over raw body?) or RSA (public key fetch endpoint? per-endpoint keys?). Is the secret **per-webhook-endpoint**? How do we rotate it?
- **D-2.** Full **event catalogue** with exact event names for: payment authorized / captured / failed / expired; **refund initiated / processed / failed**; **settlement completed (per transfer)**; **payout status changes**; chargeback/dispute opened/closed; sub-account/linked-account events. Which of these exist today, which are roadmap?
- **D-3.** Does the webhook payload carry: your payment id, our reference (receipt/notes echo), amount, currency, **timestamp** (epoch), event id? Which fields are covered by the signature — **all of them, or only some**? *(A field outside the signature is attacker-tamperable — we bind everything into our MAC, and we need to know which of your fields we may trust without a Stage-B fetch.)*
- **D-4.** **Refund + fee reporting on the event:** does the payment-captured event (or a follow-up) carry the **actual processing fee** for that transaction? We book the real PSP cost per payment into our ledger (pass-through to sellers); a fees-only-in-monthly-statement model forces manual true-ups.
- **D-5.** Retry policy on non-2xx: how many attempts, over how long, what backoff? Do you **auto-disable** the endpoint after sustained failure (Curlec does after 24h — we'd need to know)? After disablement, what's the re-enable path?
- **D-6.** Do we need to ACK within a fixed time (e.g., 5s)? What is considered an ACK (2xx only? 3xx? 4xx?) — specifically: does a **409/400 business-rule rejection** stop your retry loop, and is that documented?
- **D-7.** Delivery guarantees: at-least-once? per-object ordering (CHIP guarantees ordering, Curlec doesn't)? Provide the **event id** we should dedup on, and confirm redelivery keeps the same event id.
- **D-8.** Replay windows: do you attach a signed timestamp we can enforce a ±10-minute freshness window against? If your events carry no timestamp, how do you recommend we prevent captured-payload replays?
- **D-9.** Webhook endpoint constraints: port restrictions (CHIP rejects explicit ports), max endpoints, HTTPS requirements, and can a **single** endpoint receive all event types (preferred) or must we register per-event-type URLs?
- **D-10.** Test tooling: can you **fire a signed sample webhook** to our sandbox endpoint from the dashboard/API (with test fixtures) so we can verify our verifier end-to-end before go-live?
- **D-11.** Late-capture edge (maps to our 30-minute window): if `payment.succeeded` is delivered **after** our session expiry and we answer 409 — will you retry (pointless but harmless), or does the 409 stop it? And is there an event for "payment completed but session already closed" that we can subscribe to instead?

## Part E — Server-to-server evidence APIs (Stage B)

*Platform need: `fetchPaymentEvidence` / `fetchOrderEvidence` in the adapter — the webhook is only a trigger; money decisions read the provider's payment + order objects directly.*

- **E-1.** Give us the exact **GET payment by id** and **GET order/purchase by id** endpoints and their response shapes: status vocabulary (esp. the exact value for "captured"), amount, currency, creation time, fee, and the receipt/reference echo.
- **E-2.** Are these reads **free of side effects and unlimited-rate** (or at least a documented rate limit we can plan around)? Our processor fetches evidence on **every** money-moving event — what's your documented RPM for these reads?
- **E-3.** Polling fallback (mandatory for us — your webhooks can fail for 24h+): is there a **list payments modified-since** or "order status" polling endpoint suitable for a periodic sweep? Any caching on it we should know about?
- **E-4.** For **transfers/splits** (MODE A): the order fetch must expose **attached transfers with `onHold` status** per transfer. Confirm the exact transfer object you expose and its status vocabulary.
- **E-5.** Error catalogue: structured error responses (`{code, description, field}`)? What HTTP codes mean retryable vs permanent (esp. 401 vs 403 vs 429 with Retry-After)?

## Part F — Marketplace split settlement & application fee (MODE A)

*Platform need: commission deducted at payment time; per-seller transfers with hold capability (`PspTransferEvidence {id, amountMinor, onHold, status, recipient}` in `src/lib/psp.ts`); T7 ledger posting mirrors only provider-confirmed transfers.*

- **F-1.** What is your native marketplace/split product (Route-style linked accounts, sub-merchants, or nothing)? For a **single buyer charge covering N seller orders**, can you split to N destinations in that one charge, deducting our application fee per destination?
- **F-2.** Application fee mechanics: fixed + bps fee per transaction, deducted at capture — confirm your API shape and **who bears the MDR on the fee leg** (we, the platform, or each seller pro-rata)?
- **F-3. Transfer timing:** immediate at capture, or at settlement (T+2)? Can transfers be created **deferred** (we authorize at capture, execute at settlement)?
- **F-4.** **Hold-then-release transfers (critical for MODE B):** can a per-seller transfer be created **on hold** and released later by API call — on **collection** or **delivery confirmation** (days to weeks later)? Can a held transfer be **reversed/cancelled** instead of released (refund chains need this)? This is the pillar for delivery-gated settlement — please demonstrate the exact API calls.
- **F-5.** Transfer reversals after release (for post-settlement refunds of an already-transferred seller share): supported? What's the clawback path when the seller's transferred balance is insufficient?
- **F-6.** Split-level webhooks/evidence: per-transfer status events and per-transfer listing (for our T7 mirror and reconciliation sweeps)?
- **F-7.** Seller onboarding for splits: API or support-gated? Per-seller cost? What happens to a split payment when a destination sub-account is **not yet onboarded** (hold-at-platform? fail the payment? queue)?
- **F-8.** Rate limits on split creation (e.g., batch cap, creates-per-window) — we need headroom for a 10x peak-sale day.
- **F-9.** If you do **not** have native splits: confirm we can operate **app-side splits** (we compute seller nets, you pay one charge to us, we disburse via your payout product) — and confirm this does **not** change your view of our custody posture (we'd hold seller balances, which changes our licensing analysis — be explicit).

## Part G — Holds, deferred settlement & release (MODE B detail)

- **G-1.** Per-seller **hold duration limits**: what's the maximum days a transfer/credit can stay on hold before you force-settle or reject it? Our delivery-gated window can be up to **14 days after delivery** (auto-receipt clock) — plus a dispute window.
- **G-2.** Can holds be **partially released** (e.g., release seller share on item 1 of a 3-item order; refund the rest)?
- **G-3.** Is there a per-transfer **hold fee** (Curlec Route holds carry a per-day fee — we need the number)?
- **G-4.** Event/API to signal "hold released + funds settled to seller's bank" so our T7 mirror can post with provider-confirmed evidence?

## Part H — Refunds (buyer refunds + late-payment obligations)

*Platform need: `src/lib/psp-refund.ts` + `docs/late-payment-refund-runbook.md`. Every refund execution carries a stable provider idempotency key (`recon:{caseId}`); completion is read only from the provider's authoritative record.*

- **H-1.** Refund API: full + **partial** refunds on captured payments — exact endpoint, and is `amount` optional-for-full? Minimum refundable (RM1 floor)? Maximum refund window (**6 months** hard limit on some rails — confirm yours, and what happens on month 7 refund requests: "contact your bank"?)
- **H-2.** **Refund idempotency (deal-critical):** do you support an idempotency key/header on refund creation so a retried refund with the same key can **never** double-refund? If not native, what's your duplicate-refund protection? *(Our reconciler retries crashed refund attempts with the same key by design — without provider-side idempotency this whole safety architecture degrades to operator care.)*
- **H-3.** **Post-settlement refunds**: after you've settled the money to us/sellers, can we still refund, funded from our merchant balance? What if the balance is short — does the refund queue (Curlec: top-up required) or hard-fail? Exact behaviour please.
- **H-4.** Refund confirmation: is there a **GET refund by id** (status vocabulary: pending → refunded / failed) and a refund-status **webhook**? Our status model distinguishes `requested → processing → succeeded | failed | unknown` and only your authoritative record flips it to `succeeded` — never "we got a 200 on the POST".
- **H-5.** **Refund economics (exact numbers):** per-refund fee, and is the **original MDR retained** on refunds (both Curlec & CHIP retain it — confirm)? FPX re-charge fees on refund (CHIP charges the RM1/2 FPX fee again on refund — confirm)? Who bears which?
- **H-6.** Refund T+ to buyer's bank/card/wallet per method, and do **e-wallet refunds** go back to the source wallet automatically?
- **H-7.** Late-payment-after-expiry special case: we will refund payments whose checkout session expired — sometimes **after settlement**. Confirm this is identical to H-3 (no extra flags), and that the refund event carries enough context for our per-case reconciliation rows.
- **H-8.** Can refunds be **initiated by API key with scoped permission** (a "refunds-only" key for our automation) or does refund require the master key?

## Part I — Seller payouts / withdrawals (MODE C)

*Platform need: payout lifecycle `requested → processing → paid|failed` (`src/lib/payout-state.ts`, `Payout` model); confirmation only via signed `payout.succeeded`/`payout.failed` webhooks keyed by **our payout reference**; per-seller MY bank accounts with holder-name verification (`BankAccount` model).*

- **I-1.** Do you have a **payout/disbursement product** for MY: API to transfer MYR to arbitrary MY bank accounts (and TnG eWallet?), per-payout fee, and **payout status webhooks** with our `reference` echoed? If your payout leg is undocumented/sales-gated (Curlec/RazorpayX in MY), say so plainly — that's a decision input, not a disqualifier if we accept app-side splits.
- **I-2.** Payout idempotency: duplicate-prevention key on the payout instruction (our `referenceNo` is unique per payout — can it be your dedup key)?
- **I-3.** Payout status vocabulary and **final-failure surfacing**: when a transfer bounces (wrong account, closed account, name mismatch), do we get a structured fail reason on a `payout.failed`-equivalent event? *(Our T4f ledger reversal keys off the failure event; we display failReason to the seller.)*
- **I-4. Bank account verification:** do you verify beneficiary name/account before first transfer (name-match check, per-account verification fee)? Can we pre-verify a seller's bank account via API at seller-onboarding time, with a webhook result?
- **I-5.** Payout rate limits and batch capability: creates per window (we may need ~50–500 payouts/day at scale — CHIP's documented 100 creates/5 min ≈ 1,200/hr is fine; what's yours?), any **batch endpoint**, and any **12:00 MYT cut-off** or approval-gated budget/allocation mechanics we must plan around?
- **I-6.** Payout T+ and operating window (e.g., transfers executed same working day before 15:00?), receipts (downloadable receipt per payout for our statement JSON), and integration with the same balance that your settlement feeds (settled funds become payout-spendable without manual allocation)?
- **I-7.** Payout fee per transfer (CHIP RM1/transfer — confirm yours) and monthly caps; is there a **failed-payout fee** (charged even on rejection)?
- **I-8.** Confirm: payout webhooks are signed by the **same scheme as payment webhooks** (HMAC or RSA) so one verifier serves both, and identify any second auth model on the payout API (CHIP Send uses `epoch+checksum` HMAC-SHA512 — a second client implementation for us).

## Part J — Fees, pricing & tax (exact numbers for the spreadsheet)

- **J-1.** Full written fee schedule per method (MDR + floors) for **both** your pricing tiers; setup, monthly, annual, integration costs; **cancellation fees**; premium-tier trap check (Curlec RM999 setup — what does premium actually buy?).
- **J-2.** SST/service tax on fees (MY 8% — some pages show "18% GST" template residue; give us the **contract-grade** number) and whether the SST applies on floors, refund fees, payout fees, verification fees too.
- **J-3.** Cross-volume tiers: volume discounts, renegotiation triggers, and do rates differ for **marketplace split** vs plain aggregation (Route economics are often unpublished — get them written).
- **J-4.** Who absorbs what on a **failed payment** (floor fees on failed attempts?) and on **cancelled subscriptions/recurring tokens** (future need)?
- **J-5.** Any fees we haven't asked about (chargeback fee — see L; statement fees; API/support tiers; sandbox fees)?

## Part K — Reconciliation, statements & fee reporting

*Platform need: T8 true-up books the **actual** PSP fee per payment group; daily ops must reconcile `seller_net + platform_fee + gateway_fee = total_payable` per order (RM108 fixture, `src/lib/settlement-policy.ts`); admin reconciliation console + read-only sweep endpoints.*

- **K-1.** Balance APIs: current balance **gross / net / available / reserved** (CHIP Collect provides all four — confirm yours) and a **turnover/statement** API or scheduled statements (CSV/XLSX) with per-transaction: your payment id, our reference, gross, **fee**, net, settlement date, method.
- **K-2.** Per-transaction fee visibility **at event time** (see D-4) — if fees arrive only in statements, confirm the statement line granularity (per payment? per settlement batch?) and cut-off/cycle times so our T8 true-up sweep can run nightly.
- **K-3.** Settlement break-up reporting per destination (seller sub-account) for MODE A — the report our T7 mirror reconciles against. Sample report please.
- **K-4.** Can we pull a **modified-since transaction list** via API (for reconciliation sweeps), or is statement download the only bulk surface? Rate limits on it?
- **K-5.** Webhook log parity: do you expose an **event-delivery log** on your side (delivered/failed/pending) so we can cross-check gaps during incident triage?
- **K-6.** Dispute-window reporting: which transactions are still chargeback-eligible (affects our delivery-gated release timing — see G/L)?

## Part L — Chargebacks & disputes

- **L-1.** Chargeback/dispute events (webhook names) with reason codes, evidence submission window and channel (API upload? dashboard?), and the **chargeback fee** per case.
- **L-2.** For FPX/wallets (non-card), what's the actual dispute mechanism (bank enquiry vs chargeback)? Realistic exposure on FPX — do buyers dispute FPX payments through their bank, and how do we respond?
- **L-3.** Win rates and SLA for dispute cycles in MY, and representation requirements (delivery proof, T&C snapshot, receipt with descriptor).
- **L-4.** Do you provide a **fraud/velocity screening** layer or is that on us? Any AVS-equivalent for MY rails?

## Part M — Security & compliance

- **M-1.** PCI posture: confirm **hosted checkout only** — we never see/touch card data; whose SAQ/AOC level covers the checkout page (and provide the attestation).
- **M-2.** Data residency & privacy: where are transaction/personal data stored, retention periods, PDPA 2010 compliance statement, DPA available for signature?
- **M-3.** Credential model: separate **sandbox and live key sets**; key rotation procedure (how fast, does rotation drop webhooks mid-flight?); per-credential permission scoping (see H-8); 2FA on your dashboard for our staff.
- **M-4.** API security: TLS versions, IP allowlisting option, signed requests where applicable, and your incident-communication channel (status page? uptime feed? Sev-1 contact).
- **M-5.** Do you log and provide **audit trails** of our API/webhook ops (for our own compliance file)?
- **M-6.** Any **penetration test summary** / SOC2/ISO27001 you can share?

## Part N — Sandbox & testing

*Platform need: our PSP layer is provider-swappable; the team must develop the adapter against your sandbox with zero live money and deterministic fixtures.*

- **N-1.** Sandbox access: immediate at signup or gated? Separate test keys, same API surface as live (exact parity list if not), unlimited duration?
- **N-2.** Test rails: simulated hosted page, test cards/bank list, **webhook test firing with signed fixtures** (CHIP publishes offline fixtures; Curlec has a webhook OTP) — what do you provide?
- **N-3.** Sandbox payouts: staged disbursement sandbox with virtual balance + **checksum test vectors** (CHIP Send does) so we can implement the payout client without live money?
- **N-4.** Sandbox for **splits/holds/releases** (MODE A/B) — can transfers, holds and reversals all be exercised in sandbox?
- **N-5.** Go-live checklist from your side (integration review? certification? sample live transactions?) and the formal "production keys" unlock criteria.

## Part O — Reliability, SLA & support

- **O-1.** Published uptime SLA + historical uptime (last 12 months), scheduled maintenance windows, and notification channel for degradations.
- **O-2.** Support: named account manager? response SLAs per severity (money-stuck Sev-1 target?), support channels (email/ticket/phone/WhatsApp), and escalation path when a payout is stuck mid-flight.
- **O-3.** Rate limits overall (API RPM by endpoint class) and 429 semantics (Retry-After honoured?).
- **O-4.** API versioning policy: deprecation notice period, version pinning strategy, changelog feed.
- **O-5.** Incident postmortem sharing policy for events that affected us.

## Part P — Go-live & commercials

- **P-1.** Realistic critical-path timeline to first live charge (docs list: contract → KYC → sandbox cert → live keys → test transactions → volume ramp gates).
- **P-2.** Any **minimum volume commitments** or penalties; pricing review cadence.
- **P-3.** References: two Malaysian marketplaces your size using splits + payouts in production, contactable?

## Part Q — Future needs (inform us of feasibility & timing)

- **Q-1.** Recurring/saved payment tokens (subscriptions, repeat purchase one-click) — token lifecycle, CIT/MIT rules, failed-recovery.
- **Q-2.** Multi-currency (SGD/USD) checkout readiness.
- **Q-3.** Instant/refund-speed options (`speed: optimum/instant` style) and their fees.
- **Q-4.** DuitNow Pay / DuitNow Online Banking rollout timing on your rails.
- **Q-5.** Planned: batch payouts, native Collect idempotency keys (CHIP), webhook auto-recovery improvements — anything on your public roadmap we should plan adapters around?

---

## Appendix 1 — Capability checklist grid (ask them to fill)

| # | Capability (our need) | Yes / No / Partial / Roadmap | Evidence (doc link / API ref) | Notes |
|---|---|---|---|---|
| 1 | FPX B2C + B2B buyer checkout | | | |
| 2 | DuitNow QR (+ DuitNow Pay) | | | |
| 3 | Cards 3DS2 local+foreign, Apple/Google Pay | | | |
| 4 | E-wallets: TnG, GrabPay, Boost, ShopeePay | | | |
| 5 | BNPL (Atome, SPayLater) | | | |
| 6 | Guest checkout with email only | | | |
| 7 | Hosted session with our reference echoed in webhook + S2S fetch | | | |
| 8 | Per-session expiry control (30 min) | | | |
| 9 | Signed webhooks (HMAC or RSA) with timestamp + event id | | | |
| 10 | Webhook retries ≥24h, no silent auto-disable (or re-enable path) | | | |
| 11 | Payment + order S2S evidence reads | | | |
| 12 | Actual per-payment fee in event/API | | | |
| 13 | Native splits: N destinations per single buyer charge + application fee | | | |
| 14 | Held/deferred transfers, release + reversal by API | | | |
| 15 | Partial release of holds | | | |
| 16 | Partial + full refunds incl. post-settlement | | | |
| 17 | Refund idempotency key (never double-refund) | | | |
| 18 | Refund status API + webhook | | | |
| 19 | MYR payouts to MY banks + TnG eWallet via API | | | |
| 20 | Payout status webhooks with our reference + fail reason | | | |
| 21 | Payout dedup key + batch or ≥100/5min creates | | | |
| 22 | Beneficiary bank-account name verification via API | | | |
| 23 | Balance (gross/net/available/reserved) + turnover APIs | | | |
| 24 | Settlement break-up per seller (for MODE A T7 mirror) | | | |
| 25 | Chargeback events + evidence API + fee schedule | | | |
| 26 | Full sandbox parity incl. splits/holds/payouts with fixtures | | | |
| 27 | Structured error catalogue + Retry-After on 429 | | | |
| 28 | Written per-method MDR + floors + SST treatment | | | |
| 29 | BNM registration reference provided | | | |
| 30 | API seller/sub-merchant onboarding (KYC) | | | |

## Appendix 2 — Known deal-breaker candidates (from our architecture review)

1. **No refund idempotency** (native key or documented duplicate protection) — our crashed-refund retry safety design collapses; late-payment refunds become manual-only.
2. **No post-settlement refund path** — the late-payment-after-expiry obligation (30-min window) *cannot* be fulfilled; money would be stranded with the PSP.
3. **No hold/release transfer control** — MODE A (`psp_split`) and MODE B (`delivery_gated`) settlement become impossible; only MODE C (platform-managed payouts) remains, which changes our custody/licensing posture.
4. **Webhook auto-disable without polling fallback** — mandatory polling endpoints become our only reliability floor (we design for this regardless, but both must not be weak).
5. **Payout leg sales-gated/undocumented** — seller withdrawals then need a second vendor or manual CSV operation; cost/ops burden must be priced in.
6. **No per-payment fee reporting at event time** — acceptable (statement T8 true-up) but doubles reconciliation ops; must be priced as a workaround, not hidden.
7. **Per-transaction floor fees that bind hard on small orders** (e.g., RM1 FPX floor ≈ 2% effective at RM50, worse at RM10 orders — our AOV band) — a genuine unit-economics problem for a low-AOV marketplace.
8. **Guest checkout OTP wall** not configurable — breaks guest buy flow.

## Appendix 3 — Platform technical references (for our engineering, not the PSP)

| Area | Where |
|---|---|
| PSP provider contract & Option B model | `src/lib/psp.ts` |
| Curlec (Razorpay-MY) adapter (implemented, dormant) | `src/lib/psp-adapters/curlec.ts` |
| Stripe MY scaffold | `src/lib/psp-adapters/stripe-my.ts` |
| Webhook processor (Stage A/B, claim-first, payout events) | `src/app/api/webhooks/payments/process.ts` |
| Payment claim-state whitelist | `src/lib/payment-claim-states.ts` |
| Checkout methods + PSP routing/availability | `src/lib/payment-methods.ts`, `src/lib/psp-availability.ts` |
| Settlement modes (A/B/C) + RM108 invariant | `src/lib/settlement-policy.ts` |
| Refund execution + late-payment obligations | `src/lib/psp-refund.ts`, `docs/late-payment-refund-runbook.md` |
| Refund money-movement core | `src/lib/refund-processing.ts` |
| Payout lifecycle state machine | `src/lib/payout-state.ts`, `Payout` model in `prisma/schema.prisma` |
| Ledger mirrors T1–T8 | `src/lib/ledger.ts` |
| Credential vault + fee schedule + gateway console | `src/lib/psp-credential-vault.ts`, `src/lib/psp-credential-fields.ts`, `src/app/api/admin/psp-fee-schedule/route.ts` |
| Vendor comparison research (Curlec vs CHIP, 2026-11-16) | `docs/psp-comparison-curlec-chip.md` |
| PSP sandbox test plan | `docs/psp/psp-sandbox-test-plan.md` |

---

*Prepared 2026-12-25 from a deep review of the NOMOFEE payment stack (psp.ts / process.ts / settlement-policy.ts / psp-refund.ts / payout pipeline / Prisma payment models / docs/psp-comparison-curlec-chip.md). Update Appendix 1 with the PSP's written answers before the follow-up call, and log any "Partial/Roadmap" items into the backlog as integration-risk line items.*
