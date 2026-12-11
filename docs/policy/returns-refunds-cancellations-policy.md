# NOMOFEE — Strict, Inspection-Gated Cancellation, Return & Refund Policy

**Alignment Analysis + Implementation Specification (to be used later as the build spec)**

| | |
|---|---|
| **Status** | **IMPLEMENTED 2026-12-12** — Phases 1–3 built and E2E-verified (schema, settings, C1–C4b cancel routing with the C3 auto-refund chain + PSP interlock + kill-switch, the inspection-gated return machine with evidence/fees/exchanges, all §5.8 copy). See `worklog.md` 2026-12-12 for the verification evidence. Phase 2 ladder enforcement (T9, ranking demotion) remains future work as specified |
| **Analysed** | 2026-12-10 |
| **Source prompt** | "Implement NOMOFEE's strict, inspection-gated cancellation, return, and refund policy…" (owner-supplied, reproduced in §3) |
| **Scope** | Buyer-facing cancellation, post-delivery returns, refund release, evidence gating, pre-sale policy copy |
| **Out of scope (frozen)** | 48h review moderation cron, review update flow, unpaid-order expiry sweep, late-payment refund reconciliation, 14d auto-receipt / 30d rating windows |

---

## 1. Executive summary — does the prompt align with NOMOFEE?

**Verdict: yes, directionally — it can be implemented almost entirely by adapting existing vocabulary, exactly as the prompt itself demands. But it is not a "tightening" pass everywhere: one rule assumes a feature that does not exist, one rule proposes a state machine that must be re-mapped onto NOMOFEE's two-track design, and the legal citations need verification before any buyer-facing use.**

What the prompt gets right about this platform (verified against code):

1. **Seller-managed after-sales, platform as intermediary** — this is already NOMOFEE's architecture. Returns go to the seller (`ReturnRequest`), money only moves through the admin-gated `Refund` chain (`requested → approved → processed`), and mediation (`Dispute`) exists for escalations.
2. **"No auto-refund after delivery"** — NOMOFEE is *already stricter than the prompt assumes*. There is **zero** automatic money movement on delivered orders today: no cron touches `ReturnRequest` or `Refund`, the 48h seller SLA is display-only, and the only system-executed refunds anywhere are the late-payment-after-expiry reconciliation cases (`PaymentReconciliation` + mock adapter). Nothing needs to be removed; it needs to be **frozen as an invariant**.
3. **Anchoring to `deliveredAt` + 7d, not `receivedAt`** — the concern is mathematically real on this platform. Auto-receipt flips `delivered → received` at `deliveredAt + 14d` (`AUTO_RECEIPT_DAYS = 14`, hardcoded in `src/app/api/cron/order-maintenance/route.ts` and `src/lib/order-completion.ts`). A `receivedAt + 7d` anchor would stretch the effective window to ~21 days. `deliveredAt + 7d` closes the window *before* auto-receipt ever fires (7 < 14). The prompt's math checks out against the actual constants.
4. **Server-side enforcement culture** — every existing guard is a server-side `ApiError` 409 (status guards, duplicate-return guard, refund caps, approve-before-process ordering). The prompt's "enforce on the server, not only in disabled buttons" is native to this codebase.
5. **Honest-copy culture** — a previous security audit (finding F-16) *removed* a fabricated "7-day buyer protection" claim from the PDP because nothing enforced it. The current PDP line is deliberately window-less: *"Buyer protection — returns & refunds supported on this marketplace."* This policy makes the previously-removed claim **true**, so the copy can return — enforced by code, not by marketing.
6. **The anomaly the owner observed is exactly what this policy fixes.** Today a buyer CAN open a "return" on a merely-`paid`, never-fulfilled order (return creation is allowed from `["paid","processing","shipped","delivered","received","completed"]` with no time window — `src/app/api/me/orders/[orderNumber]/return-request/route.ts`). Under the new policy, pre-delivery states exit the return path entirely: `paid` → instant cancel; `processing`/`shipped` → seller-checked cancellation request; only post-delivery states get the 7-day, evidence-gated return.

Five adaptations required before implementation (details in §3):

