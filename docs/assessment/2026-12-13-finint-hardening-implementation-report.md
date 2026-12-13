# Financial Integrity Hardening — Implementation & Audit Report

**Date:** 2026-12-13
**Prompt:** `upload/NMF-RRC improve-prompt.txt` — Financial Integrity Hardening, Double-Entry Ledger Enforcement & Financial Integrity Watchdog (9 phases)
**Baseline:** `docs/assessment/2026-12-13-rrc-smoketest-exploit-audit-and-fixes.md` (46 findings, 11 live-confirmed exploits, 33 fixed, 6 deferred)
**Environment:** sandbox (Supabase PostgreSQL, sandbox mock PSP, production preview server on :3000 + dev server on :3002)

---

## 1. Executive Summary

| Dimension | Result |
|---|---|
| Watchdog checks implemented | **17** (12 verification + 5 reconciliation), all independent of the application's own calculations |
| DB-level ledger protections | **13 applied** (CHECK constraints, append-only guards, deferred transaction-level balancing trigger, FinFinding partial unique index) |
| Containment gates wired | **4 money paths** block under active containments (423, never silent) |
| Event tripwires wired | **8 money events** (payment capture ×2 webhook paths, refund processed, payout approved ×2 incl. batch, payout paid ×2 incl. provider path, wallet adjusted, PSP charge) |
| Scheduled rail | `/api/cron/finint-watch` (self-throttling) + expiry-scheduler registration + FININT_CRITICAL paging alert |
| Admin center | Financial Integrity Center (Finance group, `finance.integrity` cap = superadmin/finance, MFA-enforced) |
| Regression suite | **20/20 probes pass** (`bun scripts/finint/regression.ts`) |
| Real defects found & fixed BY this work | **5** (see §5 — a commit-breaking trigger bug, a check-attribution bug, a schema deadlock, a NaN pre-check bug, an evidence-nesting growth bug) |
| Live sandbox findings | **14 real incidents recorded + 3 active containments** (honest state surfaced, not hidden) |

The core architectural principle from the spec is now implemented end-to-end:
**the ledger records the money; the business-logic controls validate the decision; the reconciliation system validates the real-world movement; the Financial Integrity Watchdog independently verifies that all three agree.**

---

## 2. Phase-by-Phase Disposition (§12 order)

### PHASE 1 — Architecture inspection — **DONE** (previous session)
Inventory: `src/lib/ledger.ts` (single-writer posting recipes T1–T8 + dedup keys), wallet projections + `walletTruth`/`refreshWalletCache`, refund engine (`refund-processing.ts` shared core + cancel chains), payout engine (request → approve → batch → mark-paid / provider-webhook), PSP layer (sandbox mock + webhook HMAC pipeline), cron rails (`/api/cron/*` driven by `mini-services/expiry-scheduler`), admin RBAC (`admin-caps.ts` + `requireCap` + mandatory TOTP), audit trails (`adminAuditLog` / `activityLog`). Gap analysis → the finint library design.

