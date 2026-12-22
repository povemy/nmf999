# NOMOFEE — Fulfilment Commitment, Missed-Fulfilment Protection & Payment-Release Policy

**Amendment to the Strict, Inspection-Gated Cancellation, Return & Refund Policy (analysis + specification; NOTHING implemented)**

| | |
|---|---|
| **Status** | **IMPLEMENTED 2026-12-12** — Phases 1–4 built and E2E-verified: the Order clocks + working-day calendar, the CAS-guarded seller transitions with the edge-H freeze, the §1 commitment dialog (exact owner copy, Q4), the C4b admin path (queue + courier-verification panel + resolve), the `fulfilment-watch` sweep + waiver console + alert-only watchdog, and the full Q1 money model (sentinel T1 holds, collection-confirmed release, release-into-refund) with `CommissionSetting.holdReleaseRule = "courier_collection"` LIVE in the sandbox. Phase 5 (real-PSP adapters) remains future/adapter-gated as specified. See `worklog.md` 2026-12-12 for the verification evidence |
| **Analysed** | 2026-12-12 |
| **Source prompt** | `upload/NOMOFEE-Cancel-Penalty.txt` (owner-supplied, §1–§9 reproduced in substance throughout this doc) |
| **Amends** | `docs/policy/returns-refunds-cancellations-policy.md` (the "existing policy spec") — the §7.1 edits were applied to that file on 2026-12-12, after the owner's Q1–Q5 answers |
| **Rule of engagement** | Policy review and architecture discussion only. No code, schema, settings or UI has been modified. *(Superseded 2026-12-12: the build session implemented this spec — this line is preserved for the record of the review phase.)* |

---

## 1. Understanding — the proposed business model, restated in plain English

The owner proposes four connected mechanisms:

1. **The Processing click becomes a formal commitment.** Today, "Mark fulfilled" is a bare status update (`paid → processing`). Under the proposal it stays exactly where it is (the buyer loses instant-cancel when the seller starts packing — the existing lock is kept), but the seller must first see and accept a confirmation dialog: by proceeding they commit to handing the parcel to the courier **within one working day**, and repeated failure affects their standing. The dialog deliberately does **not** mention that the buyer loses the instant-cancel privilege (owner instruction — see §3 for my opinion).

2. **Fulfilment means courier collection — nothing else.** Generating a label, typing a tracking number, or clicking Shipped counts for nothing. Only a **verifiable courier collection event** ("the courier has physically taken the parcel") counts as fulfilment. NOMOFEE records whether each seller meets the commitment, and repeated lateness climbs a penalty ladder (warnings → standing penalties → listing restrictions → suspension).

3. **Buyers are never stuck waiting.** If the seller stalls — whether they clicked Processing and never handed the parcel over (Scenario A), or never acknowledged the order at all (Scenario B) — the platform automatically surfaces a **Cancel Order** button on the buyer's order page. The owner's worked example: **Monday payment → Thursday button**, i.e. one working day of seller commitment plus two days of monitoring grace, with the whole countdown **anchored to the payment date** so a seller can never extend it by acting late. When the buyer clicks it, the request goes **straight to an admin queue — no seller approval** — and an admin verifies the courier collection status and processes the cancellation + refund through the **existing** approved-refund process. **No money moves merely because the button appeared or the buyer clicked it.** After the deadline expires, the seller cannot re-arm the lock via any status change, including direct API calls.

4. **The seller's money is withheld until the parcel is physically collected.** When the buyer pays, the PSP has the money, the seller's payable is recorded but **not withdrawable**. When the courier integration sends a genuine collection confirmation, NOMOFEE releases the seller's payable. Processing, Shipped clicks, labels and manual tracking entries never release money. The owner explicitly does NOT want NOMOFEE to custody buyer money in its own bank account — the withholding must live in a proper licensed-PSP marketplace arrangement, and wants an honest investigation of whether our PSP architecture can do this at all.

These four mechanisms interlock: the commitment clock (2) drives the penalty ladder, the protection clock (3) is anchored to payment and immune to seller behaviour, and the release rule (4) is keyed to the same collection event that defines fulfilment (2). The existing return/refund policy (post-delivery evidence, inspection, fee bearing, 48h review cron, frozen invariants) must survive untouched.

---

## 2. Existing system audit — what can be reused, modified, or must be created

Everything below was verified against the code on 2026-12-12.

### 2.1 Reusable as-is (verified)

| Capability | Anchor |
|---|---|
| **Genuine courier collection signal exists** — `POST /api/shipping/webhook/[provider]` accepts `PICKED_UP` with HMAC-SHA256 signature over `awb.status.ts`, ±10-min replay window, fail-closed in production without `SHIPPING_WEBHOOK_SECRET` (F-05). Writes `ShipmentEvent` + advances `Shipment.status`, and the sandbox mock courier advances the same machine (`syncTracking`/`tickShipments`, 45 s lazy cadence) — both are "the courier integration" | `src/app/api/shipping/webhook/[provider]/route.ts`, `src/lib/shipping.ts` |
| **A payout hold already exists.** T1 (`postOrderPaid`) credits the seller PAYABLE with `availableAt = paidAt + holdDays` (`Seller.holdDaysOverride ?? CommissionSetting.payoutHoldDays`, clamped 0–60). Credits with `availableAt > now` are **pending**; payout authorization (`INSUFFICIENT_BALANCE`) checks `walletTruth.availableMinor` = matured credits − debits | `src/lib/ledger.ts` (T1, `walletTruth`), `src/app/api/webhooks/payments/process.ts` (both T1 sites) |
| **Seller-facing pending-release schedule already exists** ("grace-period release schedule" page listing held T1 credits with release dates) | `src/app/api/store/pending-releases/route.ts` |
| **The release-rule concept is already stored but NOT implemented** — `CommissionSetting.holdReleaseRule` (`"days_after_paid" \| "days_after_delivered"`, default `days_after_paid`); `seller-terms.ts` documents "stored but NOT implemented — display copy must say 'after payment'" | `prisma/schema.prisma` L99–100, `src/lib/seller-terms.ts`, `src/lib/commission.ts` |
| **Order-lifecycle timestamps needed for every clock**: `paidAt`, `fulfilledAt`, `shippedAt`, `deliveredAt`, `receivedAt` all exist and are written atomically through `transitionOrder` history rows | `prisma/schema.prisma` (Order), `src/lib/api.ts` |
| **Admin-gated money movement** — the only refund money-mover is `/api/admin/refunds/[id]/process` (T5, wallet sufficiency, cumulative caps); the admin mediation surface (`disputes.manage`) exists | admin refund + returns/disputes routes |
| **Suspension rails exist** — `Seller.status` supports `suspended`/`terminated`; `requireActiveSellerStore` blocks **all** store operations with 403. KYC queue exists (`Seller.kycStatus` + admin `kyc-queue`) | `src/lib/auth.ts`, `src/app/api/admin/kyc-queue` |
| **PSP architecture is a designed split model** — ledger header: "the platform does NOT custody buyer funds; SELLER:*:PAYABLE balances MIRROR the PSP's per-seller sub-balances". Four PSP candidates documented: `mock` (live sandbox rails), `stripe_my` (Connect — destination charges, commission via `application_fee`), `curlec` (split settlements), `ipay88` — the latter three `awaitingAdapter: true` | `src/lib/psp.ts` (PSP_SPLIT_CANDIDATES), `src/lib/psp-refund.ts` ("only the sandbox mock adapter exists today") |
| **Immutable, typed order-status writers only** — seller surface exposes exactly `fulfill` (`paid→processing`), `ship` (platform-booked or manual; `assertShippable` allows `paid|processing`), `deliver`; there is no generic set-status endpoint to harden beyond these three routes | `src/app/api/store/orders/[id]/*` |