| # | Prompt assumption | Reality | Adaptation |
|---|---|---|---|
| A1 | Rule 1 *restricts* an existing buyer self-cancel | **No buyer cancellation exists at all** — not for buyer, seller, or admin; only the unpaid expiry sweep writes `cancelled` | Rule 1 is **additive**: build a gated cancel endpoint, not tighten an open one. Net behaviour still matches the prompt's intent |
| A2 | Single-track refund flow (`requested → seller_review → awaiting_return → inspected_* → refunded`) | NOMOFEE is a **two-track, audited design**: `ReturnRequest` = goods + conversation; `Refund` = money (seller/system files → admin approves → admin processes). `refunded` is an *Order* status, not a return status | Extend `ReturnRequest` vocabulary (`awaiting_return`, `inspecting`, inspection outcome fields) and keep ALL money movement in the `Refund` chain. Do **not** collapse the two tracks |
| A3 | "Auto-refund" on pre-shipment cancel | All refunds are admin-gated (FIN-3a) | Ride the existing system-refund rails: `postRefund` ledger T5 + the `PaymentReconciliation` precedent for system-actor execution (§5.1-C3) |
| A4 | Per-category/SKU change-of-mind override | No category/SKU policy store exists | Per-**product** boolean flag (default `false`) + one platform-level setting |
| A5 | Legal citations (CPA 1999 "Part IVA"; "ETT Regulations 2024, Reg. 5") | Part IVA of CPA 1999 is (to our knowledge) the **unfair-contract-terms** part (2010 amendment); goods remedies anchor in Part II implied guarantees (ss 31–38 area). Principal ETT regulations are 2012, not 2024 | Adopt the *policy positions* (they're sound), but do **not** print statute/section numbers in buyer-facing copy until verified by counsel (§8) |

---

## 2. Current-state inventory (verified against code, 2026-12-10)

### 2.1 Order lifecycle

- `Order.status` is a plain string (no Prisma enum). Vocabulary: `payment_pending → paid → processing → shipped → delivered → received → completed`, plus terminal `payment_expired`, `cancelled`, `partially_refunded`, `refunded` (`refunding` / `closed` exist in UI buckets but are never written — dead vocabulary).
- Timestamps on `Order`: `paidAt`, `fulfilledAt`, `shippedAt`, `deliveredAt`, `receivedAt`, `completedAt`, `cancelledAt`. Shipping fields: `trackingNumber`, `trackingProvider`.
- `Shipment` (1:1 with Order): `status` `PENDING_BOOKING|BOOKED|PICKED_UP|IN_TRANSIT|OUT_FOR_DELIVERY|DELIVERED|EXCEPTION|RETURNED`, `awbNumber`, `labelUrl` (inline SVG), `courierName`.
- Audit: `OrderStatusHistory` (`fromStatus`, `toStatus`, `actor` ∈ `system|shopper|seller|courier|expiry-sweep|admin:{email}`, `note`).
- **Fulfilment-start signal**: seller `POST /api/store/orders/[id]/fulfill` flips `paid → processing` and sets `fulfilledAt` ("Being prepared — packing your items"). There is no separate packed state; **packing started == `status = "processing"`**.
- **Label/tracking signal**: labels are generated only at ship booking (`POST /api/store/orders/[id]/ship` → `bookShipment` creates the `Shipment` with `labelUrl`, sets `status = "shipped"`, `shippedAt`, `trackingNumber = awbNumber`). Shipping *quotes* at `paid`/`processing` do not book anything.
- `deliveredAt` writers: seller deliver route (`/api/store/orders/[id]/deliver`) and courier mock sync — both atomic via `transitionOrder` (`src/lib/api.ts`).
- `receivedAt` writers: buyer receive tap (`POST /api/me/orders/[orderNumber]/receive` — flips `shipped|delivered → received`; **note: an early tap while `shipped` sets `receivedAt` and `deliveredAt` may stay NULL forever**) and the 14-day auto-receipt sweep.
- No `CancellationRequest` model, no `cancellationReason`/`cancelledBy` fields exist.

### 2.2 Cancellation today

- **No buyer-initiated cancellation exists.** No endpoint, no button. The buyer "cancel" links in checkout only navigate away (order stays unpaid).
- The only writers of `cancelled`: unpaid release (`src/lib/inventory-release.ts`, `payment_pending → cancelled`, restock + voucher restore) and group expiry (`src/lib/expiry-sweep.ts`, `payment_pending → payment_expired`). Both fire **only on unpaid orders** — funds are never captured at that point, so no refund is involved.
- Payment window: 30 minutes (`expiresAt` set in `src/app/api/checkout/create/route.ts`).

### 2.3 Returns today (`ReturnRequest`)

- Model (`prisma/schema.prisma`): `type` ∈ `return|exchange`; `reason` **free text ≥ 10 chars** (no taxonomy, no reason codes anywhere in the repo — `change_of_mind` etc. have zero hits); `status` ∈ `requested|info_requested|approved|rejected|cancelled|escalated|resolved`; `evidenceJson String @default("[]")` — **dead field, never written**; `responseDueAt` (48h SLA, hardcoded `SELLER_RESPONSE_SLA_HOURS = 48`, display-only — never enforced); messages via `ReturnMessage`.
- Creation route `POST /api/me/orders/[orderNumber]/return-request`:
  - Status guard: allowed from `["paid","processing","shipped","delivered","received","completed"]` → **pre-delivery requests are accepted, and there is no time window at all** (the owner-observed anomaly).
  - Duplicate guard (exists): one open request (`requested|info_requested|escalated`) blocks new ones.
  - Terminal guard (exists): `payment_pending`, `cancelled`, `refunded`, `partially_refunded`, `payment_expired`, `closed` are rejected.
  - Evidence: none required, none possible.
- Seller handling `POST /api/store/returns/[id]/respond`: `approve → approved`, `reject → rejected` (note ≥ 4 chars **required**), `request_info → info_requested`, `resolve → resolved` (only from `approved`). Escalation `POST /api/me/returns/[id]/escalate` → `escalated` + linked `Dispute` + `order.disputedFlag`; admin mediation `POST /api/admin/returns/[id]/resolve` (`disputes.manage`).
- No physical-return lifecycle (no awaiting-return/inspecting states), no per-item returns, no cost-responsibility fields, no store credit anywhere.
- Known contract drift to fix during implementation: `src/lib/types/api-contract.ts` declares `type?: "refund" | "return"` while the route + UI use `"return" | "exchange"`.

### 2.4 Refunds & money movement today

- `Refund` model: `status` `requested → approved → processed` / `rejected`; `requestedBy` only `"seller"` today; `restock`, commission/affiliate reversal fields.
- Chain: **seller files** (`POST /api/store/orders/[id]/refund-request`, refundable statuses `paid…completed`, cumulative cap vs `order.totalMinor`) → **admin approves** (`/api/admin/refunds/[id]/approve`, RBAC `refunds.manage`) → **admin processes** (`/api/admin/refunds/[id]/process` — the ONLY money move: ledger T5 `postRefund`, `SELECT … FOR UPDATE`, cumulative cap 409 `OVER_REFUND`, wallet sufficiency 409 `INSUFFICIENT_WALLET`, commission + affiliate reversal, per-item allocation, capped restock, order → `refunded`/`partially_refunded`, PaymentIntent flip on full refund).
- **No PSP refund execution for marketplace refunds** — money movement is ledger-internal (`docs/finance-refund-policy.md` FIN-3a). Only late-payment reconciliation executes provider refunds, and only the `mock` adapter exists (`src/lib/psp-refund.ts`).
- **No cron touches `ReturnRequest` or `Refund`. No auto-approve. No SLA-timeout transitions.**

### 2.5 Scheduler (mini-services/expiry-scheduler, port 3005, 30s tick)

| Job | Route | Relevant behaviour | Knob |
|---|---|---|---|
| Unpaid expiry | `/api/cron/expiry-sweep` | 30-min payment window → `payment_expired`/`cancelled` | hardcoded 30 min |
| Order maintenance | `/api/cron/order-maintenance` | `deliveredAt + 14d → received`; `receivedAt + 30d → completed` | hardcoded 14 / 30 |
| Review moderation | `/api/cron/review-moderation` | pending reviews ≥ 48h → published | hardcoded 48h — **DO NOT TOUCH (prompt constraint, confirmed exists)** |
| Refund reconcile | `/api/cron/refund-reconcile` | late-payment obligations only; mock adapter | env backoff |
| Others | analytics / affiliate / sessions / webhook / health | unrelated to this policy | settings |

### 2.6 UI copy surfaces

- **PDP** (`src/components/shopper/pdp/sections.tsx`): one honest line under ShieldCheck — *"Buyer protection — returns & refunds supported on this marketplace."* (F-16 remediation removed a fabricated "7-day" claim).
- **Checkout** (`src/components/shopper/checkout.tsx`): terms checkbox only — *"…paid orders can only be refunded through the platform's dispute process."* No cancellation/return summary. Footer and desktop chrome deliberately carry **no** policy links (no invented claims — single-route app, no `/terms` page exists).
- **Buyer orders** (`src/components/shopper/me-hub.tsx`): NO cancel button, NO return button on cards/detail. Entry to returns is Me hub → My Returns (`src/components/shopper/after-sales.tsx`): dialog = order select + type (`Return (refund handled by the seller)` / `Exchange`) + free text ≥ 10 chars. No photos, no window info.
- **Seller** (`src/components/seller/after-sales.tsx`, `orders.tsx`): return queue with 48h SLA chip, approve / request-info / reject(reason required) / resolve; refund dialog (RM amount, optional reason, restock toggle).
- **Admin** (`src/components/admin/after-sales.tsx`, `orders.tsx`): returns mediation (escalated only), refunds approve/process/reject, disputes view.

### 2.7 Settings

`src/lib/settings-registry.ts` has **no** return/cancellation policy keys. All time constants are hardcoded (30 min payment window, 14d auto-receipt, 30d rating, 48h seller SLA, 48h review auto-approve).

---

## 3. Rule-by-rule analysis

### R1 — State-driven pre-shipment cancel (not a return)

**Prompt:** instant cancel + auto-refund only while `paid` and fulfilment has not started (no packing, no tracking, no label); once packing/label starts, block self-cancel and route to a manual seller check; keep pre-shipment cancellation separate from post-delivery returns in API and UI.

**Today:** no cancel capability at all (see A1). All the *state signals* the rule needs already exist under NOMOFEE names: packing started = `status = "processing"` + `fulfilledAt`; tracking = `Order.trackingNumber` / `Shipment.awbNumber`; label = `Shipment.labelUrl` with `Shipment.status ≥ BOOKED`. Since labels/tracking are only created at ship time, `status = "paid"` alone already implies "no packing, no tracking, no label" — the extra field checks are belt-and-braces, and the `fulfill` route's atomic `paid → processing` transition makes a `where: { status: "paid" }` CAS guard race-safe.

**Adaptation (spec §5.1):** new `POST /api/me/orders/[orderNumber]/cancel` (mirrors the receive route's shape). Instant self-cancel iff `status = "paid"` AND `fulfilledAt IS NULL` AND `trackingNumber IS NULL` AND no `Shipment` in `≥ BOOKED`. `processing`/`shipped` (post-fulfilment, pre-delivery): no self-cancel; buyer opens a **cancellation request** carried on the existing `ReturnRequest` model as `type: "cancel"` (reuses the whole respond/message/escalate machinery — see Open Decision OD-2) — a seller manual check, exactly as the prompt wants. Separate endpoint, separate UI surface, separate status path from returns. Unpaid (`payment_pending`) orders are rejected with "awaiting payment — the order auto-expires in ≤ 30 minutes".

### R2 — No change-of-mind by default

**Prompt:** disable `change_of_mind` on the default store policy; keep a per-category/SKU override (default false); allowed self-serve post-delivery reasons: `defective`, `wrong_item`, `missing_item`, `transit_damaged`.

**Today:** no reason taxonomy exists at all — `reason` is free text, so change-of-mind is effectively allowed (by omission), and so is everything else. There is no store-policy object and no category/SKU policy store.

**Adaptation:** introduce a `reasonCode` enum-ish field on `ReturnRequest` with the fixed list above (+ `change_of_mind` gated behind a platform setting `returns.allow_change_of_mind`, default **false**, clamped bool). Override flag: per-**product** `allowChangeOfMind Boolean @default(false)` (see A4 — the platform has no category-level policy store; a Product-level flag is the minimal, non-inventing adaptation). Free-text description (≥ 10 chars) is retained as supporting detail, not a substitute for the code.

### R3 — Self-serve window anchored to `deliveredAt + 7d` (not `receivedAt`)

**Prompt:** reject after `deliveredAt + 7d`; do not stack on the 14-day auto-receipt timer; conservative fallback if `deliveredAt` missing; post-window defect claims get a support escalation path, not a hard "waived" wall.

**Today:** no window of any kind. `deliveredAt` exists and is written atomically by both delivery paths. Auto-receipt at `deliveredAt + 14d` exists (hardcoded). One real edge discovered in analysis: a buyer who taps "Order received" while the order is still `shipped` sets `receivedAt` early and `deliveredAt` can remain NULL forever (courier sync's order guard no longer matches).

**Adaptation (spec §5.3):** return-creation eligibility becomes post-delivery statuses only (`delivered`, `received`, `completed`) with anchor = `deliveredAt ?? receivedAt ?? shippedAt` and rejection when `now > anchor + 7d` (`returns.self_serve_window_days` setting, default 7, clamp 1–30). The fallback chain is conservative: early receive-tap orders anchor on `receivedAt` (the buyer attested possession — window may close slightly early, never late); auto-receipt orders always have `deliveredAt` so the window never stretches toward 21 days; missing timestamps fall back to the older `shippedAt` (window closed) and a warning is logged. Consequences worth knowing: because auto-receipt fires at +14d and completion at received+30d, **`received` (auto) and `completed` orders are almost always out-of-window** — the effective live window is `delivered` within 7 days (or `received` after an early buyer tap). That is the strictness the owner asked for. Out-of-window submissions are blocked with an escalation card (existing `Dispute`/mediation path + statutory note) — never "all rights waived" wording.

### R4 — Mandatory evidence gate before ticket creation

**Prompt:** require reason code + item/fault photo(s) + batch/serial photo (when applicable) + outer parcel photo (waybill visible) + inner packaging photo; validate non-empty uploaded media references, not truthy strings.

**Today:** no photo upload in the return flow; `evidenceJson` is a dead `"[]"`. Platform precedents that make this cheap: `FraudReport.evidenceJson` (structured evidence array) and the deliver route's POD proof validation (data-URL sniff, ≤ 1.2 MB).

**Adaptation (spec §5.4):** structured `evidenceJson` array of `{ kind, media }` with kinds `fault_item`, `outer_parcel`, `inner_packaging`, `batch_serial`. Required at creation: `fault_item` (≥ 1), `outer_parcel`, `inner_packaging`; `batch_serial` only when the product is flagged for it (per-product flag, default off — Open Decision OD-7). Server-side validation: kind presence + data-URL image prefix sniff + per-image size cap (align with the 1.2 MB POD precedent) — reject with per-field errors. No truthy-string acceptance.

### R5 — No auto-refund after delivery; inspection-gated release

**Prompt:** remove/block any auto-approve/auto-refund path on delivered orders (including cron); flow `requested → seller_review → awaiting_return (or inspecting) → inspected_approved / inspected_rejected → refunded`; release funds only after explicit merchant inspection; record return/redelivery cost responsibility (seller bears verified fault, per Malaysian ETT regulations); rejection requires a reason; keep store credit separate from cash refunds.

**Today:** already stricter than assumed — **there is no auto path to remove** (A2/A3). The prompt's status names don't exist; mapping:

| Prompt state | NOMOFEE adaptation |
|---|---|
| `requested` | `ReturnRequest.status = "requested"` (exists) |
| `seller_review` | the `requested` / `info_requested` phase in the seller queue (exists) |
| `awaiting_return` | **new** `ReturnRequest.status = "awaiting_return"` — entered when seller approves with "physical return required" |
| `inspecting` | **new** `ReturnRequest.status = "inspecting"` — seller marks the parcel received, under inspection |
| `inspected_approved` | back to `approved` **with** new `inspectedAt` + `inspectionNote` set — seller (or system, for cancels) then files the `Refund` |
| `inspected_rejected` | `rejected` **with** required `inspectionNote` (the ≥ 4-char rule already enforces a reason) |
| `refunded` | NOT a return status — it is the `Order`/`Refund` end-state reached only via the admin-gated process route |

Money movement stays exclusively in the two-track design: inspection approval **files** the refund; the existing admin approve → process chain **releases** it (ledger T5, commission/affiliate reversal, capped restock). "Approve without physical return" stays possible (photo-evidence refunds for `missing_item`, low-value goodwill) via an `approve { requireReturn: false }` option. Cost responsibility: new `returnShippingBearer` field (`seller|buyer`, default `buyer`; seller must set `seller` on verified fault/mismatch). Store credit: **no buyer wallet/credit infrastructure exists** — out of scope; goodwill stays cash via the existing refund chain (Open Decision OD-8 if credit is ever wanted).

### R6 — Duplicate & terminal guards

**Prompt:** block unpaid, cancelled, refunded terminal states + orders with an active cancel/return request.

**Today:** mostly exists — return creation already rejects all non-eligible statuses and blocks a second open request. Deltas: (a) once cancel requests exist, the open-request guard automatically covers them if they ride `ReturnRequest` (same model, one guard); (b) keep `partially_refunded` blocked (current behaviour — see OD-6).

### Pre-sale & UI copy

**Prompt:** short, plain summary on product page + checkout + return modal; no wall of text; no fake waiver wording.

**Today:** single-route app — "product page", "checkout", "return modal" all exist as components (PDP `sections.tsx`, `checkout.tsx`, `after-sales.tsx`); no static policy routes (by design — footer refuses dead links). This fits the platform's F-16 honesty rule: copy may only claim what code enforces. After this policy ships, the exact copy in §5.8 becomes true and can be displayed.

### Constraints & verification

- Server-side enforcement: native to the codebase — every rule in §5 is a server guard, UI is a convenience layer.
- Do not touch the 48h review moderation cron / review update flow: confirmed to exist (`/api/cron/review-moderation`, `AUTO_APPROVE_AFTER_HOURS = 48`) and explicitly out of scope.
- Tests: the prompt's six scenarios are preserved as the verification checklist in §7, mapped to this repo's conventions (lint → tsc → preview build → agent-browser golden path), since formal test suites are not part of this project's workflow.

---

## 4. Vocabulary mapping (prompt term → NOMOFEE term)

| Prompt term | NOMOFEE term (exists today) | File anchor |
|---|---|---|
| status "paid" | `Order.status = "paid"` | `prisma/schema.prisma` |
| packing started | `status = "processing"` + `fulfilledAt` | `src/app/api/store/orders/[id]/fulfill/route.ts` |
| shipping label generated | `Shipment.labelUrl` + `Shipment.status ≥ BOOKED` | `src/lib/shipping.ts` (`bookShipment`) |
| tracking number | `Order.trackingNumber` / `Shipment.awbNumber` | ship route |
| deliveredAt | `Order.deliveredAt` | deliver route + courier sync |
| 14-day auto-receipt timer | `AUTO_RECEIPT_DAYS = 14` | `src/app/api/cron/order-maintenance/route.ts`, `src/lib/order-completion.ts` |
| return request | `ReturnRequest` | `prisma/schema.prisma` |
| reason code | *(new)* `reasonCode` on `ReturnRequest` | §5.2 |
| change_of_mind default off | *(new)* setting `returns.allow_change_of_mind` + `Product.allowChangeOfMind` | §5.2 |
| refund | `Refund` (`requested → approved → processed` / `rejected`) | admin refund routes |
| support escalation path | existing `escalate` → `Dispute` → admin mediation | `src/app/api/me/returns/[id]/escalate/route.ts` |
| store credit | **does not exist** — out of scope | §5.6 |

---

## 5. Adapted policy (normative spec for implementation)

### 5.1 Cancellation (pre-shipment)

- **C1 — Instant self-cancel gate.** `POST /api/me/orders/[orderNumber]/cancel` succeeds iff `Order.status = "paid"` AND `fulfilledAt IS NULL` AND `trackingNumber IS NULL` AND no `Shipment` row with `status ∈ {BOOKED…DELIVERED}` AND no open request of any type on the order. Implemented as a conditional `updateMany` (CAS) inside the transaction — race-safe against the seller's atomic `fulfill` transition.
- **C2 — Separate surface, one button, server-decided path.** Cancel is its own endpoint and its own UI action; it never touches the return-creation route. The endpoint auto-selects the path by status: the C1 gate passes → instant cancel (C3); the gate fails on `processing`/`shipped` → creates the seller-review cancellation request (C4a) in the same call, **or the admin path (C4b) when the missed-fulfilment eligibility holds** (`now ≥ cancelEligibleAt` ∧ `collectedAt IS NULL` — 2026-12-12 amendment, `fulfilment-sla-and-payment-release-policy.md` §5.1), so a single "Cancel order" button always does the right thing. `payment_pending` → 409 "awaiting payment — the order auto-expires within 30 minutes".
- **C3 — Refund on instant cancel (DECIDED: full auto-process, system actor).** Same transaction: order → `cancelled` (`cancelledAt`, history actor `shopper`, note "pre-shipment self-cancel"), restock with cumulative caps + voucher/coupon redemption restore (reuse the release machinery semantics for paid orders), commission/affiliate reversal, and a **system-initiated** `Refund` (`requestedBy: "system"`) auto-approved and processed via the existing process logic (ledger T5 `postRefund`, PaymentIntent flip). Precedent: `refund-reconcile` already executes system-actor refunds with idempotency + attempts. Rationale: at `paid` + unpacked there is no inspection question and no misdelivery risk — an admin gate adds latency without adding safety. Two safety valves: (1) **kill-switch setting + PSP interlock (owner amendment 2026-12-10 — supersedes the earlier "mandatory re-gate" runbook step, which depended on human memory):** `orders.self_cancel_auto_refund` (default true) is the *grant*; a runtime interlock is the *condition*. Effective auto-process = setting true AND no real PSP active. "Real PSP active" = any non-`mock` provider switched ON in `payments.providers.availability` — fail-closed: ON without a working adapter still engages the interlock. The interlock NEVER mutates the setting; it overrides at request time, logs a warning, and the admin settings UI shows the effective state + reason ("auto-refund suspended — real PSP active"). Connecting a real PSP therefore auto-degrades the instant path to auto-approve + admin process with zero manual steps; the cancellation itself still succeeds (only the auto-refund degrades). When a real-PSP refund push is eventually built for this path, the interlock can be satisfied by execution instead of degradation. (In sandbox the ledger entry IS the refund; real PSPs need an actual refund push that doesn't exist yet for marketplace refunds.); (2) **wallet-shortfall fallback** — run the process route's ledger-truth wallet check first; on shortfall do NOT cancel, return 409 `CANNOT_AUTO_REFUND` and fall back to the C4 request path (preserves the never-move-money-you-can't-cover invariant). **Amendment 2026-12-12 (`fulfilment-sla-and-payment-release-policy.md` §6.4, owner decision Q1): superseded for orders under the new money model** — when the payout hold is still sentinel, the pre-step `releaseHoldIntoRefund` matures the held credit into the refund inside the same wallet, so pre-release cancellations refund from held money: shortfall impossible, the seller's other funds never touched. The 409 `CANNOT_AUTO_REFUND` fallback (and the request-path fallback, now C4a/C4b by status) survives only for legacy orders and already-released or time-matured holds.
- **C4a — Post-fulfilment seller-review request (processing/shipped; renamed from C4, 2026-12-12 — content unchanged incl. the F1 fix). No new model (DECIDED: reuse `ReturnRequest`).** When the C1 gate fails on a post-fulfilment status, the same `/cancel` endpoint creates `ReturnRequest { type: "cancel" }` and the existing seller respond machinery takes over (approve = trigger the C3 chain with seller actor; reject requires reason; request-info supported; escalation supported). Why reuse: the seller inbox + SLA chip, message thread, reject-with-required-reason, buyer escalation → `Dispute` → admin mediation, and the duplicate-open guard all exist; a dedicated `CancellationRequest` model would duplicate ~80% of that and create a second inbox sellers can ignore (real SLA risk for a time-sensitive request). The shared duplicate guard also automatically blocks contradictory requests (a return AND a cancel open on the same order). **Audit fix F1 (2026-12-10): seller approve on a cancel-type request is valid ONLY while the order is still `processing`** (ship booking is what flips `processing → shipped`, so `processing` guarantees nothing has been handed to the courier). On a `shipped` order the seller cannot approve-with-refund — the parcel may already be handed over; the respond API rejects with "parcel in transit — wait for delivery or arrange return-to-sender" (seller options: request_info, reject, or wait; once delivered, the buyer uses the §5.2 return flow). The earlier draft triggered the instant-refund chain on any cancel-approve — a loophole against the source prompt's "do not auto-refund a parcel that may already be handed over".
- **C4b — Missed-fulfilment admin path (new, 2026-12-12; `fulfilment-sla-and-payment-release-policy.md` §4.2–4.3, owner decision Q3).** When the missed-fulfilment eligibility holds — `now ≥ cancelEligibleAt` (stored at payment as `WD+1(paidAt) + 48h`, immutable-once-written, immune to every seller action) ∧ `collectedAt IS NULL` ∧ status ∈ {`paid`, `processing`, `shipped`} ∧ no open admin-path request — the buyer's Cancel action creates `ReturnRequest { type: "cancel", status: "admin_review" }`: **no seller approval** — it lands in the Admin Cancellation Queue (Admin → After-sales → Cancellations) with the courier-verification panel (shipment events by `source`, `lastSyncedAt`, integration health). An admin resolves with exactly two outcomes: **cancel & refund** — one confirmed action: order → `cancelled` (actor `admin:{email}`), restock + voucher restore, system-filed auto-approved `Refund` processed through the **existing** admin process route, with the `releaseHoldIntoRefund` pre-step when the payout hold is still sentinel (C3 amendment above); or **reject** — reason required (≥ 4 chars), buyer informed and pointed at the return flow on delivery. While a request is in `admin_review`, `fulfill`/`ship`/`deliver` all reject 409 `CANCELLATION_UNDER_REVIEW` (the freeze). **No automatic refund exists anywhere on this path** — button availability and request creation never move money; only the admin process route does, exactly as today. Open C4a requests created before eligibility graduate into the queue view at read time (no status rewrite).
- **C5 — Post-delivery.** Cancellation N/A — returns only (§5.2–5.4).

### 5.2 Request types, reason codes & fault attribution (post-delivery)

Three orthogonal dimensions, all server-enforced:

1. **Outcome** — `ReturnRequest.type`: `return` (money back) | `exchange` (replacement goods) | `cancel` (pre-delivery only, §5.1).
2. **Reason code** — the fault taxonomy below. `faultParty` (`buyer | seller`) is derived from the code at creation and stored for finance queries.
3. **Cost bearing** — who pays which shipping leg (§5.6).

| reasonCode | Fault | Buyer-facing label | Allowed when | type(s) |
|---|---|---|---|---|
| `defective` | seller | "Damaged / faulty" | always (in window, evidence) | return, exchange |
| `wrong_item` | seller | "Wrong item sent" | always (in window, evidence) | return, exchange |
| `missing_item` | seller | "Missing item" | always (in window, evidence) | return, exchange (redelivery-only — see note) |
| `transit_damaged` | seller | "Damaged in transit" | always (in window, evidence) | return, exchange |
| `wrong_variant_ordered` | buyer | "Ordered the wrong size, colour or variant" | **enabled by default** (owner amendment 2026-12-10) — platform setting `returns.allow_variant_exchange` (default true); subject to seller approval + replacement stock availability (§5.5); same-price variants only (F4) | exchange |
| `change_of_mind` | buyer | "I don't want it anymore" | platform setting `returns.allow_change_of_mind` AND product `allowChangeOfMind` (both default false) | return |

- **"Return to cancel because I don't need it" is lifecycle-dependent** — one buyer intent, three treatments: pre-packing → free instant cancel (C1); post-packing pre-delivery → seller-reviewed cancellation request (C4); post-delivery → `change_of_mind`, blocked by default. The strict policy is exactly this split.
- **`missing_item` + exchange is redelivery-only**: there is nothing to send back — the seller ships the missing item; the request skips `awaiting_return`/`inspecting` (approve → dispatch → resolve).
- Free-text description (≥ 10 chars) stays mandatory as supporting detail.
- Any other/unknown code → 400 `REASON_NOT_ALLOWED`.

### 5.3 Window

- Eligible statuses: `delivered`, `received`, `completed` (post-delivery only — `paid`/`processing`/`shipped` exit the return path, closing the owner-observed anomaly).
- **Watchdog exception (2026-12-12, edge-J coherence fix; `fulfilment-sla-and-payment-release-policy.md` §5.5):** an order still `shipped` but flagged by the non-delivery watchdog (no delivery progress for N days, or courier status `RETURNED`/lost — Phase 2) may open a **mediation-bound request from the order page** even though it is not yet `delivered`. Without this, a parcel lost in transit never reaches any return path (delivery never happens) and the buyer has no entry point. The watchdog only alerts; the request is human-created (buyer affordance or admin-filed), so the frozen "no cron writes `ReturnRequest`/`Refund`" invariant stands, and money moves only through the existing admin-gated chain.
- Anchor: `deliveredAt ?? receivedAt ?? shippedAt`; reject when `now > anchor + returns.self_serve_window_days` (default 7, clamp 1–30). Every fallback from `deliveredAt` is logged (`console.warn` with order id) and is conservative (never extends).
- Out-of-window: block self-serve submission; show the escalation card (§5.8-E) — existing mediation path + statutory note. Never "rights waived" wording.

### 5.4 Evidence gate

- `evidenceJson`: array of `{ kind: "fault_item" | "outer_parcel" | "inner_packaging" | "batch_serial" | "shipping_receipt", media: <data-url> }`.
- Required at creation: `fault_item` (≥ 1), `outer_parcel`, `inner_packaging`; `batch_serial` only when `Product.requiresSerialEvidence` (default false). `shipping_receipt` is appended later — by the buyer's "return shipped" action in `awaiting_return` (or at creation if already shipped) — and is required before a shipping reimbursement can be confirmed (§5.6).
- Validation: kind presence, image data-URL prefix sniff, per-image cap 1.2 MB (matches POD precedent), total payload cap per route handler. Reject 400 with per-field error codes — never accept a truthy string.
- UI: the return dialog gains a photo section with one uploader per required kind; submit disabled until all required kinds present (client convenience only — server is the gate).

### 5.5 Refund release & inspection (ReturnRequest state machine, adapted)

```
requested ──(seller: request_info)──► info_requested ──(…loop…)──►
requested/info_requested ──(seller: approve {requireReturn: true})──► awaiting_return
requested/info_requested ──(seller: approve {requireReturn: false})──► approved   [photo-evidence refund]
awaiting_return ──(seller: mark received)──► inspecting
inspecting ──(seller: inspection pass)──► approved + inspectedAt/inspectionNote   → seller files Refund
inspecting ──(seller: inspection fail)──► rejected + inspectionNote (required)
approved ──(Refund processed by admin)──► resolved
requested/info_requested ──(buyer: cancel)──► cancelled
requested/info_requested/approved ──(buyer: escalate)──► escalated ──(admin mediation)──► resolved | rejected
```

- **Invariant (frozen):** no cron, no timeout, and no code path other than the admin process route may move refund money; no auto-approve of returns exists or may be added. (The C3 instant-cancel chain is the single sanctioned exception — it rides the same process internals as a system actor, and only for unpacked `paid` orders.)
- `type: "cancel"` requests ride the same machine minus `awaiting_return`/`inspecting` (nothing to ship back): respond actions for cancel-type are restricted to `approve` / `reject` / `request_info`; on approve the system completes the C3 chain and marks the request `resolved` with the refund reference in `resolutionNote`. UI labels cancel-type requests distinctly ("Cancellation — awaiting seller response") in My Returns and the seller queue.
- `awaiting_return` no-show (F7): if the buyer never ships back, the seller may close the request (required note) — manual action only, no cron (frozen invariant). The buyer's "return shipped" action appends the `shipping_receipt` evidence kind.
- `type: "exchange"` requests: inspection pass (or missing_item approve) → `approved` → seller dispatches the replacement → `resolve` ("exchange completed"). **No Refund row is filed for exchanges** — refund filing is the `type: "return"` path only. Fee handling per §5.6, set at approval.
- **Exchange mechanics (audit fix F2/F3/F4, 2026-12-10 — previously underspecified):** the buyer selects the desired replacement variant at request creation (`replacementVariantId`; server validates: same product, same price as the ordered line, variant active). Stock: soft check at seller approval (blocks approval at zero) + hard re-check at the dispatch action (blocks dispatch if sold out since) — no reservation hold in Phase 1; the approval→dispatch race is accepted because dispatch is a seller-controlled moment. Inventory: dispatch decrements the replacement variant (`InventoryLog` reason `exchange_replacement`); inspection pass restocks the returned item when the seller marks it resalable (default mirrors `Refund.restock`). Phase 1 guard: exchanges offered for single-item-line orders only (order-level model, OD-3) — multi-line orders show "contact the seller" (upgrade path: `ReturnItem`). Price-delta exchanges are out of Phase 1 scope (same-price only) — deltas would require buyer-pays-more money movement that has no rails (OD-11).

### 5.6 Fault attribution, cost bearing & fee settlement

*(Supersedes the earlier `returnShippingBearer` draft field — renamed `feeBearer` with per-leg amounts.)*

**Bearer defaults by fault (policy floor):**

| Fault party | Return leg (buyer → seller) | Redelivery leg (exchanges) | Rationale |
|---|---|---|---|
| Seller (`defective`, `wrong_item`, `missing_item`, `transit_damaged`) | seller | seller | verified fault or mismatch — platform rule (statute verification pending, §8) |
| Buyer (`wrong_variant_ordered` — enabled by default; `change_of_mind` — where opted in) | buyer | buyer | buyer's selection mistake |

- `ReturnRequest.feeBearer` (`seller | buyer`) defaults from the reason code's fault party at creation. The **seller may volunteer to bear MORE** at approval (flip buyer → seller — a service gesture) but **NEVER less** on seller-fault codes: the server rejects a seller → buyer flip on seller-fault reasons. One generosity direction only.
- Fee amounts: `returnFeeMinor`, `redeliveryFeeMinor` (exchanges only) — set by the seller at approval, capped by setting `returns.max_fee_minor` (default 2500 = RM 25, clamp 0–10000).

**Fee settlement methods (recorded on `ReturnRequest.feeSettlement`):**

| Context | Bearer | Method | Money movement |
|---|---|---|---|
| return (refund) | seller | `refund_topup` | Refund amount = item refund + receipted shipping; rides the existing **T5**. Buyer uploads `shipping_receipt` evidence; seller confirms the reimbursable amount at inspection (≤ cap). Commission/affiliate reversal computed from the **item portion only** — shipping money never reverses commission. |
| return (refund) | buyer | `refund_deduction` | Refund amount = item refund − fee; rides the existing **T5**. The buyer pays their own courier directly — no buyer → seller platform payment exists in this context at all. |
| exchange | seller | Phase 1 `off_platform_recorded` → Phase 2 `platform_booked` | Phase 1: the seller arranges and pays the courier out-of-pocket exactly as outbound shipping works today; the platform records fee, bearer and settlement status. Phase 2: the platform books the leg and auto-posts **T9**. |
| exchange | buyer | `off_platform_recorded` (hybrid) | See decision below. |

**DECIDED — buyer-borne exchange fee (the "deal outside the platform" question): platform-recorded, party-settled hybrid.**

- The **agreement is on-platform**: the seller states the fee (+ payment channel) in the exchange approval — recorded on the ReturnRequest (`returnFeeMinor`/`redeliveryFeeMinor`, `feeBearer`, `feeSettlement: "off_platform_recorded"`) and visible in the thread. The seller marks `feeSettledAt` ("fee received") before dispatching the replacement.
- The **small money movement settles directly** between buyer and seller (RM 8–15 class).
- Why not pure off-platform: it contradicts the platform's own safe-shopping guidance ("keep payments on-platform"), strips mediation of its evidence base when a replacement never ships, and invites both-direction scams ("transfer RM 10 to my DuitNow first").
- Why not a fee PaymentIntent now: buyers have no wallets, and hanging fee payments off the checkout rails (webhooks, reconciliation, fee refunds) is disproportionate for the amount. **Upgrade path** if volumes justify it: a mini payment intent on the return request, or seller-issued wallet credits.
- Note: buyer-borne **return** (refund) costs never need buyer → seller money at all — the buyer simply pays their own courier; the platform only records the bearer.

**Ledger & wallet acknowledgement (the financing requirement):**

- Refund-context fees flow through the **existing T5** via the shared refund helper: `amountMinor` = item refund ± fee; commission reversal + affiliate reversal derive from the **item portion ONLY** (no commission reversal on shipping money); per-item `refundedMinor` allocation uses the item portion. The breakdown (`itemMinor`, `feeMinor`, `feeBearer`, `feeSettlement`) is stored on the ReturnRequest for finance reporting.
- Exchange-context seller-borne fees: Phase 1 = record-only (fields + seller queue + finance visibility; no wallet movement — consistent with outbound shipping today, where labels also do not debit wallets). Phase 2 **T9 — return/replacement logistics**: `DR SELLER:{walletId}:PAYABLE | CR PLATFORM:LOGISTICS_CLEARING`, exactly-once per (returnRequest, leg) via dedup key — the T8 PSP-fee pattern — posted when the platform books the leg, with a wallet-shortfall guard falling back to seller-arranged.
- Commission, payout statements and affiliate math **never touch fee money**: fees are logistics pass-through, not revenue.
- Replacement shipment tracking: `Shipment.orderId` is `@unique` today; Phase 2 relaxes it (or adds a `ReturnShipment`) when platform-booked replacement legs exist.

**Rejection/inspection notes:** rejection and inspection-failure already require a ≥ 4-char note (existing rule) — keep, and surface `inspectionNote` to the buyer. Store credit: not implemented; goodwill = cash via the existing refund chain.

### 5.7 Guards (server-side, all of them)

1. Cancel: C1 gate (CAS on `status = "paid"` + no fulfilment artefacts).
2. Return creation: status ∈ post-delivery set + window check + reason code check (incl. product opt-in gates for buyer-fault codes) + evidence check + open-request guard (any type, existing guard extended) + terminal states (existing).
3. Fees: bearer defaults by fault; seller override only toward generosity; amounts ≤ `returns.max_fee_minor`; commission/affiliate reversal excludes fee money; reimbursement requires `shipping_receipt` evidence.
4. Refund: existing approve-before-process ordering, cumulative cap, wallet sufficiency — untouched.
5. Frozen-untouched list: unpaid expiry sweep, 14d auto-receipt, 30d rating window, 48h seller SLA (display), 48h review moderation cron, review update flow, late-payment reconciliation.
6. Instant-cancel interlock: auto-process runs only when `orders.self_cancel_auto_refund` is true AND no non-mock provider is ON in `payments.providers.availability`; on interlock the cancellation still happens and the refund degrades to auto-approve + admin process (never blocks the cancel itself). **Refinement (2026-12-12):** the interlock's conclusion is unchanged — it is still necessary (the new money model changes where refund money comes from, not the missing PSP refund execution); once refund-capable adapters exist, its satisfying condition becomes "refund-capable adapter live and healthy", not merely "provider ON" — fail-closed stays.
7. Exchange guards: replacement variant same-product + same-price + active; stock soft-check at approval and hard re-check at dispatch; single-item-line orders only; inventory decrement at dispatch and restock-at-inspection are logged.

### 5.8 Buyer-facing copy (exact strings — only after the code enforces them)

**A. PDP** (replaces the current ShieldCheck line in `pdp/sections.tsx`):
> "Buyer protection — free cancellation before the seller starts packing. 7-day returns for damaged, wrong, missing or faulty items (photos required). Wrong size or colour? Exchange within 7 days — you cover replacement shipping. If the seller misses the shipping deadline, you can cancel for a full refund — we verify with the courier first."

**B. Checkout** (compact 4-line summary above the terms checkbox, `checkout.tsx`):
> - Free auto-cancel only before packing/label creation — instant refund.
> - No change-of-mind returns.
> - 7 days from delivery to request a return for wrong, missing, damaged or faulty items — unboxing/parcel photos required.
> - Wrong size or colour? Exchange within 7 days of delivery — buyer pays replacement shipping (subject to stock).
> - If the seller misses the shipping deadline, you can cancel for a full refund — we verify with the courier before processing it.
> - Refunds are released after the seller inspects the returned item.

**C. Return dialog** (`after-sales.tsx`), helper text:
> "Requests are reviewed by the seller within 48 hours. Photos of the item, the inner packaging and the outer parcel (waybill visible) are required. Refunds are released after the seller inspects the return."

**D. Cancel action** (order card/detail, visible only while `status = "paid"`):
> "Cancel order — free instant refund (only before the seller starts packing)." Delayed order (C4b): "Order delayed — cancel for a refund."

**E. Out-of-window / blocked escalation card**:
> "The 7-day self-serve return window for this order has closed. If the item is defective, Malaysian consumer law may still give you remedies within a reasonable time — contact support and we'll mediate with the seller."

**F. Seller commitment dialog** (ships with the performance subsystem, never before): exact owner copy from `upload/NOMOFEE-Cancel-Penalty.txt` §1 (Q4 decided 2026-12-12 — no additions, no omissions), with the fulfilment deadline value rendered from settings. No score claim until the performance subsystem enforces it (honesty rule).

(No statute/section numbers in UI copy until §8 verification passes.)

---

## 6. Implementation plan (for the later build session)

**Phase 0 — decisions:** resolve OD-1…OD-8 (§9). **COMPLETE.**

**Phases 1–3 — BUILT 2026-12-12** (schema + settings + all guards + the full UI suite; see `worklog.md` for the E2E evidence: verification-checklist scenarios exercised live against the running app). Remaining future work, exactly as specified: Phase 2 T9 logistics legs, ladder automation (ranking demotion / moderation reinstatement), `ReturnItem` multi-line upgrade path.

**Phase 1 — schema + settings + server:**

| Change | File(s) |
|---|---|
| Prisma: `ReturnRequest` + `reasonCode`, `faultParty`, `inspectedAt`, `inspectionNote`, `feeBearer`, `returnFeeMinor`, `redeliveryFeeMinor`, `feeSettlement`, `feeSettledAt`, `replacementVariantId`, `replacementDispatchedAt`; status vocabulary + `awaiting_return`, `inspecting`; `Product` + `allowChangeOfMind`, `requiresSerialEvidence`; `Refund` + nullable `returnRequestId` (F6); migration (all additive, defaulted — no data loss; historical rows show legacy free text) | `prisma/schema.prisma` + new migration |
| Settings: `returns.self_serve_window_days` (int, 7, clamp 1–30), `returns.allow_change_of_mind` (bool, false), `returns.allow_variant_exchange` (bool, **true**), `returns.max_fee_minor` (int, 2500, clamp 0–10000), `orders.self_cancel_auto_refund` (bool, true) | `src/lib/settings-registry.ts`, admin settings UI group "Returns & Cancellations" (incl. interlock effective-state display) |
| Buyer cancel endpoint (C1–C3) | new `src/app/api/me/orders/[orderNumber]/cancel/route.ts` (mirror `receive` route shape); reuse refund-process internals — extract a shared helper from `admin/refunds/[id]/process` rather than duplicating |
| PSP interlock helper | `src/lib/psp-availability.ts` — `isRealPspActive()` (any non-mock provider ON); imported by the cancel route + surfaced in admin settings UI |
| Return creation: new guards (status set, window, reasonCode, evidence) | `src/app/api/me/orders/[orderNumber]/return-request/route.ts` |
| Seller respond: `approve {requireReturn}`, `mark_received`, `inspect {pass|fail}` actions; cancel-type handling | `src/app/api/store/returns/[id]/respond/route.ts` (+ route rename/alias if actions grow) |
| Contract drift fix (`ReturnRequestBody.type`) | `src/lib/types/api-contract.ts` |
| Fallback logging for missing `deliveredAt` | window-guard helper (new `src/lib/returns-policy.ts` — single source of truth for reason codes, window math, evidence kinds; imported by all routes) |

**Phase 2 — UI:** buyer cancel button (`paid` only) on order cards/detail + confirmation modal; return dialog rework (reason select, per-kind photo upload, window countdown, policy helper); seller after-sales: new states + inspection actions + cost-bearer control; buyer escalation card for out-of-window; checkout policy block; PDP line swap.

**Phase 3 — copy + verification:** ship §5.8 strings, run §7 checklist, update `worklog.md`.

**Explicitly untouched:** `/api/cron/review-moderation`, review update flow, `/api/cron/expiry-sweep`, `/api/cron/order-maintenance`, `/api/cron/refund-reconcile`, admin refund process internals (only extracted/shared, not loosened).

---

## 7. Verification checklist (the prompt's six scenarios, mapped to repo conventions)

Run order: `bun run lint` → `bunx tsc -p tsconfig.ci.json --noEmit` → `NMF_RELEASE_BUILD_NO_TSC=1 bun run build:preview` → `bun run preview:start` → agent-browser golden path on `/`.

| # | Scenario | Expected |
|---|---|---|
| 1 | `paid`, unpacked order → buyer cancel | 200; order `cancelled`; refund `processed` (ledger T5); restock; voucher restore; PaymentIntent `refunded` |
| 2 | `processing`/`shipped` order → buyer cancel | 409 self-cancel blocked; buyer offered cancellation request to seller instead |
| 3 | Return with `change_of_mind` (default settings) | 400 `REASON_NOT_ALLOWED` |
| 4a | `deliveredAt + 6d 23h` → return submit | accepted |
| 4b | `deliveredAt + 7d 1m` → return submit | rejected; escalation card shown |
| 4c | Order auto-received at `deliveredAt + 14d`, return attempted at +20d | rejected (14d auto-receipt does NOT extend the window) |
| 5 | Return without all required evidence kinds | 400 with per-kind errors |
| 6 | Post-delivery auto-refund audit | grep-proof: no path outside admin process route moves refund money; no cron touches `ReturnRequest`/`Refund` |
| 7 | Unpaid order cancel attempt | 409 "awaiting payment" |
| 8 | Duplicate request while one is open (any type) | 409 `RETURN_EXISTS` |
| 9 | Seller flips bearer to buyer on a seller-fault reason / sets fee above `returns.max_fee_minor` | 409 `FEE_POLICY` rejected (generosity is one-directional; cap enforced) |
| 10 | Seller-fault return + `shipping_receipt` → refund filed | T5 amount = item portion + receipted fee; commission & affiliate reversal computed on item portion only; breakdown recorded on ReturnRequest |
| 11 | `wrong_variant_ordered` exchange with `returns.allow_variant_exchange` = false | 400 `REASON_NOT_ALLOWED` |
| 12 | Interlock: flip a non-mock provider ON in `payments.providers.availability` → instant cancel | Order still cancels; refund auto-approved but NOT auto-processed; admin queue shows it; warning logged; setting value unchanged |
| 13 | Seller approves a cancel-type request on a `shipped` order | 409 — "parcel in transit"; only request_info/reject/wait offered |
| 14 | Variant exchange approval with replacement variant at zero stock | 409 `OUT_OF_STOCK` at approval; re-check blocks dispatch if stock sells out before dispatch |
| 15 | Exchange on a multi-item-line order / different-price variant | 400 — single-line, same-price variants only (Phase 1) |

---

## 8. Legal notes (Malaysia) — verify before citing in UI

- **CPA 1999 "Part IVA"**: to our knowledge Part IVA (inserted by the 2010 amendment) covers **unfair contract terms**, not goods remedies. The implied guarantees for goods (correspondence with description, acceptable quality, fitness for purpose) live in **Part II** (ss 31–38 area), with rejection/refund remedies nearby. The *policy position* (latent defect claims stay open "for a reasonable time" via support escalation) is sound — but the citation in the source prompt is likely mis-anchored.
- **"Consumer Protection (Electronic Trade Transactions) Regulations 2024, Reg. 5"**: the principal regulations are the **2012** instrument (disclosure duties for online traders). A 2024 amendment may exist but "Reg. 5 = seller bears return cost on verified fault" could not be verified. We adopt the position as a **platform rule** (it is also just good practice) independent of the citation.
- **UI rule until verified:** buyer-facing copy says "Malaysian consumer law may still give you remedies — contact support" with **no** statute or section numbers. Route exact citations through counsel before adding them anywhere user-facing.
- The 7-day self-serve window is a **contractual marketplace policy**, not a statutory minimum — that is what makes the "strict but lawful" posture work: statutory remedies remain reachable via the escalation path.

---

## 9. Open decisions for the owner

| OD | Question | Recommendation |
|---|---|---|
| 1 | Pre-shipment cancel refund: full auto-process (system actor) vs auto-approve + admin process? | **DECIDED: full auto-process (system actor), single transaction** — see §5.1-C3. Safety valves: kill-switch `orders.self_cancel_auto_refund` (default true) + **automatic PSP interlock** (owner amendment: any non-mock provider ON → auto-degrades to admin process, zero manual steps — replaces the earlier manual "re-gate before go-live" step) + wallet-shortfall 409 fallback to the C4 request path |
| 2 | Cancel-request vehicle: `ReturnRequest { type: "cancel" }` vs new model? | **DECIDED: reuse `ReturnRequest { type: "cancel" }`** — zero parallel machinery (seller inbox, thread, escalation/mediation, duplicate guard all work); single `/cancel` endpoint auto-selects instant vs request path by status (§5.1-C2/C4); cancel-type restricted to approve/reject/request_info |
| 3 | Per-item returns? | Keep order-level (no `ReturnItem`) — matches today; revisit if multi-line returns needed |
| 4 | Final reason-code list + buyer-facing labels? | **REVISED ×2:** six-code fault taxonomy per §5.2 — seller-fault `defective` / `wrong_item` / `missing_item` / `transit_damaged` (always allowed, in window + evidence); buyer-fault `wrong_variant_ordered` (exchange only — **default ON** via `returns.allow_variant_exchange`, owner amendment; seller approval + stock are the gates, no per-product flag in Phase 1) and `change_of_mind` (double-gated, default OFF). `faultParty` derived from code, stored for finance |
| 5 | Window constant: settings key vs hardcoded? | Settings key `returns.self_serve_window_days`, default 7 (matches newer registry conventions like `affiliate.review_days`) |
| 6 | `partially_refunded` orders: returnable? | Keep blocked (current behaviour) — refund continuation goes through the seller/admin chain |
| 7 | Batch/serial evidence applicability? | Per-product `requiresSerialEvidence`, default false |
| 8 | Store credit? | Out of scope — no buyer credit infrastructure; goodwill stays cash |
| 9 | Buyer-borne exchange fee settlement: pure off-platform vs platform-recorded hybrid vs fee PaymentIntent? | **DECIDED: platform-recorded, party-settled hybrid** (§5.6) — agreement + fee fields + `feeSettledAt` on-platform; the small money settles directly. Refund-context buyer-borne costs need no buyer→seller payment at all (buyer pays own courier / net deduction). Upgrade path: fee payment intent if volumes justify |
| 10 | Seller-borne fee auto-deduction mechanics? | **DECIDED, phased** (§5.6): Phase 1 — refund-context fees ride the existing T5 (top-up/deduction, commission excluded); exchange-context = record-only. Phase 2 — T9 `DR SELLER:PAYABLE \| CR LOGISTICS_CLEARING` (T8 pattern) auto-posted when the platform books the leg |
| 11 | Exchange price deltas (replacement costs more/less than ordered)? | **Phase 1: same-price variants only** (server-enforced) — deltas need buyer-pays-more rails that don't exist; sellers handle deltas manually via request_info. Revisit with fee payment intents |
| 12 | Per-product exchange opt-out for final-sale/hygiene items? | Deferred — seller approval is the Phase 1 control (reject with reason); add `exchangeBlocked` flag only if sellers demand it |

---

## 10. Appendix — verified file reference index

- `prisma/schema.prisma` — Order (L735–845), Shipment (L847–871), OrderStatusHistory (L1012–1021), Refund (L1132–1149), PaymentReconciliation (L1161–1192), Dispute (L1218–1237), ReturnRequest (L1243–1271), ReturnMessage (L1273–1284)
- `src/lib/api.ts` — `transitionOrder`
- `src/lib/inventory-release.ts` — unpaid release/restock/voucher-restore machinery
- `src/lib/expiry-sweep.ts` — unpaid expiry
- `src/lib/order-completion.ts` + `src/app/api/cron/order-maintenance/route.ts` — 14d/30d windows
- `src/app/api/cron/review-moderation/route.ts` — 48h review auto-approve (frozen)
- `src/lib/psp-refund.ts` + `src/app/api/cron/refund-reconcile/route.ts` — system-refund precedent
- `src/app/api/me/orders/[orderNumber]/return-request/route.ts` — current return creation + guards
- `src/app/api/me/orders/[orderNumber]/receive/route.ts` — route shape to mirror for cancel
- `src/app/api/store/orders/[id]/{fulfill,ship,deliver,label,refund-request}/route.ts` — fulfilment signals + seller refund filing
- `src/app/api/store/returns/[id]/respond/route.ts` — seller decision machine
- `src/app/api/me/returns/[id]/{cancel,escalate,message}/route.ts` — buyer return actions
- `src/app/api/admin/refunds/[id]/{approve,process,reject}/route.ts` — money movement (the only one)
- `src/app/api/admin/returns/[id]/resolve/route.ts` — mediation
- `src/lib/settings-registry.ts` — settings surface
- `src/components/shopper/pdp/sections.tsx`, `src/components/shopper/checkout.tsx`, `src/components/shopper/me-hub.tsx`, `src/components/shopper/after-sales.tsx`, `src/components/seller/after-sales.tsx`, `src/components/seller/orders.tsx`, `src/components/admin/after-sales.tsx` — UI surfaces
- `docs/finance-refund-policy.md`, `docs/late-payment-refund-runbook.md`, `performance/security-remediation.md` (F-16) — policy lineage

---

## 11. Honest audit log (2026-12-10)

Independent re-audit of this spec after the owner's two amendments (PSP interlock; variant-exchange default-on). Findings and dispositions:

| # | Severity | Finding | Disposition |
|---|---|---|---|
| F1 | HIGH | Draft C4 triggered the instant-refund chain on ANY seller-approved cancel — including `shipped` orders — violating the source prompt's "do not auto-refund a parcel that may already be handed over" | Fixed: cancel-approve valid only from `processing`; `shipped` → request_info/reject/wait (§5.1-C4) |
| F2 | HIGH | Exchange inventory mechanics were unspecified (no variant selection, no stock checks, no decrement/restock) | Fixed: `replacementVariantId` + soft/hard stock checks + InventoryLog on both legs (§5.5) |
| F3 | MED | Single `replacementVariantId` breaks on multi-item-line orders (order-level model, OD-3) | Phase 1 guard: single-line orders only; `ReturnItem` is the upgrade path |
| F4 | MED | Price-delta exchanges unaddressed (would need buyer-pays-more money rails) | Phase 1: same-price variants only (OD-11) |
| F5 | MED | Original kill-switch relied on a runbook step (human memory) — exactly the failure mode the owner feared | Superseded by the runtime PSP interlock (owner amendment); setting becomes grant, PSP state the condition; the interlock never mutates the setting |
| F6 | LOW | "Refund processed → return resolved" implied cross-track coupling with no link field (Refund has no returnRequestId) | Add nullable `Refund.returnRequestId`; auto-resolve on process; seller manual resolve stays as fallback |
| F7 | LOW | No path to close an `awaiting_return` when the buyer never ships back (and crons are frozen) | Seller close-with-required-note action; manual only |
| F8 | LOW | Evidence payload bounds: no per-kind count cap; multi-MB data-URLs stored in TEXT | Cap per-kind count (≤3); client-side downscale before upload; file-storage upgrade path |
| F9 | INFO | C3 refund is ledger-only (no PSP-side push) — wallet-mirror vs PSP sub-balance drift | Pre-existing platform-wide limitation (FIN-3a: NO marketplace refund pushes to PSP today); C3 is consistent with the existing admin process route; the interlock covers the interim; PSP-push for all refunds is already roadmap (`psp-refund.ts`) |
| F10 | LOW | Variant-exchange default-on loads every wrong-size request onto sellers; no per-product opt-out for final-sale/hygiene items | Accepted Phase 1 — seller approval IS the control (reject with reason); opt-out flag deferred (OD-12) |

**Amendments integrated (2026-12-10):** (1) PSP interlock auto-disables instant-cancel auto-refund when any non-mock provider is ON — zero manual steps, fail-closed, visible in admin UI; (2) `wrong_variant_ordered` exchanges enabled by default (buyer bears replacement cost, subject to seller approval + stock); `change_of_mind` remains double-gated default-OFF. Uniform 7-day window applies to all in-window reasons including variant exchange.

**What survived audit unchanged:** deliveredAt+7d anchor math; evidence gate design; two-track money design (ReturnRequest vs Refund); fee bearer matrix with T5-embedded settlement; hybrid off-platform settlement for buyer-borne exchange fees; all frozen invariants (no cron on returns/refunds, 48h review cron untouched).
