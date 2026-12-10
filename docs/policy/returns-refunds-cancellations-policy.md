# NOMOFEE — Strict, Inspection-Gated Cancellation, Return & Refund Policy

**Alignment Analysis + Implementation Specification (to be used later as the build spec)**

| | |
|---|---|
| **Status** | Draft — analysis complete; implementation NOT started |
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
- **C2 — Separate surface, one button, server-decided path.** Cancel is its own endpoint and its own UI action; it never touches the return-creation route. The endpoint auto-selects the path by status: the C1 gate passes → instant cancel (C3); the gate fails on `processing`/`shipped` → creates the seller-review cancellation request (C4) in the same call, so a single "Cancel order" button always does the right thing. `payment_pending` → 409 "awaiting payment — the order auto-expires within 30 minutes".
- **C3 — Refund on instant cancel (DECIDED: full auto-process, system actor).** Same transaction: order → `cancelled` (`cancelledAt`, history actor `shopper`, note "pre-shipment self-cancel"), restock with cumulative caps + voucher/coupon redemption restore (reuse the release machinery semantics for paid orders), commission/affiliate reversal, and a **system-initiated** `Refund` (`requestedBy: "system"`) auto-approved and processed via the existing process logic (ledger T5 `postRefund`, PaymentIntent flip). Precedent: `refund-reconcile` already executes system-actor refunds with idempotency + attempts. Rationale: at `paid` + unpacked there is no inspection question and no misdelivery risk — an admin gate adds latency without adding safety. Two safety valves: (1) **kill-switch setting** `orders.self_cancel_auto_refund` (default true) — when false, the instant path degrades to auto-approve + admin process; mandatory re-gate before real-PSP go-live (in sandbox the ledger entry IS the refund; real PSPs need an actual refund push that doesn't exist yet for marketplace refunds); (2) **wallet-shortfall fallback** — run the process route's ledger-truth wallet check first; on shortfall do NOT cancel, return 409 `CANNOT_AUTO_REFUND` and fall back to the C4 request path (preserves the never-move-money-you-can't-cover invariant).
- **C4 — Post-fulfilment (processing/shipped). No new model (DECIDED: reuse `ReturnRequest`).** When the C1 gate fails on a post-fulfilment status, the same `/cancel` endpoint creates `ReturnRequest { type: "cancel" }` and the existing seller respond machinery takes over (approve = trigger the C3 chain with seller actor; reject requires reason; request-info supported; escalation supported). Why reuse: the seller inbox + SLA chip, message thread, reject-with-required-reason, buyer escalation → `Dispute` → admin mediation, and the duplicate-open guard all exist; a dedicated `CancellationRequest` model would duplicate ~80% of that and create a second inbox sellers can ignore (real SLA risk for a time-sensitive request). The shared duplicate guard also automatically blocks contradictory requests (a return AND a cancel open on the same order).
- **C5 — Post-delivery.** Cancellation N/A — returns only (§5.2–5.4).

### 5.2 Return reasons (post-delivery only)

- Self-serve reason codes: `defective`, `wrong_item`, `missing_item`, `transit_damaged`. `change_of_mind` only when `returns.allow_change_of_mind` is true AND the product's `allowChangeOfMind` flag is true (both default false).
- Free-text description (≥ 10 chars) stays mandatory as supporting detail.
- Any other/unknown code → 400 `REASON_NOT_ALLOWED`.

### 5.3 Window

- Eligible statuses: `delivered`, `received`, `completed` (post-delivery only — `paid`/`processing`/`shipped` exit the return path, closing the owner-observed anomaly).
- Anchor: `deliveredAt ?? receivedAt ?? shippedAt`; reject when `now > anchor + returns.self_serve_window_days` (default 7, clamp 1–30). Every fallback from `deliveredAt` is logged (`console.warn` with order id) and is conservative (never extends).
- Out-of-window: block self-serve submission; show the escalation card (§5.8-E) — existing mediation path + statutory note. Never "rights waived" wording.

### 5.4 Evidence gate

- `evidenceJson`: array of `{ kind: "fault_item" | "outer_parcel" | "inner_packaging" | "batch_serial", media: <data-url> }`.
- Required at creation: `fault_item` (≥ 1), `outer_parcel`, `inner_packaging`; `batch_serial` only when `Product.requiresSerialEvidence` (default false).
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

### 5.6 Cost responsibility

- `ReturnRequest.returnShippingBearer` ∈ `seller | buyer`, default `buyer`.
- On verified fault or mismatch (reasons `defective`, `wrong_item`, `missing_item`, `transit_damaged` confirmed by inspection), the seller sets `seller` — platform rule, adopted regardless of the pending statute verification (§8).
- Rejection and inspection-failure already require a ≥ 4-char note (existing rule) — keep, and surface `inspectionNote` to the buyer.
- Store credit: not implemented; goodwill = cash via the existing refund chain.

### 5.7 Guards (server-side, all of them)

1. Cancel: C1 gate (CAS on `status = "paid"` + no fulfilment artefacts).
2. Return creation: status ∈ post-delivery set + window check + reason code check + evidence check + open-request guard (any type, existing guard extended) + terminal states (existing).
3. Refund: existing approve-before-process ordering, cumulative cap, wallet sufficiency — untouched.
4. Frozen-untouched list: unpaid expiry sweep, 14d auto-receipt, 30d rating window, 48h seller SLA (display), 48h review moderation cron, review update flow, late-payment reconciliation.

### 5.8 Buyer-facing copy (exact strings — only after the code enforces them)

**A. PDP** (replaces the current ShieldCheck line in `pdp/sections.tsx`):
> "Buyer protection — free cancellation before the seller starts packing. 7-day return window from delivery for damaged, wrong, missing or faulty items (photos required)."

**B. Checkout** (compact 4-line summary above the terms checkbox, `checkout.tsx`):
> - Free auto-cancel only before packing/label creation — instant refund.
> - No change-of-mind returns.
> - 7 days from delivery to request a return for wrong, missing, damaged or faulty items — unboxing/parcel photos required.
> - Refunds are released after the seller inspects the returned item.

**C. Return dialog** (`after-sales.tsx`), helper text:
> "Requests are reviewed by the seller within 48 hours. Photos of the item, the inner packaging and the outer parcel (waybill visible) are required. Refunds are released after the seller inspects the return."

**D. Cancel action** (order card/detail, visible only while `status = "paid"`):
> "Cancel order — free instant refund (only before the seller starts packing)."

**E. Out-of-window / blocked escalation card**:
> "The 7-day self-serve return window for this order has closed. If the item is defective, Malaysian consumer law may still give you remedies within a reasonable time — contact support and we'll mediate with the seller."

(No statute/section numbers in UI copy until §8 verification passes.)

---

## 6. Implementation plan (for the later build session)

**Phase 0 — decisions:** resolve OD-1…OD-8 (§9). Recommended defaults are embedded in §5.

**Phase 1 — schema + settings + server:**

| Change | File(s) |
|---|---|
| Prisma: `ReturnRequest` + `reasonCode`, `inspectedAt`, `inspectionNote`, `returnShippingBearer`; status vocabulary + `awaiting_return`, `inspecting`; `Product` + `allowChangeOfMind`, `requiresSerialEvidence`; migration (all additive, defaulted — no data loss; historical rows show legacy free text) | `prisma/schema.prisma` + new migration |
| Settings: `returns.self_serve_window_days` (int, 7, clamp 1–30), `returns.allow_change_of_mind` (bool, false) | `src/lib/settings-registry.ts`, admin settings UI group "Returns & Cancellations" |
| Buyer cancel endpoint (C1–C3) | new `src/app/api/me/orders/[orderNumber]/cancel/route.ts` (mirror `receive` route shape); reuse refund-process internals — extract a shared helper from `admin/refunds/[id]/process` rather than duplicating |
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
| 1 | Pre-shipment cancel refund: full auto-process (system actor) vs auto-approve + admin process? | **DECIDED: full auto-process (system actor), single transaction** — see §5.1-C3. Safety valves: kill-switch `orders.self_cancel_auto_refund` (default true; re-gate before real-PSP go-live) + wallet-shortfall 409 fallback to the C4 request path |
| 2 | Cancel-request vehicle: `ReturnRequest { type: "cancel" }` vs new model? | **DECIDED: reuse `ReturnRequest { type: "cancel" }`** — zero parallel machinery (seller inbox, thread, escalation/mediation, duplicate guard all work); single `/cancel` endpoint auto-selects instant vs request path by status (§5.1-C2/C4); cancel-type restricted to approve/reject/request_info |
| 3 | Per-item returns? | Keep order-level (no `ReturnItem`) — matches today; revisit if multi-line returns needed |
| 4 | Final reason-code list + buyer-facing labels? | As §5.2; labels: "Damaged / faulty", "Wrong item", "Missing item", "Damaged in transit" |
| 5 | Window constant: settings key vs hardcoded? | Settings key `returns.self_serve_window_days`, default 7 (matches newer registry conventions like `affiliate.review_days`) |
| 6 | `partially_refunded` orders: returnable? | Keep blocked (current behaviour) — refund continuation goes through the seller/admin chain |
| 7 | Batch/serial evidence applicability? | Per-product `requiresSerialEvidence`, default false |
| 8 | Store credit? | Out of scope — no buyer credit infrastructure; goodwill stays cash |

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