### 2.2 Exists but must be modified

| What | Why | Where |
|---|---|---|
| `fulfill` route | Add the eligibility/freeze guards (§5) and stamp the commitment deadline. Route shape stays | `src/app/api/store/orders/[id]/fulfill/route.ts` |
| `ship` route (both modes) | Same guards; manual mode must record the commitment clock when Processing was skipped | `.../ship/route.ts` |
| `deliver` route + `fastForwardDelivery` | **Loophole D:** the seller can mark a platform-booked order delivered and `fastForwardDelivery` **synthesizes** a full `PICKED_UP → … → DELIVERED` event chain with a mock POD photo. Today those synthetic events are indistinguishable from genuine ones | `.../deliver/route.ts`, `src/lib/shipping.ts` |
| Courier webhook + mock sync | Become the **only** writers of a new `Order.collectedAt` (source-gated); add `ShipmentEvent.source` so synthetic backfills are distinguishable forever | webhook route, `shipping.ts` |
| `pending-releases` view + Wallet UI | Under event-based release some rows hold a sentinel date — display "Awaiting shipment confirmation" instead of a date | `src/app/api/store/pending-releases/route.ts`, wallet components |
| Admin after-sales console | New "Cancellations" tab (the Admin Cancellation Queue) with the courier-verification panel | `src/components/admin/after-sales.tsx` |
| Seller orders UI | The §1 confirmation dialog on "Mark fulfilled"; deadline chips; "awaiting collection" state. **Note: no dialog exists today — the button fires immediately** | `src/components/seller/orders.tsx` |
| Payment webhook T1 call-sites | Pass a sentinel `holdUntil` when the release rule is event-based (§6) | `src/app/api/webhooks/payments/process.ts` |
| `psp-availability` helper (planned in the existing spec) | Refine the interlock predicate to "refund-capable adapter live", not merely "provider ON" (§7.3) | `src/lib/psp-availability.ts` (to be created by the existing spec) |
| Expiry-scheduler job list | One new rail `fulfilment-watch` (records performance events only — never touches `ReturnRequest`/`Refund`, honouring the frozen invariant) | `mini-services/expiry-scheduler/index.ts` |

### 2.3 Must be created (no rails exist today)

1. **`Order.collectedAt`, `Order.payoutReleasedAt`, `Order.fulfilmentDueAt`, `Order.cancelEligibleAt`** (+ optional `acknowledgementDueAt`) — new immutable-once-written timestamps; the anti-manipulation anchors.
2. **`ShipmentEvent.source`** (`courier_webhook | courier_sync | seller_backfill`).
3. **`SellerPerformanceEvent`** — the entire seller-consequence subsystem (no score/violation/penalty model exists anywhere in the schema — verified: no `performance|violation|penalt|score` models; `Store.status` is lifecycle, not standing).
4. **The Admin Cancellation Queue** — new request state `admin_review` for cancel-type requests + admin resolve actions (§5.4).
5. **`src/lib/fulfilment-policy.ts`** — working-day calendar (Mon–Fri minus a settings-managed holiday list), all deadline math, the eligibility predicate. Single source of truth, imported by every route (the `returns-policy.ts` pattern from the existing spec).
6. **`src/lib/collection-release.ts`** — `confirmCourierCollection()`, `releasePayoutHold()`, `releaseHoldIntoRefund()`; the only writers of the new timestamps/hold state.
7. **Release rule `"courier_collection"`** on `CommissionSetting.holdReleaseRule` + its ledger mechanics (§6.3).
8. **Non-delivery watchdog** (Phase 2, edge J mitigation) — alerts on shipped orders stuck without DELIVERED.

---

## 3. Independent opinion — where I agree, where I push back

**What I agree with, and why it is genuinely good design:**

1. **Collection-anchored release fixes a real flaw in the current model.** Today the seller's money matures on a flat calendar hold from payment — a seller who never ships still gets paid when the clock runs out. Anchoring release (and therefore the *refund source*) to the collection event means: **a stalled order can always be refunded from the held money, with no clawback from the seller's wallet and no shortfall risk.** That eliminates the `INSUFFICIENT_WALLET` refusal exactly where buyers feel it most. This is the single strongest part of the proposal — it improves on the existing policy instead of conflicting with it.
2. **Keeping the admin gate on missed-fulfilment refunds** is correct, and consistent with the existing policy's own audit (F1: "do not auto-refund a parcel that may already be handed over"). A `processing` order may be half-packed at the seller's door; only a human looking at the courier evidence should release that refund.
3. **The payment-anchored countdown is the right anti-gaming design.** Computing `cancelEligibleAt` once from `paidAt` and storing it immutably means no seller action can ever move it — the cleanest possible answer to "ensure this cannot be manipulated."

**Where I push back — five points:**