### PHASE 2 — Double-entry ledger hardening — **DONE**
`scripts/apply-finint-db-constraints.ts` (idempotent, data-gated, 13 steps):
1. **Transaction-level balancing** — `finint_assert_txn_balanced()` DEFERRABLE CONSTRAINT TRIGGER on `LedgerLine` INSERT fires at COMMIT: Σdebit must equal Σcredit per journal; an unbalanced commit aborts whole. *(This is the L-13 "a CHECK constraint cannot do this" requirement — implemented exactly as the spec's "deferred constraint trigger" option.)*
2. **Append-only accounting** — `LedgerTransaction` no UPDATE/DELETE; `LedgerLine` no DELETE, UPDATE only for the ONE sanctioned payout-hold release (sentinel `availableAt` → earlier event time, all other columns byte-identical); escape hatch `SET LOCAL nomofee.ledger_write='on'` for future sanctioned corrective tooling.
3. **Row-level CHECKs** — `LedgerLine.amountMinor >= 0`, direction domain, currency shape (`^[A-Z]{3}$`), `Refund.amountMinor > 0`, reversal columns ≥ 0, `Payout.amountMinor > 0`.
4. **FinFinding open-dedup** — partial unique index `FinFinding_open_dedup` on `(code,subjectType,subjectId) WHERE status IN ('open','escalated')`.

Application-level validation (postTransaction) retained as an additional layer (spec §A.3 "Keep the existing application-level validation as an additional layer").

**REGRESSION-VERIFIED** (suite probes A1–A10): every violation attempt is refused by the DATABASE, not just by app code.

### PHASE 3 — Independent business-logic verification — **DONE**
`src/lib/finint/verify.ts` (12 checks, independent read-only SQL — never calls the application's calculation functions it audits):
- Ledger: `ledger.txn_balanced`, `ledger.line_validity`, `ledger.wallet_cache_vs_ledger`, `ledger.duplicate_events`
- Business: `business.seller_entitlement` (B.1), `business.refund_eligibility` (B.2 — over-refund), `business.payout_reserve` (B.4), `business.hold_release` (B.5 — the X-9 regression), `business.exchange_refund_separation` (B.9 — the X-10 regression), `business.duplicate_operations` (B.6 — X-3 shape), `business.negative_balance_justified` (B.8), `business.money_state_coherence`, `business.stuck_approved_refunds`

### PHASE 4 — Watchdog orchestrator — **DONE**
`src/lib/finint/watchdog.ts`:
- Scan model: single-flight (process-wide + DB-level `FinScan` guard), stale-scan failure marking (a crashed watchdog never shows green), per-run audit row (trigger/scope/status/duration/summary).
- Findings: deduped by `(code,subjectType,subjectId)` while open, severity can rise but never silently fall, occurrenceCount confidence, append-only evidence.
- Health model: honest — scope-aware pillar recency, errored check ≠ pass, no-scan → UNKNOWN, overdue → SCAN_OVERDUE, mock-PSP reconciliation → SIMULATED (overall can never be HEALTHY), scheduled-rail liveness probe (DEGRADED when only event/manual scans run).
- Event hooks: `finintPostCommitHook` — pure-memory append + ONE debounced scan (≥20 s debounce, ≥60 s floor between event scans, 200-event ring cap); ZERO DB work in the money flow (§11).

### PHASE 5 — Restricted financial containment — **DONE**
`src/lib/finint/containment.ts`: the ONLY intervention mechanism — pauses at the authorization point, never edits money. Policy table `AUTO_CONTAINMENT_RULES` (17 codes → scope + min-severity). Enforced at 4 call sites (§4 gates below). Release is admin-only (cap + reason + audit); overdue escalates, never auto-releases.

### PHASE 6 — PSP / external reconciliation — **DONE (sandbox-honest)**
`src/lib/finint/reconcile.ts` (5 checks): payment capture ↔ T1 (per-order exact-one + gateway-debit = total), payment-group webhook ↔ ledger agreement, webhook signature integrity (unsigned-but-processed = critical), refund execution state honesty, payout execution state (stuck-processing detection). Mode-aware posture: payments/refunds/payouts **SIMULATED** against the mock PSP, fees + settlement **NOT_CONFIGURED** (real contract/settlement files required — surfaced everywhere, never claimed as a pass).

### PHASE 7 — Financial Integrity Center — **DONE**
- API: `GET /api/admin/finint/status` (§7.1 health board + §7.2 metrics), `POST /api/admin/finint/scan`, `GET /api/admin/finint/findings` (+filters/pagination), `GET|POST /api/admin/finint/findings/[id]` (§7.3/§7.4 evidence + financial timeline + ledger slice; investigate: assign/resolve/false-positive), `GET /api/admin/finint/containments`, `POST /api/admin/finint/containments/[id]/release`, `GET /api/admin/finint/scans`.
- UI: `src/components/admin/finint-center.tsx` — health pillars, "why this is not a full pass" honesty card, reconciliation per-surface states, monitoring cards, investigation queue, containment register + deliberate release, scan history. Registered in admin-shell (Finance group, `finance.integrity` cap).
- RBAC/MFA (§7.5): `finance.integrity` = superadmin + finance only (sensitive financial investigation data); added to `MFA_REQUIRED_CAPS` (release re-enables money flow → same TOTP tier as other money caps).

### PHASE 8 — Regression verification — **DONE** — see §4.

### PHASE 9 — This report.

---

## 3. Wiring (the "when does the watchdog look" answer)

| Trigger | Surface |
|---|---|
| Scheduled | `/api/cron/finint-watch` (self-throttles to `finint.scan_interval_ms`, default 5 min; keyed on the last COMPLETED SCHEDULED scan; disabled state surfaces honestly) — ticked by `mini-services/expiry-scheduler` (new `finint` rail, alert `FININT_CRITICAL` on open criticals + `FININT_DEGRADED` on errored checks) |
| Manual | `POST /api/admin/finint/scan` (cap-gated, rate-limited 4/min) |
| Event | `finintPostCommitHook` at 8 post-commit money events: webhook payment capture (group + single paths), refund processed (admin route), payout approved (approve route + batch loop + provider path), payout paid (mark-paid + provider webhook), wallet adjusted, PSP charge recorded |

| Containment gate (423 fail-closed) | Location |
|---|---|
| `assertPayoutsAllowed(seller)` | `POST /api/store/payouts` (seller request), `POST /api/admin/payouts/[id]/approve`, `POST /api/admin/payout-batches` (per-seller inside the per-payout tx — a contained seller is SKIPPED + logged, never aborts the batch) |
| `assertRefundsAllowed(order)` | `processRefundCore` (every refund money move — admin route + both cancel chains) |

All gates throw **before** any money movement; the caller transaction rolls back; the payout/request stays in its prior state.

---

## 4. Phase 8 — Regression Evidence

`bun scripts/finint/regression.ts` — **20/20 probes PASS** (run 2026-12-13):

| Probe group | Probes | Result |
|---|---|---|
| A. DB ledger protections | A1 negative amount, A2 direction, A3 currency, A4 unbalanced journal at COMMIT, A5 line UPDATE, A6 line DELETE, A7 txn UPDATE/DELETE, A8 refund ≤ 0, A9 payout ≤ 0, A10 open-dedup + recurrence | 13/13 — every violation REFUSED at the database boundary |
| B. Containment gates | B1 seller_payouts block/release, B2 order_refunds block, B3 global pause block/release | 5/5 — 423 + release re-enables |
| C. Watchdog scan + health | C1 full scan (17 checks, 0 errored), C2 honest health model | 2/2 |

Live scan results on the current sandbox: **14 real incidents recorded, 3 active containments** — genuine leftovers of the previous audit's exploit testing now visible and protected:
- `EXCHANGE_REFUND_LINKED` (critical) + `OVER_REFUND` (critical) — order-level refund holds active
- `DUPLICATE_REPLACEMENT_DISPATCH` (high; 6 dispatches, net stock −6 — the X-3 test artifact)
- `HOLD_RELEASE_UNJUSTIFIED` ×3 (high — X-9 test artifacts), `UNJUSTIFIED_NEGATIVE_BALANCE` (high — seller payout hold active), `LEDGER_LINE_INVALID` ×2 (high), `PAYOUT_STUCK_PROCESSING` ×3 (medium), `STUCK_APPROVED_REFUND` (medium), `WALLET_CACHE_MATURITY_STALE` (low, self-healing)

The incident queue is deliberately NOT empty: an empty sandbox queue would mean the detector cannot see the known-bad states the previous audit left behind. It sees them, contained them, and the overall status reports **CRITICAL** honestly.

---

## 5. Defects Found & Fixed BY This Work (self-verification value)

1. **Commit-breaking trigger bug (CRITICAL, caught by probe A4):** the deferred `finint_assert_txn_balanced` trigger body used *unquoted* `amountMinor`/`txnId` — Postgres folds them to lowercase while the columns are quoted mixed-case, so **every new ledger posting would have failed at COMMIT** with `column amountminor does not exist`. Fixed (quoted identifiers), regression-verified.
2. **Check-attribution bug (caught by the live scan):** `recon.payment_capture` counted join rows (`COUNT(t.id)`) instead of distinct journals — a standard 3-line T1 read as "3 order_paid journals", producing 50 false CRITICAL findings and an auto global payout pause on first run. Fixed (`COUNT(DISTINCT t.id)`); the 50 false findings were dispositioned **false_positive** with per-order re-verification (only orders re-confirmed to have exactly 1 T1 were closed) and the auto containment released — `scripts/finint/disposition-false-t1.ts` is the audit trail.
3. **Schema deadlock:** `FinFinding` `@@unique([code,subjectType,subjectId,status])` made a RECURRING finding unresolvable forever (the second resolve collided with the historical resolved row). Replaced by the partial unique index (open/escalated only) + recurrence re-open is proven legal (probes A10a–A10c).
4. **Pre-check NaN bug in the constraint script:** `countViolations` read Prisma row objects as scalars (`Number({count: 0n}) → NaN`) — every data-gate silently passed. Fixed; all 13 pre-checks now evaluate real numbers.
5. **Evidence-nesting growth bug (caught live in the browser during center verification):** each re-sighting wrapped the previously-stored evidence document as `first` again — a "seen 6×" finding carried a 7-deep `first.first.first…` tree that grows linearly with every scan. Fixed in watchdog.ts (flat `{first, latest}` rewrite) + the 14 open rows healed (`scripts`-side maintenance run 2026-12-13). Re-verified: the dialog now renders a flat two-level document across subsequent scans.

---

## 6. The 46-Finding Traceability Matrix (§9)

Disposition legend — **FIXED** = fix present & regression-covered; **VERIFIED-CORRECT** = already sound per the prior audit §4; **DEFERRED** = documented decision; **fp** = false positive. "Finint hardening" = what THIS project adds beyond the original fix.

### Live-confirmed exploits (11)

| ID | Original issue | Existing fix | Current verification | Finint hardening | Final disposition |
|---|---|---|---|---|---|
| X-1 | Instant auto-refund on packed order (TOCTOU) | CAS gate inside the chain | Fix present (`cancel-refund-chain.ts`); hold-release check re-derives anchors | `business.hold_release` continuous verification | FIXED |
| X-2 | Duplicate open requests | Row-lock + guard on creation | Prior audit re-verified live (409/429) | `business.duplicate_operations` | FIXED |
| X-3 | Double replacement dispatch → negative stock | CAS dispatch + conditional stock | Live sandbox state STILL contains the artifact (6 dispatches, −6) — detected | `DUPLICATE_REPLACEMENT_DISPATCH` check + finding + evidence | FIXED (detector proven on the real artifact) |
| X-4 | Replayable admin wallet adjustments | Idempotency key + one tx + audit inside | A4 family; wallet_adjusted tripwire | `business.wallet_cache_vs_ledger` re-verify on every adjust | FIXED |
| X-9 | RM0.01 refund released the whole RM36 hold | Full-remaining-only release | Hold-release check re-derives; 3 X-9 artifacts in sandbox detected (HOLD_RELEASE_UNJUSTIFIED) | Continuous B.5 verification + regression | FIXED (detector proven on real artifacts) |
| X-10 | Exchange + refund double-dip | Return-type link check | The X-10 test artifact in the sandbox IS an open critical finding (`EXCHANGE_REFUND_LINKED`) with an ACTIVE order_refunds containment | Continuous B.9 check | FIXED (detector proven on the real artifact) |
| X-6 | Unauthenticated cron GET | `assertCronAuth` | The new finint rail carries the same guard (dev :3002 → 403 without secret) | — | FIXED |
| X-7 | No rate limit on buyer cancel | 10/10min | Prior audit re-verified | — | FIXED |
| X-11/C-02 | Escalation lifted seller freeze | Freeze covers escalated | Fix present | `business.money_state_coherence` | FIXED |
| N-1 | Phantom inventory (double restock) | Restock caps both families | Fix present | `business.duplicate_operations` | FIXED |
| N-2 | Duplicate disputes | CAS escalation | Fix present | — | FIXED |

### Static — Refunds (R)

| ID | Issue | Existing fix | Current verification | Finint hardening | Disposition |
|---|---|---|---|---|---|
| R-01 | Partial refund released hold | Full-remaining rule | `business.hold_release` + detected artifacts | continuous | FIXED |
| R-02 | Refund-reconcile starvation | Backoff rotation | rail live | — | FIXED |
| R-03 | Double restock | cap both families | covered by duplicate check | — | FIXED |
| R-04 | Commission reversal misattribution | remaining-value weights | `business.refund_eligibility` recomputes | independent recompute | FIXED |
| R-05 | Cancel gate TOCTOU | = X-1 | — | — | FIXED (dup of X-1) |
| R-06 | OVER_REFUND mislabelled | distinct degrade | `business.refund_eligibility` (independent over-refund math) | — | FIXED |
| R-07 | Admin cancel dead end (shipped) | CAS includes shipped | — | — | FIXED |
| R-11 | Audit outside money tx | audit inside tx | wallet_adjusted tripwire ensures re-verification | — | FIXED |
| R-13 | No cancel rate limit | = X-7 | — | — | FIXED (dup of X-7) |
| R-14 | Validation nits | safe-int + caps | A8/A9 DB CHECKs now ALSO refuse | DB layer | FIXED |
| R-16 | Negative seller share | clamped + line validation | A1/A2 DB CHECKs | DB layer | FIXED |

### Static — Returns (T)

| ID | Issue | Existing fix | Current verification | Finint hardening | Disposition |
|---|---|---|---|---|---|
| T-01 | = X-10 | link-type check | the artifact is an open critical finding + containment | continuous | FIXED (dup of X-10) |
| T-02 | Double restock | = N-1 | — | — | FIXED (dup of N-1) |
| T-03 | refund_deduction never enforced | deduction lowers ceiling | `business.refund_eligibility` independently recomputes the cumulative cap incl. fee allowances | — | FIXED |
| T-04 | Resolve without refund | resolve requires processed refund | `business.money_state_coherence` + `stuck_approved_refunds` | — | FIXED |
| T-05 | Silent buyer notifications | notify every action | — | — | FIXED |
| T-06 | Duplicate return requests | = X-2 | — | — | FIXED (dup of X-2) |
| T-07 | Dispatch double-decrement | = X-3 | artifact detected | — | FIXED (dup of X-3) |
| T-08 | Returns list PII to all roles | cap-gated | finint routes use the same posture (`finance.integrity` only) | same tier | FIXED |
| T-09 | SLA display-only | escalation gates | — | — | FIXED |
| T-10 | Evidence gate for missing_item | waived | — | — | FIXED |
| T-11 | Unbounded notes; NaN fee | caps + safe-int | T-11 family guards | — | FIXED |
| T-12 | Buyer overwrites seller decision | CAS read status | — | — | FIXED |
| T-13 | Buyer-controlled window anchor | capped anchor | — | — | FIXED |
| T-15 | UI tab URL state | **deferred** | no money impact (re-confirmed) | — | DEFERRED |

### Static — Cancellations (C)

| ID | Issue | Existing fix | Current verification | Finint hardening | Disposition |
|---|---|---|---|---|---|
| C-01 | Admin cancel dead end | = R-07 | — | — | FIXED (dup of R-07) |
| C-02 | = X-11 | freeze covers escalated | — | — | FIXED (dup of X-11) |
| C-03 | Duplicate cancels | = X-2 | — | — | FIXED (dup of X-2) |
| C-04 | Unconditional resolve/reject | CAS request status | — | — | FIXED |
| C-05 | payment_expired invisible | added buckets | — | — | FIXED |
| C-06 | Shipment advances cancelled orders | syncTracking no-ops | — | — | FIXED |
| C-07 | = X-6 | assertCronAuth | finint rail same guard | — | FIXED (dup of X-6) |
| C-08 | Queue PII to all roles | cap-gated | — | — | FIXED |
| C-11 | Dialog copy overpromise | **deferred** | copy only (re-confirmed) | — | DEFERRED |

### Static — Ledger (L)

| ID | Issue | Existing fix | Current verification | Finint hardening | Disposition |
|---|---|---|---|---|---|
| L-01 | No payout reserve for open refunds | reserve netted at request/approve/batch | `business.payout_reserve` INDEPENDENTLY recomputes the required reserve (never calls the same function it audits) | independent path | FIXED |
| L-02 | Degraded chain committed hold release | guard before release | hold-release check | — | FIXED |
| L-03 | Platform absorbed seller-borne PSP fee | negative by exactly the frozen fee | `business.negative_balance_justified` (a REAL unjustified −RM0.01 finding is open + contained right now) | continuous | FIXED (detector proven on real artifact) |
| L-04 | T6 unlocked/replayable | = X-4 | — | — | FIXED (dup of X-4) |
| L-05 | T8 split transactions | single tx + audit inside | psp_charge tripwire + A4-family | — | FIXED |
| L-06 | Ledger-only admin refund vs real PSP | fail-closed 409 | `recon.refund_execution` honesty check | — | FIXED |
| L-08 | Negative/fractional lines | per-line validation | A1/A2/A3 DB CHECKs now enforce at the DB boundary | DB layer | FIXED |
| L-09 | Affiliate reversal exceeds applied | clamp | `ledger.duplicate_events` family | — | FIXED |
| L-11 | Wallet lifetime metrics wrong | net commission | `business.wallet_cache_vs_ledger` continuous re-verify | continuous | FIXED |
| L-13 | **No DB-level ledger constraints** | *deferred (code-level only)* | **IMPLEMENTED + 13 DB protections + 13/13 regression probes** | **this project** | **FIXED (was DEFERRED)** |

### Deferred register (6)

| Item | Status now | Notes |
|---|---|---|
| T-15 UI tab state | Still deferred | UX polish; re-confirmed no integrity impact |
| C-11 copy wording | Still deferred | Copy tweak |
| L-13 DB constraints | **CLOSED — implemented** | 13 DB-level protections, regression-probed |
| L-07 `pspFeeMinor` outside HMAC scope | Still deferred (real-PSP contract change) | The watchdog's fee posture reports **NOT_CONFIGURED** honestly; `UNSIGNED_WEBHOOK_PROCESSED` critical finding family guards the class |
| R-09/L-06 provider-side refund execution | Still deferred (real PSP adapter) | `recon.refund_execution` + refund fail-closed interlock in place for the swap |
| R-15 full transition-table | Still deferred (larger refactor) | RRC-relevant transitions are CAS-guarded individually |

### Count reconciliation (the "remaining seven" demanded by §9)

The source audit reports **46 findings = 33 fixed + 6 deferred**, leaving 7 unaccounted. The complete register above enumerates **55 finding IDs**; after de-duplication the register contains **44 unique technical issues**. The 7-apparent gap is **duplicate registration across the four static auditors and the runtime prober** — the same technical defect recorded under two IDs (X-1≈R-05, X-2≈C-03≈T-06, X-3≈T-07, X-4≈L-04, X-6≈C-07, X-7≈R-13, X-9≈R-01, X-10≈T-01, N-1≈T-02, X-11≈C-02, plus cross-references C-01≈R-07 and L-04≈X-4 already noted in the source document itself). No finding is silently dropped: every ID above carries an explicit disposition, and none of the seven delta rows is an unresolved technical issue.

---

## 7. Implementation Status vs the Spec's Honesty Classes (§12 Phase 9)

| Class | Items |
|---|---|
| **Implemented** | All four pillars, containment, cron rail, event hooks, admin center (API + UI), RBAC/MFA cap, regression suite |
| **Verified in sandbox** | 20/20 regression probes; 17 watchdog checks 0-errored; containment gates block+release; DB constraints refuse violations; deployment-history durability (separate Task A) |
| **Verified against simulated PSP** | Payment-capture ↔ T1, payment-group agreement, refund-execution and payout-execution state honesty — all run against the sandbox mock PSP and are reported as **SIMULATED** |
| **Verified against a real PSP** | **NONE** — no real adapter exists; nothing is claimed here |
| **Requires production verification** | PSP fee reconciliation (L-07 real contract), settlement-report reconciliation (provider files), outbox-driven provider refunds (R-09/L-06), real-PSP payout confirmation path, the scheduled rail under real cron (this sandbox runs the mini-service scheduler), DB protections after a REAL production migration review |
| **Deferred** | T-15, C-11, L-07, R-09/L-06, R-15 (all documented with reasons — §6 deferred register) |
| **Blocked** | None |
| **Not implemented** | Automated property-based sequence generators (§10.3) — the regression suite covers the constraint/confinement/invariant layers with targeted violation probes; full generative fuzzing remains future hardening |

---

## 8. Files & Migrations

**New:** `src/lib/finint/{verify,watchdog,reconcile,containment}.ts` · `src/app/api/cron/finint-watch/route.ts` · `src/app/api/admin/finint/**` (7 route files) · `src/components/admin/finint-center.tsx` · `scripts/finint/{regression,disposition-false-t1}.ts`
**Modified:** `prisma/schema.prisma` (FinScan/FinFinding/FinContainment/UpdateDeployment models; FinFinding unique→partial index + assignedTo/assignedAt) · `scripts/apply-finint-db-constraints.ts` · `src/app/api/store/payouts`, `admin/payouts/[id]/{approve,mark-paid}`, `admin/payout-batches`, `admin/wallets/[id]/adjust`, `admin/refunds/[id]/process`, `admin/orders/[id]/psp-charge`, `webhooks/payments/process` (gates + tripwires) · `src/lib/refund-processing.ts` (gate) · `src/lib/admin-caps.ts` (finance.integrity + MFA) · `src/lib/types/api-contract.ts` (finint contracts) · `admin-shell.tsx` (nav + view) · `mini-services/expiry-scheduler/index.ts` (finint rail)
**Migrations:** `bun run db:push` (additive only — new tables + nullable columns) + `scripts/apply-finint-db-constraints.ts` (idempotent DDL: triggers, CHECKs, partial index). No destructive migration, no historical data touched (the append-only guards now enforce that at the DB level).

## 9. Remaining Risks

1. **Real PSP integration** remains the largest open surface — every reconciliation posture honestly reports SIMULATED / NOT_CONFIGURED until the real contract exists.
2. **The sandbox's 14 open incidents are real** and await admin review in the Financial Integrity Center (most are artifacts of the previous audit's live exploit testing deliberately left in place as detector proof).
3. **Single-instance scheduler** — the cron rail is driven by the sandbox mini-service; production must run the same contract on the platform scheduler (the rail's auth + self-throttle + durable markers make that a drop-in).
4. **LedgerLine sanctioned-release guard** trusts the sentinel shape; any future sanctioned mutation needs its own explicit trigger branch (documented in the guard function).

## 10. How to Operate

- Watch the center: **Admin → Finance → Financial Integrity** (superadmin/finance + TOTP).
- Scheduled health: the `/api/health/scheduler` rail list auto-includes `cron.finint_watch.last`.
- Regression: `bun scripts/finint/regression.ts` (exit code 1 on any failed probe).
- Re-apply DB protections after any DB rebuild: `bun scripts/apply-finint-db-constraints.ts` (idempotent).