1. **"1 working day" measured to *courier collection* is the tightest possible reading, and the courier is partly outside the seller's control.** The seller controls being packed and ready; the truck's schedule they do not. The owner's own design already contains the remedy: the **+48h grace before the buyer's button appears**. My recommendation: keep the 1-working-day deadline as the public commitment (it is honest and competitive), but key the **penalty ladder** to the same Thursday moment as the buyer protection (deadline + grace), so seller consequences and buyer rights move in lockstep and courier-pickup variance is absorbed. Penalising a seller whose parcel is genuinely collected 26 hours late, while their buyer never lost protection, is the kind of strictness that reads as unfair and burns seller trust. (Owner decision Q2 — recorded 2026-12-12: the synchronized version.)
2. **I recommend dropping "reduced daily order capacity" from the ladder.** NOMOFEE has no daily-order-cap concept anywhere; inventing a cap purely in order to punish sellers adds a new subsystem, and capping a seller's accepted orders *hurts buyers* (fewer accepted orders, slower fulfilment). Listing/ranking demotion, moderation reinstatement and suspension have real rails and real teeth. (Owner decision folded into Q5-veto list.)
3. **The §1 dialog omits a material consequence.** I understand the instruction and I am not restoring the forbidden sentence. But NOMOFEE's own honesty rule (F-16 lineage: *copy may only claim what code enforces*) cuts both ways — a commitment dialog that quietly locks the buyer out of instant-cancel is a soft dark pattern that consumer-protection review (CPA unfair-terms lens, §8 legal notes of the existing policy) would notice. My compromise: one neutral line — *"This order continues under the platform's standard cancellation policy."* — factual, non-alarming, no surprise. Also a sequencing fact: the dialog's "may affect your Store Performance Score" line can only ship **with** (not before) the performance subsystem, or it violates the same honesty rule (nothing would enforce it yet). (Q4 decided 2026-12-12: the owner declined the added line — the dialog ships exactly as written; my dissent stays on record here.)
4. **Scenario B is already fully covered by the existing policy — the Thursday rule for it is redundant, and I recommend saying so plainly.** A never-processed order stays `paid`+unpacked: the existing spec's C1 instant self-cancel (with auto-refund behind the PSP interlock) is available from the moment of payment — the buyer never needs to wait until Thursday. What Scenario B *actually* adds is the **seller-side consequence** (order-not-acknowledged performance event) and a buyer-facing nudge. The new admin path (§5) only bites on orders where the C1 gate is closed, i.e. after the seller clicks Processing (or books a shipment). This is the cleanest merge of the two documents and I have designed §5 around it (Q3, 2026-12-12: re-explained to the owner in plain words and applied as recommended — see §9).
5. **Collection-release leaves transit risk with the buyer (edge J), and I will not paper over it.** Once the courier collects, the seller is paid. If the parcel is then lost, the buyer has paid, the seller is paid, and no goods arrive — the post-delivery return policy never triggers because delivery never happens. My mitigation package: a non-delivery watchdog (Phase 2), admin mediation with the existing refund chain, courier claims for platform-booked shipments, and the `RETURNED` courier status opening the refund path cleanly. The alternative anchors — release at delivery, or split release (e.g. 70% collection / 30% delivery) — are strictly safer for buyers but slower for sellers. I recommend the owner's collection anchor **with** the watchdog, but this is a genuine business trade-off and it is owner decision Q1.

**Owner decision (2026-12-12):** collection anchor + watchdog package — **no split, no staged release, ever.** The owner also set the transit-risk allocation on record: *"This is the courier/logistic risk, they should bear the cost/insurance/claim if lost during delivery. This is something we can't control. Whatever happen, we will just follow the legal way. Both Buyer & Seller side are guaranteed."* Codified: (a) the buyer is made whole first, through the existing refund chain (T5 from the released payout, sufficiency guard as today — edge L); (b) the seller — already paid at collection — recovers through the courier's claims process, with NOMOFEE supplying the evidence (signed collection record, full tracking history, `ShipmentEvent.source`-gated milestones); (c) the platform never absorbs a courier-caused loss and follows the legal claim route whatever the outcome — if a claim is ultimately denied, the loss stays where the legal process leaves it. The honest residual, once, for the record: "both sides guaranteed" means the buyer is guaranteed by platform machinery, the seller by the legal claim route — not by platform money.

---

## 4. Recommended final policy (normative)

### 4.0 Definitions

- **Working day** = Mon–Fri in Asia/Kuala_Lumpur, minus a platform-managed holiday list (settings `ops.holiday_dates`; default seed = the fixed nationwide holidays only; state holidays excluded in Phase 1 with copy saying "national holidays"). `WD+1(t)`: if `t` falls on a non-working day, roll to the next working day at the same time; then advance to the next working day at that same time. (Sat 10:00 → Tue 10:00; Fri 16:00 → Mon 16:00; Mon 10:00 → Tue 10:00.)
- **Collection confirmed** = `Order.collectedAt` set. Written **only** by `confirmCourierCollection()` invoked from (a) the HMAC-verified courier webhook on `PICKED_UP`, or (b) the sandbox mock courier sync. `fastForwardDelivery` backfills and all seller-attested states are excluded by code path and by `ShipmentEvent.source`.
- **Grace** = 48 calendar hours. Calendar by design: it exists to absorb courier-notification latency (edge E), and webhooks do not respect working days. The working-day calendar applies only to the seller's commitment.

### 4.1 Clocks (all stored immutable-once-written on the Order)

| Field | Set at | Value | Purpose |
|---|---|---|---|
| `cancelEligibleAt` | payment confirmation (`paidAt` write) | `WD+1(paidAt) + 48h` | Buyer protection eligibility. **Anchored to payment — immune to every seller action.** Mon 10:00 payment → Thu 10:00. Fri 18:00 → Wed 18:00 |
| `fulfilmentDueAt` | first of `fulfilledAt` / `shippedAt` | `WD+1(min(fulfilledAt, shippedAt))` | The seller's public commitment (the §1 dialog's "1 Working Day"). `min` closes the skip-Processing loophole (`assertShippable` allows shipping straight from `paid`) |
| `acknowledgementDueAt` | payment | `WD+1(paidAt)` | Soft clock for never-acknowledged orders (no commitment was made; a softer violation) |
| `collectedAt` | collection event | event time | The fulfilment evidence; the release trigger |
| `payoutReleasedAt` | release writer | event anchor time | Money release marker (§6) |

### 4.2 Buyer-side rules

1. While `paid` + unpacked (no `fulfilledAt`, no booking, no tracking): **existing C1 instant self-cancel** applies unchanged (auto-refund behind the kill-switch + PSP interlock; refund source = held money via `releaseHoldIntoRefund` — the 409 wallet-shortfall fallback survives only for legacy/released orders, 2026-12-12 amendment) — Scenario B needs no new button; the order page surfaces a nudge when `now > acknowledgementDueAt` with no seller action ("This seller hasn't started your order — you can cancel for a full refund").
2. After the seller acts (`processing`/`shipped`), before `cancelEligibleAt`: the existing **C4a seller-review** cancellation request (unchanged from the existing spec, including the F1 fix — approve only from `processing`).
3. From `cancelEligibleAt` while collection is unconfirmed (`collectedAt IS NULL`, status ∈ {paid, processing, shipped}): **C4b admin path** — the platform surfaces the Cancel Order button ("Order delayed — cancel for a refund"). The request enters the **Admin Cancellation Queue** as `ReturnRequest {type:"cancel", status:"admin_review"}`. No seller approval. **No automatic refund at any point** — an admin verifies the courier collection status and resolves.
4. Eligibility never lapses and cannot be re-armed: it is a pure function of stored timestamps; no seller action can reset `cancelEligibleAt` or fabricate `collectedAt`. While a request sits in `admin_review`, `fulfill`/`ship`/`deliver` all reject with 409 `CANCELLATION_UNDER_REVIEW` (the freeze, edge H).
5. Post-delivery: the existing return policy applies unchanged (evidence, window, inspection, fee bearing).

### 4.3 Admin-side rules (the C4b resolution flow)

1. Queue: Admin → After-sales → **Cancellations** tab: every cancel-type request in `admin_review`, with the courier-verification panel (shipment events with `source`, `lastSyncedAt`, integration health, the order's `cancelEligibleAt` vs collection status).
2. Admin resolves with exactly two outcomes:
   - **Cancel & refund** — one confirmed action: order → `cancelled` (actor `admin:{email}`, history note), restock + voucher restore (existing release semantics), `Refund` filed by system (`requestedBy:"admin"`), auto-approved, then processed through the **existing** admin process route — the money move stays exactly where it is today, nowhere else. If the order's payout hold is still unreleased: the **release-into-refund** pre-step runs (§6.4) — the refund draws from held money, never from the seller's other funds.
   - **Reject** — reason required (≥ 4 chars, existing rule); the buyer is informed and pointed at the return flow on delivery.
3. The admin may also pause (no action) — the request simply waits; the freeze guard keeps the order static.

### 4.4 Seller-side rules (the commitment + consequences)

1. **The dialog (§1 of the prompt)** — copy **exactly as the owner wrote it** (Q4 decided 2026-12-12: the recommended neutral line was declined; no additions, no omissions), plus the fulfilment deadline value rendered from settings. Ships **with** the performance subsystem or not at all (honesty rule).
2. **Violation taxonomy** (recorded by the `fulfilment-watch` sweep, all idempotent via unique `(orderId, type)`):
   - `order_not_acknowledged` — `now > acknowledgementDueAt`, no `fulfilledAt`, no booking. Soft.
   - `late_collection` — collection unconfirmed at the ladder clock (**Q2 decided 2026-12-12: `fulfilmentDueAt + 48h`**, synchronized with the exact moment the buyer's cancel button appears), or confirmed later than it (`delayMinutes` recorded).
   - `missed_fulfilment_protection` — an admin-path request was created (the protection actually engaged).
   - `false_shipment_claim` — admin-adjudicated only (never auto): seller attested shipped/delivered without genuine collection evidence.
3. **Evidence waiver** (the prompt's "genuine courier problems" clause): a violation row carries `evidenceJson`; admin may **waive** with a required reason; waived events never count toward the ladder. A courier-integration outage auto-waives collection violations inside the outage window + 24h.
4. **Penalty ladder** (Phase 1 = record + notify + admin-waive only; Phase 2 = automated enforcement after data accumulates):
   - 1 event / 30d → warning notification;
   - 2–3 / 30d → standing penalty (search-ranking demotion — `ranking.weights` is reserved and waiting for exactly this);
   - 4–5 / 30d → moderation reinstated for new listings (reuses `moderation.first_n` machinery);
   - 6+ / 30d or a pattern of non-acknowledgement → suspension recommendation to admin (never automatic; `Seller.status="suspended"` enforcement already 403-blocks all store ops).
   - **Dropped from the prompt's list: "reduced daily order capacity"** (§3.2). Listing restrictions = the moderation reinstatement above; temporary suspension = the existing rails.

### 4.5 Platform-side invariants (new, added to the existing frozen list)

1. `collectedAt` has exactly two writers (webhook, mock-sync) — source-gated forever.
2. `availableAt` on a posted T1 credit line has exactly one mutator (`releasePayoutHold` / `releaseHoldIntoRefund`), only ever **sentinel → event time** (monotone-earlier-only), fully logged. No other ledger line may ever be mutated.
3. No automation may refund money. Button availability, request creation, sweeps and crons never move money; only the admin process route (and the existing C3 chain for unpacked `paid` cancels) may, behind the interlock.
   *(Owner decision 2026-12-21 — the auto-cancel exception, deliberately documented:* the no-fulfilment auto-cancel rail (`/api/cron/auto-cancel`, 14th scheduler rail) force-cancels paid orders with zero fulfilment progress past the buyer-protection deadline + `fulfilment.auto_cancel_extra_days` buffer (default 2 days, industry ship-by enforcement à la Shopee/Lazada/Amazon) and refunds the buyer IN FULL **by calling the existing C3 chain verbatim** — no new money code, the same CAS claim, the same kill-switch (`orders.self_cancel_auto_refund`), the same PSP interlock, the same degraded-to-admin semantics. The rail never writes `ReturnRequest` rows; the window closes at genuine shipment/courier collection, open requests/refunds/disputes exclude the order, and legacy pre-clock orders get their deadline computed from `paidAt` so no unfulfilled paid order survives forever. See §5.5.)*
4. The `fulfilment-watch` cron writes `SellerPerformanceEvent` rows only — never `ReturnRequest`/`Refund` rows (the existing frozen invariant stands; the admin queue filters open cancel requests by evaluating the eligibility predicate **at read time**).
5. All existing frozen items stay frozen: 48h review moderation cron, unpaid expiry sweep, 14d auto-receipt / 30d rating windows, late-payment reconciliation.

---

## 5. Automation design (what NOMOFEE monitors, and when it acts)

### 5.1 The `/cancel` endpoint routing (merges with the existing spec's C2)

```
buyer clicks Cancel (single endpoint, server-decided path):
  status = payment_pending → 409 "awaiting payment"                     (existing)
  C1 gate passes (paid + unpacked)          → instant cancel + C3 chain  (existing spec, unchanged)
  C1 gate fails, NOT eligible for admin path → C4a seller-review request (existing spec, unchanged)
  eligibleForAdminCancel(now)               → C4b: ReturnRequest{type:"cancel"} → admin_review
      eligibleForAdminCancel = now ≥ cancelEligibleAt
                             AND collectedAt IS NULL
                             AND status ∈ {paid, processing, shipped}
                             AND no open admin-path request
```

Open C4a requests created before eligibility: the admin queue **also lists** any open cancel request whose order has since become eligible (read-time evaluation, no cron write) — the earlier request graduates into the queue view without a status rewrite.

### 5.2 The sweep (`fulfilment-watch`, new rail in the existing scheduler)

Per tick (internally throttled to ~5 min): (1) record `order_not_acknowledged`; (2) record `late_collection` (with `delayMinutes` when collection arrives late); (3) heartbeat the courier integration and auto-waive inside outages (+24h); (4) nothing else. It never transitions orders, never touches requests, never moves money.

### 5.3 The release automation

On a genuine collection event: match AWB → Shipment → Order (the webhook already does this lookup), stamp `collectedAt`, then `releasePayoutHold(orderId, {anchorAt: collectedAt})` (§6). On DELIVERED-by-courier / buyer receive / 14d auto-receipt: the same release writer runs with the fallback anchor if the hold is still sentinel (§6.3) — the auto-receipt sweep is the guaranteed backstop, so no seller can stall their own payout past delivery confirmation, and no money is released on seller-only attestations.

### 5.4 Courier communication

The webhook is push-based with HMAC + replay protection (F-05) — this is already "authenticated notification" as the prompt demands. The reverse direction (NOMOFEE → courier: void a booking on cancellation) is Phase 2 with the real courier integration; in sandbox, cancellation marks the platform shipment terminal with a note.

### 5.5 The Q1 package in plain words (owner request, 2026-12-12)

**The release rule — the owner's design, confirmed; no split.** When the buyer pays, the seller's share is parked and cannot be withdrawn; the wallet shows "Awaiting shipment confirmation" instead of a date. The single event that unparks it — in full, never in parts — is the courier physically taking the parcel, proved by the courier's own signed notification. Nothing the seller clicks (Processing, Shipped, labels, manual tracking entries) moves money, ever. If the seller never hands the parcel over, the money simply stays parked, and a refund returns the parked money to the buyer; the seller's other funds are never touched. There is no 70/30, no instalments, no partial release at any point.

**The watchdog — the package that comes with it.** A small background job whose only job is to notice parcels that stop moving. Every few minutes, for each order the courier has collected but that has not reached DELIVERED, it asks the courier's data one question: is this parcel progressing? —

- progressing normally → do nothing, say nothing;
- no progress for N days, or the courier reports the parcel lost or returned-to-sender → raise an admin alert. **The watchdog only alerts** — it never writes requests, never cancels, never moves money (the frozen invariants stand).

From the alert a human path takes over: the buyer's order page offers a "parcel delayed — get help" entry, which opens a mediation case; an admin reviews the courier's records and resolves it; any refund is processed through the existing admin-gated refund chain. The platform never auto-refunds. *(Specification note, added 2026-12-12 — the edge-J coherence fix: this buyer entry point is required. A parcel lost in transit never reaches `delivered`, so without it the post-delivery return policy would have no door to knock on for exactly the case edge J exists for. The request is human-created — buyer affordance or admin-filed — keeping the frozen "no cron writes ReturnRequest/Refund" invariant intact; see the returns spec §5.3 watchdog exception.)*

**Who pays for a lost parcel — the owner's allocation.** The courier does; that is what carriage liability and their insurance are for. The buyer is made whole first through the existing refund chain; the seller — already paid at collection — recovers through the courier's claims process, with NOMOFEE handing over the evidence (signed collection record, full tracking history). The platform does not control the courier, does not absorb the loss, and follows the legal claim route whatever the outcome — if a claim is ultimately denied, the loss stays where the legal process leaves it.

### 5.6 The auto-cancel rail (owner decision, 2026-12-21 — §4.5 exception, edge-B closure)

**The gap, honestly stated.** The buyer-first design left one hole the financial-integrity watchdog kept flagging (`HOLD_RELEASE_UNJUSTIFIED`): a paid order the seller NEVER fulfils and the buyer NEVER cancels sits in `processing` forever. Its seller-share hold (legacy time-based lines) silently matures into withdrawable money with zero fulfilment — the seller can withdraw payment for goods never shipped. No industry marketplace allows this.

**The rule (Shopee/Lazada/Amazon ship-by enforcement, adapted to our own clocks).** When a paid order shows zero fulfilment progress past `cancelEligibleAt` (the buyer's own cancel deadline, stamped write-once at payment = WD+N(paidAt) + grace) **+ `fulfilment.auto_cancel_extra_days` buffer (default 2 days, clamp 0-7)** — roughly 4-6 calendar days total with defaults — the platform force-cancels the order and refunds the buyer IN FULL. The buyer always gets the first window; the system is the backstop, never the aggressor.

**Zero fulfilment progress means ALL of:** status still `paid`/`processing` (never `shipped`), no tracking number, no shipment in a booked/in-transit state, `collectedAt` null (courier never took it). The window closes at genuine handover — the industry "first scan" rule — enforced both in the candidate filter AND inside the chain's CAS claim under the row lock, so a last-second handover serializes safely.

**The money path is NOT new code.** The rail calls the existing C3 chain verbatim (`lib/cancel-refund-chain.ts`): CAS claim → history row → restock + InventoryLog → voucher restore → Refund auto-approved → auto-PROCESS through `processRefundCore` (ledger T5 + reversals + PaymentIntent flip) behind the SAME kill-switch (`orders.self_cancel_auto_refund`) and the SAME PSP interlock. Degradation semantics are the chain's own: kill-switch/interlock/wallet-shortfall → the cancel stands, the refund waits in the admin queue.

**Anti-exploit / anti-gap rules (all enforced):**
1. Genuine shipment or courier collection closes the window (first-scan rule) — CAS-serialized races.
2. Packed-but-never-shipped orders ARE cancellable — packing alone is not fulfilment.
3. Legacy pre-clock orders (2026-12-12 build) get their deadline computed from `paidAt` with the same working-day math — no unfulfilled paid order survives forever.
4. Orders with an open ReturnRequest (any type) or open Refund are excluded — the human queues own them.
5. Disputed orders are excluded (mirrors the settlement-maturity rail).
6. Idempotent by construction: candidate filter + CAS claim + ledger dedupKey — a re-run is a no-op.
7. Seller accountability: a `missed_fulfilment_protection` demerit is recorded per cancelled order (unique with the fulfilment-watch sweep's own event on the same order).
8. Bounded batch (20/tick) + 60s self-throttle — the rail can never monopolise the DB pool.

**Special remark recorded on every auto-cancel** (OrderStatusHistory + Refund.reason + ActivityLog meta, marker `[AUTO_CANCEL_NO_FULFILMENT]`): the seller did not fulfil within the protection window (deadline + buffer); full refund issued automatically. Buyers and sellers are notified; the setting `cron.auto_cancel.last` records each tick's outcome for operator observability; the whole rail is one kill-switch (`fulfilment.auto_cancel_enabled`, default ON) away from being stood down.

---

## 6. Payment architecture — withholding and release

### 6.1 Business language first

When a buyer pays, the PSP holds the money. NOMOFEE records the seller's share as a **pending payable that cannot be withdrawn**. When the courier integration confirms collection, NOMOFEE sends an authenticated release instruction; the PSP moves the seller's share to the seller's balance, and the seller withdraws per the PSP's normal payout schedule. Nothing before collection releases anything — not Processing, not Shipped, not labels, not tracking entries. Refunds while the money is still held simply return the held money to the buyer; the seller's balance is never touched.

### 6.2 Honest capability assessment (as demanded: "do not assume — verify")

- **Today, in this sandbox: no real PSP executes anything.** Only the `mock` provider has live rails; `stripe_my`, `curlec`, `ipay88` are all `awaitingAdapter: true`. The ledger is the system of record and **already models** the target shape: the Option-B note states the platform does not custody buyer funds and PAYABLE balances mirror PSP per-seller sub-balances. The withholding the owner wants is, in the sandbox, precisely the `availableAt` hold — which exists, but is **time-based from payment**, not event-based.
- **Can the existing PSP architecture support this when real PSPs land? Yes — this is the destination-charge model, and it is what the candidates are documented for.** Stripe Connect: the charge lands on the platform account; the transfer to the seller's connected account is a separate, delayed instruction — hold-then-release is native. Commission rides `application_fee` at payment time. Curlec advertises split settlements; iPay88 marketplace — same class. **What does not exist and must be built with each adapter: (a) refund execution pre-transfer** (refunding an untransferred charge must never require the seller's consent or funds — the PSP supports it; our wiring does not), **(b) the transfer/release API call on our instruction**, (c) KYC onboarding wiring (the queue exists), (d) settlement reconciliation (the model exists).
- **Split payments vs delayed settlement:** per-order split-at-payment is the wrong instrument — it releases to the seller immediately. **Delayed settlement / delayed transfer is the correct arrangement** and is what I recommend requiring from any PSP we sign.
- **Refunds while funds are pending with the PSP:** pre-transfer refunds are plain charge refunds — they touch no seller balance. Post-transfer refunds claw back from the seller (existing T5 + wallet sufficiency). Our ledger design (§6.4) mirrors this exactly.
- **Malaysian regulatory shape:** holding buyer money pending release is merchant-acquiring / payment-service activity under BNM licensing (Financial Services Act 2013 framework). The owner's instinct is correct and is already codified in the platform's own Option-B note: **NOMOFEE must not custody buyer funds in its own bank account; the licensed PSP holds; NOMOFEE instructs.** The platform's own bank account receives only its commission share and settlement flows. In sandbox, the ledger mirrors the split model, which keeps the rehearsal honest.

### 6.3 The release mechanism (technical recommendation)

**Recommended: R2 — event-based `availableAt` on the existing T1 line.**

1. `CommissionSetting.holdReleaseRule` gains the value `"courier_collection"` (alongside the stored, still-unimplemented `"days_after_delivered"` — which this machinery finally implements, anchor = `deliveredAt ?? receivedAt`; `"days_after_paid"` stays today's behaviour).
2. When the rule is event-based, the payment webhook posts T1 with `holdUntil = HOLD_AWAITING_EVENT` (sentinel `2999-12-31`). The seller's Wallet and the pending-releases page show these rows as **"Awaiting shipment confirmation"** instead of a date.
3. `releasePayoutHold(orderId, {anchorAt, reason})` — the **only** mutator of that line's `availableAt`: guarded to fire only while the line is sentinel; sets `availableAt = anchorAt`; stamps `Order.payoutReleasedAt` + reason; writes an Activity log + OrderStatusHistory note. Idempotent by construction (a second call finds the line non-sentinel and no-ops). Release anchors in order: `collectedAt` → genuine `deliveredAt` (webhook/mock only) → `receivedAt` (buyer tap or 14d auto-receipt — the backstop that guarantees no hold outlives the delivery lifecycle).
4. Refund interplay — `releaseHoldIntoRefund(orderId)`: when the refund processor (admin process route, or the C3 chain) starts on an order whose line is still sentinel, the hold is released **into the refund** (`reason:"refund"`). The T5 debit then nets against the just-matured credit inside the same wallet: **the seller's other funds are never touched, and the refund cannot fail for wallet shortfall.** This is the concrete financial-safety improvement over the current model (§3.1).
5. Migration/compat: orders paid before the rule changed keep their already-computed `availableAt`; the rule applies to new T1 postings only. Mixed rows in pending-releases (dated + "awaiting shipment") are expected and explained by copy.
6. Purity note: this is the one deliberate exception to ledger-line immutability — monotone-earlier-only, single mutator, fully logged. The fully append-only alternative (R3: a `PLATFORM:SETTLEMENT_HELD` clearing account with a release transaction) is the documented upgrade path if the owner wants strict immutability; it costs a new account, statement changes and a different wallet display (money absent from the wallet until release). I recommend R2 on migration-surface grounds; R3 becomes the natural shape when real PSP adapters land and releases are driven by PSP events.

### 6.4 Money-movement matrix (all cases)

| Situation | Refund source | Seller wallet impact |
|---|---|---|
| Cancel/refund pre-release (hold sentinel) | Held money (release-into-refund) | none — shortfall impossible |
| Cancel/refund after release or after time-maturity | Existing T5 clawback from wallet | existing sufficiency guard; admin sees the warning before processing |
| Normal release (collection confirmed) | n/a — seller paid out per PSP schedule | pending → available |

---

## 7. Risks & protection

### 7.1 Interaction with the existing policy (the "don't break it" audit)

The existing spec is amended in exactly four places (**applied to that file on 2026-12-12**, after the owner's Q1–Q5 answers):

1. **§5.1 C4 splits into C4a/C4b** (C4a = the existing seller-review request, unchanged including the F1 fix; C4b = the admin path above, new state `admin_review`, admin-only resolution, refund only via the existing admin process route).
2. **§5.1 C3's wallet-shortfall fallback is superseded for orders under the new money model**: pre-release cancellations refund from held money (release-into-refund); the 409 `CANNOT_AUTO_REFUND` fallback survives only for legacy/released orders.
3. **PSP interlock: still necessary — unchanged conclusion.** The interlock suspends auto-refunds because *marketplace PSP refund execution does not exist yet*; the new payment model changes **where refund money comes from** (held, not the seller wallet) but not the **execution gap**. Refinement: once refund-capable adapters exist, the interlock's satisfying condition becomes "refund-capable adapter live and healthy", not merely "provider ON" — fail-closed stays. No safeguard is removed; one becomes mostly moot for pre-release cancels (by design, not by deletion).
4. **§5.8 copy updates** (PDP/checkout/policy lines gain the fulfilment-protection sentence; the §1 dialog ships with the performance subsystem).

Everything else in the existing policy survives untouched: post-delivery evidence gates, the 7-day window, fee bearing, the two-track money design, all frozen invariants.

### 7.2 Risk register

| Risk | Class | Mitigation |
|---|---|---|
| Seller fake-ships to escape the admin path (edge D) | seller abuse | Eligibility includes `shipped` with `collectedAt IS NULL`; `collectedAt` source-gating; freeze guard during `admin_review`; manual-mode orders can never fabricate collection — their holds mature only via the fallback anchors (genuine delivery / buyer receipt) |
| `fastForwardDelivery` synthetic milestones read as genuine | technical | `ShipmentEvent.source`; `collectedAt` never written from backfills |
| Collection notification arrives after refund processed (edge E) | operational | 48h grace absorbs ≤2 days; admin verification step; post-refund collection event raises an admin alert (parcel in flight after refund — recall/return-to-seller, recorded as incident) |
| Courier integration outage (edge F) | technical | Webhook is fail-closed; sweep auto-waives violations in the outage window; buyer buttons keep appearing (correct: buyer-protective); money stays held (correct: safe default) |
| Lost-in-transit after collection (edge J) | buyer financial | Non-delivery watchdog (Phase 2, alert-only); buyer entry point via the watchdog exception (returns spec §5.3, 2026-12-12); admin mediation + existing refund chain; courier claims for platform-booked shipments; `RETURNED` status opens the refund path. **Owner allocation on record (2026-12-12): transit loss is courier liability (cost/insurance/claim) — the platform follows the legal route and never absorbs it; if a claim is denied, the loss stays where the legal process leaves it |
| Refund while payout already released (edge L) | financial | Existing T5 + wallet sufficiency, unchanged |
| Seller ignores orders entirely (edge B) | buyer experience | C1 cancel from payment; `order_not_acknowledged` events; buyer nudges; **auto-cancel rail (2026-12-21 supersession, owner decision — §4.5 exception + §5.5)**: after the buyer's own window (deadline + `auto_cancel_extra_days` buffer, default 2d), the platform force-cancels + fully refunds through the audited C3 chain behind the interlock — the money is never new code, and the window closes at genuine shipment/collection. Industry parity (Shopee/Lazada/Amazon ship-by enforcement) |
| Late-but-eventually-ships sellers (edge M) | fairness | Every late instance recorded with `delayMinutes`; ladder escalates; buyer keeps the goods; no retroactive cancellation |
| Working-day/holiday ambiguity | operational | §4.0 definitions; settings-managed holiday list; Friday-payment worked example documented; copy states "national holidays" |
| `availableAt` mutation purity (R2) | audit | Single mutator, monotone-earlier-only, logged; R3 upgrade path documented |
| Dialog claims an unenforced score | honesty | Dialog ships with the performance subsystem, never before |

### 7.3 All 13 edge cases A–M, resolved (one line each)

A: deadline expires → `late_collection` + admin path at `cancelEligibleAt`; refund from held money. B: C1 covers the buyer from payment; `order_not_acknowledged` + nudges; no auto-cancel of a paid order. C: a BOOKED-but-never-collected parcel is identical to A (collection is the only fulfilment proof); booking void on cancellation is Phase 2. D: fake `shipped`/backfilled milestones never set `collectedAt`; eligibility covers `shipped`-unverified; freeze during review. E: grace absorbs ≤48h; admin verifies; late event post-refund → incident + recall. F: outage → auto-waive sellers, buttons stay live, holds stay closed. G: race resolved by admin verification at resolution time (the request waits; the freeze holds the order). H: eligibility is timestamp-pure (`paidAt`-anchored, `collectedAt`-gated) — no seller action can reset either; the only three seller routes are guarded; there is no generic status endpoint. I: admin adjudicates on collection evidence only; a false claim → `false_shipment_claim` (admin-adjudicated). J: release-at-collection (Q1 decided 2026-12-12) + alert-only watchdog + the §5.3 watchdog exception as the buyer entry point + mediation + courier claims; transit loss = courier liability, legal route only, platform never absorbs. K: the intended steady state — payout blocked, wallet shows "awaiting shipment confirmation". L: existing clawback + sufficiency guard, unchanged. M: per-instance recording; ladder escalates; goods delivered; no retroactive cancellation.

---

## 8. Implementation plan (phased; nothing started)

**Phase 0 — decisions:** Q1–Q5 — **all recorded 2026-12-12 (§9 decision log). Phase 0 complete.**

**Phase 1 — foundations (no behaviour change yet):** Prisma: Order + `cancelEligibleAt`, `fulfilmentDueAt`, `acknowledgementDueAt`, `collectedAt`, `payoutReleasedAt`; `ShipmentEvent.source`; `SellerPerformanceEvent` model; `CommissionSetting.holdReleaseRule` value extension. Settings: `fulfilment.deadline_working_days` (1), `fulfilment.cancel_grace_hours` (48), `ops.holiday_dates` (list). New libs: `src/lib/fulfilment-policy.ts` (calendar + predicates), `src/lib/collection-release.ts`. All additive, defaulted, no data loss.

**Phase 2 — buyer protection:** the `/cancel` endpoint routing (built on the existing spec's C1/C4 endpoint — this doc amends it, so the existing policy's Phase 1 builds first or together); `admin_review` state + Admin Cancellation Queue + courier-verification panel + resolve actions; freeze guards on `fulfill`/`ship`/`deliver`; buyer order-page affordances + nudges.

**Phase 3 — seller consequence:** the §1 dialog; `fulfilment-watch` sweep; notifications; admin seller-performance console (list/waive); ladder Phase 1 (record + notify).

**Phase 4 — money:** `holdReleaseRule = "courier_collection"` mechanics (sentinel T1, release writer, pending-releases/wallet copy); `releaseHoldIntoRefund` wired into the admin process route + C3 chain; interlock predicate refinement.

**Phase 5 — real-PSP readiness (future, adapter-gated):** refund + transfer execution adapters; KYC onboarding wiring; settlement reconciliation against PSP events; booking-void with the courier.

**Explicitly untouched:** everything on the existing spec's frozen list; the admin refund process internals (only the pre-step is added, never loosened); `payments.providers.availability` semantics.

**Verification checklist (for the later build):** the timing table (Mon/Tue/Wed/Thu; Friday payment → Wed; weekend + holiday rolls); all 13 edge cases as scripted scenarios; source-gating proof (grep: only two writers of `collectedAt`); freeze-guard attempts through all three seller routes + direct API; release idempotency (double event); release-into-refund (pre-release cancel → seller wallet byte-identical before/after); interlock behaviour unchanged; sentinel rows display correctly in wallet + pending-releases; ladder thresholds fire at the right counts; waiver removes events from ladder math; sweep outage auto-waive.

---

## 9. Decision log (owner answers recorded 2026-12-12; the questions are preserved verbatim)

**Q1 — Payout release anchor. DECIDED: collection + the watchdog package; no split, no staged release.** Owner's answer: *"No split 70/30. My Design + watchdog package."* The owner also asked for a simpler explanation — added as §5.5 — and set the transit-risk allocation on record (§3.5, §7.2-J): courier liability, legal claim route, platform never absorbs.

**Q2 — Penalty clock for `late_collection`. DECIDED: `fulfilmentDueAt + 48h`** (owner's answer: "Your recommendation"). Applied in §4.4.2: seller consequences and buyer protection move in lockstep; courier-pickup variance is absorbed without weakening the public 1-working-day commitment.

**Q3 — Confirm the merged model. DECIDED: applied as recommended** (the owner asked for a re-explanation — plain words below; reversible on request). The new "no auto-refund on button availability" rule applies to the **missed-fulfilment admin path** (post-commitment stalls); the existing C1 instant-cancel + auto-refund (behind the PSP interlock) survives for pre-Processing orders, where it is safe — nothing is packed, and under the new money model the refund comes from held money with zero shortfall risk. Scenario B is thereby fully covered from the moment of payment, not from Thursday.

**Q4 — The §1 dialog. DECIDED: exactly as the owner wrote it — the neutral line is declined** (owner's answer: "Exactly as I wrote"; my recommendation and dissent stay on record in §3.3). Non-optional either way: the dialog ships **with** the performance subsystem, not before — the score claim must be enforced by code the day it is displayed.

**Q5 — Veto list. DECIDED: all three adopted** (owner's answer: "Agree with your recommendation"). (a) "reduced daily order capacity" dropped from the ladder — no such concept exists and capping accepted orders hurts buyers; (b) manual-courier shipping kept — orders without a platform booking are excluded from collection-verified release, their holds use the fallback anchors and the evidence-waiver path, and platform booking is never forced; (c) holiday list = fixed national holidays only in Phase 1, state holidays later.

**Q3 in plain words (the re-explanation the owner asked for).** Your §3 defines two stalls that should surface the automatic Cancel button. The second — the seller *never* clicks Processing — is already protected more strongly by the existing policy: while an order is still `paid` and untouched, the buyer can cancel instantly from the moment of payment (existing C1), so a Thursday button would arrive days *after* a right the buyer already holds. The new admin path is therefore for the first stall — the seller *did* commit (clicked Processing, or booked shipping) and then never handed the parcel to the courier. One line: **untouched orders keep the existing instant cancel; committed-then-stalled orders get the admin queue.** Nothing in your §4 changes: no money moves because a button appeared or a request was filed — only an admin processes refunds, always through the existing approved-refund process.

**Post-decision coherence check (2026-12-12, honest):** applying Q1 surfaced one real gap, now fixed at spec level — a parcel lost in transit never reaches `delivered`, so the returns policy's post-delivery-only gate would have left the buyer with no entry point for exactly the case edge J exists for. Fix: the watchdog stays alert-only, and the buyer's order page (or an admin) opens the mediation case on flagged orders (returns spec §5.3 watchdog exception). The frozen "no cron writes ReturnRequest/Refund" invariant is untouched. The compositions were checked and hold: Q1 + Q5 (manual-courier orders mature via fallback anchors, never a fabricated collection), Q2 (+48h ladder clock), release-into-refund vs the surviving 409 fallback (legacy/released orders only), the interlock's unchanged conclusion, and edge E (late collection event after refund → incident + recall).

---

## 10. Appendix — verified file reference index (2026-12-12)

- `src/app/api/shipping/webhook/[provider]/route.ts` — HMAC courier webhook (F-05), the genuine collection signal
- `src/lib/shipping.ts` — `syncTracking`/`tickShipments` (mock courier), `fastForwardDelivery` (synthetic backfills — the edge-D hole), `assertShippable` (`paid|processing`), `TRACK_FLOW`
- `src/app/api/store/orders/[id]/{fulfill,ship,deliver}/route.ts` — the three seller transitions; manual ship mode; POD validation
- `src/lib/ledger.ts` — T1 (`postOrderPaid`, `holdUntil`/`availableAt`), `walletTruth` (maturity math), T3/T4 payouts, T5 `postRefund`, T8 pattern, invariants
- `src/app/api/webhooks/payments/process.ts` — both T1 call-sites, `holdDays = Seller.holdDaysOverride ?? settings.payoutHoldDays`
- `src/app/api/store/pending-releases/route.ts` — the existing grace-period release schedule view
- `src/lib/seller-terms.ts` + `src/lib/commission.ts` + `prisma/schema.prisma` L99–100 — `payoutHoldDays` default 7, `holdReleaseRule` stored-not-implemented
- `src/lib/psp.ts` (PSP_SPLIT_CANDIDATES), `src/lib/psp-refund.ts` (mock-only adapters), `src/lib/settings-registry.ts` (`payments.providers.availability`)
- `src/lib/auth.ts` — `requireActiveSellerStore` (suspension 403); `src/app/api/admin/kyc-queue`
- `mini-services/expiry-scheduler/index.ts` — the scheduler the new `fulfilment-watch` rail joins
- `docs/policy/returns-refunds-cancellations-policy.md` — the existing policy spec this doc amends (§7.1 edits applied 2026-12-12, after the owner's Q1–Q5 answers)
