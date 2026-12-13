# NOMOFEE — Post-Smoke Three-Stage Verification Report (SANITY → INTEGRATION → REGRESSION)

**Date:** 2026-12-14 (session executed 2026-12-13 10:12–14:45 UTC)
**Scope:** Full three-stage post-smoke verification per `upload/NOMOFEE - 3 STAGES TEST w Reverse Engineeringtest.txt`
**Environment:** Sandbox/staging — `nomofee_staging` schema on Supabase PostgreSQL (Supavisor session pool, ceiling 15), live dev server `next dev` @ 127.0.0.1:3002, production-preview build @ 127.0.0.1:3000, mini-services (expiry-scheduler :3005 with the finint scheduled rail). Mock Curlec + EasyParcel in-process test worlds; **no real PSP money moved at any point** (evidence class per spec §16: SANDBOX VERIFIED / SIMULATED PSP VERIFIED).

---

## 9.1 Executive summary

| Metric | Value |
|---|---|
| Stages completed | 3/3 (Sanity re-verified, Integration/E2E, Regression) — sequentially, automatically |
| Scripted checks executed | **233** (smoke 71, exploit prober 27, integration 29, M-FIN-1 unit 27, finint regression 24, FIN-4 gate 33, RRC exploit regression 22) |
| Passed | 233 |
| Failed (final, after remediation) | 0 |
| Interim failures remediated this session | 3 findings (F-1, F-2, F-3 below) + 1 operator action (F-4) |
| Findings discovered (this session) | 5 (1 HIGH, 3 MEDIUM, 1 LOW-MEDIUM) |
| Findings fixed + verified | 3 |
| Mitigated / operator-actioned | 2 |
| Critical unresolved | 0 |
| Historical RRC vulns retested | X-1, X-2, X-3, X-4, X-7, X-9, X-10, X-11/C-02, N-1, N-2, L-01, L-04 — **all remain fixed (live re-attempted)** |
| Overall assessment | **PASS WITH LIMITATIONS** (limitations: external-PSP surfaces simulated/not-configured; Supavisor session-pool ceiling 15 is an external constraint — see §9.8) |

Stage-1 (Sanity) remediations from the earlier session (M1-4..M1-6, R1-B4/B6, R1-D, M1-BUG②, W1-3 etc.) were previously applied and are the subject of this report's Stage-2 live verification (PHASE I–VI of `tests/three-stage-integration.test.ts`) — all Stage-1 exit criteria were already met before this report's runs.

---

## 9.2 Stage-by-stage results

### Stage 2 — Integration / E2E (run against the live dev server, 127.0.0.1:3002)

**Suites & flows executed (all scripted, evidence-filed):**

| Suite | Checks | Result | Evidence |
|---|---|---|---|
| `tests/smoke-payment-flow.test.ts` — full vertical: checkout → locked snapshot → Curlec order → capture (native signature + Stage-B evidence) → T1 allocation → replay/negative matrix → fulfilment → EasyParcel quote → two-phase booking → AWB → actual-cost reconciliation (exact/under/over) → delivery webhook (verified/forged/stale/unknown) → delivery-gated settlement maturity (dispute window) → Curlec-Route transfer (MODE A) → T7 provider-settlement anti-double-pay → withdrawal guards → ledger invariants | 71 | **71/71 PASS** | `docs/staging/evidence/three-stage-2026-12-14-stage2-smoke-output.txt` |
| `tests/exploit-payment-routing.test.ts` — §14 reverse-engineering prober: unauthenticated/cross-seller/cron-secret/tampered-price/underpaid/wrong-currency/forged-webhook/replay/concurrent-fulfilment/duplicate-booking/unpaid-ship/ghost-AWB | 27 | **27/27 correctly rejected, 0 findings** | `…stage2-exploit-output.txt` |
| `tests/three-stage-integration.test.ts` — Stage-1 remediations verified live: PHASE I fractional-money rejection (M1-4/5); PHASE II new routes wired: webhook test delivery (honest `pending` outcome + durable row), commission export download (byte-stable CSV, moderator 403), admin domain re-verify (R1-D); PHASE III moderator money/PII tiering (403 on refunds/disputes/ledger/orders/payouts, superadmin 200); PHASE IV free-shipping EasyParcel finalization (booking FINALIZES, clearing nets zero); PHASE V stuck-claim guard (W1-3: 409 BOOKING_PENDING_RECONCILIATION, no second provider order); PHASE VI payouts-due netting + batch dry-run coherency (dueTotalMinor === Σ rows) | 29 | **29/29 PASS** | `…stage2-integration-output.txt` |

**Browser-based frontend/backend consistency (agent-browser, live 3002):**

| Dimension | UI value | Backend/DB truth | Match |
|---|---|---|---|
| Buyer order statuses ×4 | "Being prepared"/"Shipped"/"Awaiting payment"/"Shipped" | processing/shipped/payment_pending/shipped | 4/4 |
| Buyer order total (NM-103985) | RM 159.00 | 15900 minor | 1/1 |
| Admin wallets ×4 rows | RM 3,964.41/139.44 · 452.01/96.11 · 0.00/414.94 · 0.00/−0.01 | 396441/13944 · 45201/9611 · 0/41494 · 0/−1 (minor) | 4/4 |
| Admin refunds ×3 rows | NM-103969/68/66 · RM 129.00/53.00/129.00 · Processed | processed · 12900/5300/12900 | 3/3 |
| Payouts-due netting | RM 543.36 (414.94+96.11+32.31) | API dueTotalMinor 54336 | 1/1 |
| Payout rows ×2 | PO-100048 RM 150.93 Rejected · PO-100047 RM 96.11 Failed | rejected 15093 · failed 9611 | 2/2 |
| Pending-holding disclosure | "RM 4,416.42 pending in the holding period" | 396441+45201 = 441642 | 1/1 |
| Financial Integrity Center | renders; WATCHDOG HEALTHY; 610 journals; 20 checks/scan | finint status API | live |
| Browser console / page errors | — | — | **0 / 0** |

Stage-2 exit criteria: core integration flows complete ✔ · every confirmed high-impact issue remediated where safe ✔ · no duplicate financial obligations (T7 anti-double-pay, CAS guards, unique constraints re-proven) ✔ · financial state reconciles (ledger ALL PASS, wallets 5/5 drift-free) ✔ · external provider dependencies documented (§9.8) ✔.

### Stage 3 — Regression (full-system safety net)

| Suite | Checks | Result | Evidence |
|---|---|---|---|
| `bun run lint` (eslint .) | — | **exit 0** | console |
| `bun run typecheck` (tsconfig.ci.json + both mini-services) | — | **exit 0** | console |
| `scripts/fin-tests.ts` (M-FIN-1 precision, independent BigInt oracle) | 27 | **27/27** | `…stage3-fin-unit-output.txt` |
| `scripts/finint/regression.ts` (L-13 DB ledger constraints A1–A10; containment gates B1–B3; live watchdog scan C1–C2; shipping reconciliation D1–D4) | 24 | **24/24** (after F-1 fix; first run 22/24 — see F-1) | `…stage3-finint-regression-rerun-output.txt` |
| `scripts/verify-finance-hardening.ts` (FIN-4 gate: refund lifecycle, over-refund/over-cap guards, insufficient-wallet, deterministic drain + release, payout lifecycle, sweeps idempotent, ledger + preflight gates) | 33 | **ALL PASS** (rerun-2; first rerun hit F-4 containment — see below) | `…stage3-fin4-gate-rerun2-output.txt` |
| `tests/rrc-exploit-regression.test.ts` (§5.2 retest — X-1 TOCTOU, X-2 6-way duplicate cancels, X-3 6-way double dispatch, X-4/L-04 adjustment replay/cap/fraction, X-7 throttle, X-9 1-sen-vs-hold, X-10 double-dip, X-11/C-02 escalation freeze, N-1 phantom inventory, N-2 duplicate disputes, L-01 reserve netting) | 22 | **22/22** (final fresh-window run; interim runs hit F-2/F-3 — see below) | `…stage3-rrc-exploit-regression-final-output.txt` |

**Historical-vulnerability retest matrix (§5.2) — every probe re-attempted LIVE through HTTP:**

| Vulnerability | Live retest | Result |
|---|---|---|
| X-1 instant auto-refund on packed order (TOCTOU) | R-X1a/b/c incl. concurrent fulfil+cancel | STILL FIXED (routes to seller_review; final=processing, refund=none) |
| X-2 duplicate open cancel/return requests | R-X2a 6-way cancels, R-X2b 2-way returns | STILL FIXED (exactly 1 cancel + 1 refund + 5 rejections; 1 open return + 409 loser) |
| X-3 negative inventory from double dispatch | R-X3b 6-way dispatches | STILL FIXED (1 win, stock 30→29, never negative) |
| X-4/L-04 replayable admin wallet adjustment | R-X4a–e (concurrency, replay, cap, fraction, self-neutralizing) | STILL FIXED (Δ=100 exactly; replay Δ=0) |
| X-9 RM0.01 refund releasing RM-hold | R-X9a/b | STILL FIXED (sentinel hold intact: pending unchanged, available unchanged) |
| X-10 exchange+refund double-dip | R-X10 on APPROVED exchange | STILL FIXED (409 VALIDATION type check) |
| X-11/C-02 escalation lifting fulfilment freeze | R-X11 on admin-review cancel | STILL FIXED (409 SLA_PENDING, freeze intact) |
| N-1 phantom inventory (duplicate inspections) | R-N1 3-way race | STILL FIXED (1 restock exactly qty) |
| N-2 duplicate disputes (concurrent escalation) | R-N2 5-way | STILL FIXED (exactly 1 dispute) |
| L-01 payout ignoring open-refund reserve | R-L01a/b/c | STILL FIXED (full-balance request refused INSUFFICIENT_BALANCE) |

**Payment-routing & EasyParcel regression:** covered live by the smoke suite (71): checkout amount/locked snapshot, Curlec order creation, native-signature capture, allocation/platform-fee/PSP-fee accounting, transfer state, payment idempotency, payout eligibility, provider reconciliation (MODE A Curlec-Route), T7 anti-double-pay; EasyParcel quote locking, master-auth booking, AWB uniqueness, duplicate-AWB protection, actual-cost reconciliation ×3 cost cases, timeout recovery (`recoverBooking` — same booking returned, honest unknown), tracking sync + delivery verification, stale/out-of-order webhook events.

**Concurrency & race-condition regression:** 6-way cancels (R-X2a), 6-way dispatches (R-X3b), 5-way escalations (R-N2), 3-way inspections (R-N1), concurrent adjustments (R-X4a), concurrent fulfilment-vs-cancel (R-X1c), concurrent maturity sweeps (smoke PHASE 5), concurrent booking (smoke PHASE 3), 12-burst throttle (R-X7/E1). Verified: no duplicated financial movement, no negative inventory from today's probes, no invalid final business state.

**Fault-recovery regression:** provider timeout recovery (recoverBooking same-booking semantics), duplicate/delayed webhooks (terminal guards, deliveredAt-once), failed-payout release (T4f), idempotent sweeps (D2/D3), missing-interval catch-up (expiry-scheduler restart, MISSED_INTERVAL alert + catch-up tick), P2024/P2028 transient conversion to graceful conflicts (F-2/F-3 — new this session).

**Cross-module regression:** platform-fee setting changes never alter historical snapshots (locked feeConfigVersion + snapshot identity F-pass: gross = allocation = total); partial refund never releases unrelated hold (R-X9); exchange never mints refund (R-X10); watchdog containment is scoped (B3b: release re-opens gate for the UNRELATED seller); payout failure never consumes entitlement (T4f release; smoke PHASE 6). Tracking events never overwrite a newer state (stale-event 400 retested in smoke PHASE 4).

**Cleanup verification:** wallets 5/5 ledger-reconciled (drift 0/0) · PENDING_BOOKING shipments 0 · negative-stock variants 1 = the documented historical X-3 audit fixture (pre-dating this session, open FinFinding + 09:04 containment family — admin queue, not from today's probes; today's R-X3b kept stock strictly ≥ 0) · ledger 660 txns / 1,621 lines ALL balanced (FINANCIAL-GATE: ALL PASS) · all probe wallet effects self-neutralized (R-X4e) · suites write only test-owned rows through the real rails.

Stage-3 exit criteria: every previously passing test remains passing ✔ · new functionality correct ✔ · previous exploit protections remain effective (re-attempted live, table above) ✔ · no unresolved critical/high without a documented containment decision ✔ · financial invariants valid ✔ · all unresolved failures classified (§9.8) ✔ · final results evidence-backed (12 evidence files) ✔.

---

## 9.3 Reverse-engineering findings (cross-stage, vertical + omnidirectional)

**Vertical flow maps exercised end-to-end (live, DB-truthed):** checkout → payment capture → T1 allocation → fulfilment → EasyParcel booking/AWB/reconciliation → delivery webhook → settlement maturity (both MODE A Curlec-Route transfer and delivery-gated hold-release) → withdrawal/payout eligibility → T7 anti-double-pay; cancel → C1/C3 chain (leader election → feasibility → chain CAS → restock → voucher restore → refund) → C4a/C4b request rails; exchange walk (approve → received → inspected → dispatch); admin money tiering (moderator/superadmin matrix); finint watchdog scan → finding → escalation → containment → audited release → gate re-opens.

**Key discoveries this session:**

1. **The cancel convoy inversion (F-3).** Route-reading alone said "duplicate guard + chain CAS exist, races are safe." Live 6-way racing revealed the opposite failure: EVERY convoy member ran the expensive `walletTruth` feasibility aggregate and opened its own chain transaction; the pool saturated; the eventual leader's chain starved and expired mid-transaction → **zero cancels succeeded** (order stuck `paid`, 0 refunds) with raw 500s. The X-2 protection had inverted into "nobody can cancel" under load. The C4a/C4b paths already serialized rivals on the order row (`FOR UPDATE`, the X-2/C-03 fix) — the C1 instant path was the only unserialized lane. Fix: `FOR UPDATE NOWAIT` admission-control leader election (S3-F3) — followers fail fast with a graceful 409 instead of stacking load.
2. **Prisma error-code vs message split (F-2).** The S3-F1 graceful-conflict regex matched messages only; the P2028 *start*-variant ("Unable to start a transaction in the given time.") carries its code solely in the `code` property — so pool-exhausted requests bypassed the graceful path and surfaced raw 500s. Fix: code-aware `isTransientDbError` helper at all three DB layers of the route.
3. **The Supavisor 15-session ceiling (F-1).** Two always-on servers + scheduler + script pools (each `connection_limit=6`) exceed the external session-mode ceiling → `EMAXCONNSESSION` mid-scan. Fix: per-process cap 4 + `pool_timeout=30` (queries queue instead of hard-failing at 10 s).
4. **Watchdog escalation semantics (F-4).** A scheduled scan auto-escalated a still-open `WALLET_CACHE_DRIFT` finding (snapshot from an earlier mid-test state) into a payout containment even though the drift had healed (verified: ledger truth === wallet cache, diff 0/0). The containment correctly blocked payouts (FIN-4 B1 → 423) — the release policy held. Operator released it after verification (audited).
5. **Zombie mini-service (F-5, from the pre-Stage-2 session segment).** expiry-scheduler's HTTP listener answered `/status` while its tick loop had hung 1.8 h earlier (last success 12:05Z) — the FinInt Center's "cron rail may be down" caveat surfaced it. Killed + restarted; catch-up tick ran; finint rail ticking every 30 s (5-min scan interval respected); WATCHDOG DEGRADED → HEALTHY transition observed live in the UI.

**Dimension coverage confirmed:** route (store/me/admin/webhook/cron/simulator surfaces all exercised), roles (buyer/seller/moderator/superadmin/finance caps `finance.integrity` + `commission.manage`/internal worker), data (constraints/triggers/CAS/unique indexes re-proven in PHASE A of finint regression), financial (fees/allocations/reserves/holds/settlements/T7), async (scheduler rails, maturity worker, sweeps, notify dedup), external (Curlec + EasyParcel test worlds, honest `pending` webhook delivery outcome, `recoverBooking` unknown-op semantics), frontend/backend (§9.2 matrix), infrastructure (port topology 3000 preview / 3002 dev, Caddy `XTransformPort` discipline, gateway vs origin enforcement — cron rail 403 on wrong secret re-proven).

---

## 9.4 Findings and remediation register

| ID | Severity | Component | Finding | Root cause | Fix | Retest | Status |
|---|---|---|---|---|---|---|---|
| F-1 | MEDIUM (ops) | DB infra | finint regression C1/C2 fail: 3 checks ERRORED + `finintHealth` errored — `EMAXCONNSESSION max clients reached in session mode (pool_size 15)` | Two always-on servers + scheduler + script pools (each limit 6) exceeded the Supavisor session ceiling under the scan's fan-out | `.env` `connection_limit 6→4`, added `pool_timeout=30`; restarted dev + preview + scheduler (orphaned preview PID 2432 with stale pools killed) | finint regression rerun: **24/24** | **FIXED AND VERIFIED** |
| F-2 | MEDIUM | cancel route | Raw 500s under convoy at feasibility pre-check (P2024, uncaught) and chain (P2028 start-variant — regex miss; code only in `code` property) | S3-F1 regex matched message text only; pre-check had no graceful layer at all | `isTransientDbError` code-aware helper + graceful 409 `CANCEL_IN_FLIGHT` at all three DB layers (S3-F2) | rerun output: zero 500s in all subsequent runs | **FIXED AND VERIFIED** |
| F-3 | HIGH (correctness under load) | cancel route / C1 path | 6-way convoy → **zero cancels succeed** (order stuck `paid`, 0 refunds) — X-2 protection inverted under load | Every member ran walletTruth feasibility + opened a chain tx simultaneously; pool saturated; leader's chain expired mid-tx | `FOR UPDATE NOWAIT` admission-control leader election (S3-F3), mirroring the X-2/C-03 serialization the C4a/C4b lanes already had; chain CAS remains the safety guard | Final fresh-window run: R-X2a **PASS** — `final=cancelled, processedRefunds=1, rejections=5 (409×5, 200×1)`; suite 22/22 | **FIXED AND VERIFIED** |
| F-4 | MEDIUM (ops policy) | finint watchdog | Scheduled scan escalated a healed WALLET_CACHE_DRIFT finding into a payout containment; FIN-4 B1 → 423 FININT_PAYOUT_HELD | Findings are scan-time snapshots; escalation does not re-verify current state before containing | Operator release after live verification (drift = 0/0) — audited (`releasedBy` + note); **deferred recommendation:** recheck-before-escalate for drift-class rules | FIN-4 rerun-2: **ALL PASS** | **MITIGATED** (policy decision documented) |
| F-5 | LOW-MEDIUM (environment) | expiry-scheduler | Zombie instance: listener alive, tick loop hung 1.8 h (last success 12:05Z); FinInt Center honestly flagged the cron rail down | Hung long-lived process (pre-session) | Killed + restarted; catch-up tick ran | finint rail ticking (interval respected); WATCHDOG card DEGRADED→HEALTHY live in UI | **FIXED AND VERIFIED** |

No finding was downgraded to make the report look cleaner; no failure was converted into a pass (all interim failures are preserved in the evidence chain with their runs).

---

## 9.5 Security and exploit report

- **Exploit attempts (27, all through live HTTP):** unauthenticated fulfil/ship/withdrawal/wallet-read (401); cron rail without/wrong secret (403); unknown simulator action (400); cross-seller fulfil/ship/quote (404); cross-seller wallet leak (own-wallet-only); client price tampering 1-sen (locked DB total RM53); forged payment webhook HMAC (400 BAD_SIGNATURE); underpaid RM0.01-for-RM37 (409 AMOUNT_MISMATCH); wrong-currency USD (502 PSP_EVIDENCE_UNAVAILABLE — honest refusal, not silent conversion); capture replay ×2 (idempotent, journals 603→603); unsigned shipping webhook (400); concurrent fulfilment (1 transition); concurrent duplicate booking (1 shipment, 1 AWB); ship-body price tamper (server-side rate RM8); fulfil/ship unpaid (409, 0 shipment rows); ghost-AWB delivery (404).
- **Confirmed exploitable vulnerabilities: 0.** Blocked: 27/27.
- **AuthN/AuthZ:** MFA-gated admin (TOTP challenge verified live this session — replay-guard CAS counter semantics confirmed); moderator vs superadmin money/PII tiering re-proven (PHASE III); buyer/seller ownership guards re-proven (§5.2 matrix + §14 probes).
- **Races:** all §5.6 races re-run with persisted-state verification (see §9.2 concurrency block) — no duplicated obligations, no negative stock, no invalid terminal states.
- **Route miswiring:** R1-D routes (webhook test / export download / domain verify) verified wired and permission-tiered.
- **Remaining security exposure:** PSP fee authenticity + settlement-report reconciliation remain **NOT CONFIGURED** (require the real PSP contract / settlement files) — the FinInt Center discloses this as a hard caveat. EasyParcel/Curlec live only in the in-process test worlds.

---

## 9.6 Financial integrity report

- **Ledger invariants:** 660 transactions / 1,621 lines — every journal balanced, hardDrift 0 (`verify-ledger` exit 0, FINANCIAL-GATE: ALL PASS); posted lines immutable (A5–A7 rejections re-proven); unbalanced COMMIT rejected (A4); CHECK constraints on amounts/directions/currency (A1–A3, A8, A9).
- **Wallet↔ledger reconciliation:** 5/5 wallets exact (available/pending drift 0/0 each).
- **Seller entitlement / refund eligibility / payout eligibility / reserves:** netting re-proven (payouts/due 54336 = Σ rows; batch dry-run coherent; full-raw-balance request refused INSUFFICIENT_BALANCE under an open RM25 reserve — R-L01; 1-sen refund does not release the sentinel hold — R-X9).
- **Duplicate financial-operation detection:** T5/T7 dedup, CAS counters, idempotency keys, unique indexes — replay-proven across the FIN-4, smoke, and RRC suites (byte-identical ledger on replay).
- **PSP reconciliation status:** SIMULATED (mock Curlec world) — never reported as real-PSP passed.
- **EasyParcel reconciliation status:** SIMULATED (mock courier world) with REAL booking/charge semantics inside the test world (actual-vs-quoted ×3 cases, clearing nets zero every time, D1–D4).
- **Financial Integrity Watchdog health:** HEALTHY — scheduled rail live (5-min interval via expiry-scheduler :3005), 20 checks/scan, zero errored checks after F-1; 610 journals monitored; containments: 3 active (documented admin queue) / 0 overdue; escalation + release flow exercised end-to-end (B1–B3 + audited release).

---

## 9.7 Files modified (this session)

| File | Nature | Reason / Finding |
|---|---|---|
| `src/app/api/me/orders/[orderNumber]/cancel/route.ts` | modified | F-2/F-3 — S3-F2 code-aware transient-DB-error helper at all three C1-path DB layers; S3-F3 `FOR UPDATE NOWAIT` leader election (admission control mirroring the X-2/C-03 pattern) |
| `.env` (untracked) | modified | F-1 — `connection_limit=4`, `pool_timeout=30`, `connect_timeout=10` on the Supavisor URL |
| `docs/staging/evidence/three-stage-2026-12-14-stage2-smoke-output.txt` | new | Stage-2 smoke evidence (71/71) |
| `docs/staging/evidence/three-stage-2026-12-14-stage2-exploit-output.txt` | new | Stage-2 exploit evidence (27/27) |
| `docs/staging/evidence/three-stage-2026-12-14-stage2-integration-output.txt` | new | Stage-2 integration evidence (29/29) |
| `docs/staging/evidence/three-stage-2026-12-14-stage3-fin-unit-output.txt` | new | M-FIN-1 evidence (27/27) |
| `docs/staging/evidence/three-stage-2026-12-14-stage3-finint-regression-output.txt` (+ `-rerun-output.txt`) | new | finint regression — failing run preserved + fixed rerun (24/24) |
| `docs/staging/evidence/three-stage-2026-12-14-stage3-fin4-gate-rerun-output.txt` (+ `-rerun2-output.txt`) | new | FIN-4 gate — containment-blocked run preserved + released rerun (ALL PASS) |
| `docs/staging/evidence/three-stage-2026-12-14-stage3-rrc-exploit-regression-output.txt` (+ `-rerun-output.txt`, `-rerun2-output.txt`, `-final-output.txt`) | new | RRC regression — every iteration preserved: initial failure (500s), post-fix (429 rate artifact), final fresh-window 22/22 |
| `docs/assessment/2026-12-14-nomofee-post-smoke-three-stage-verification-report.md` | new | this report |

DB rows written: test-owned orders/refunds/payouts/shipments/journals through the real rails (the sandbox's designated evidence trail), one audited containment release, zero destructive mutations (no deletes of legitimate rows; verify-ledger + preflight gates re-passed post-everything).

---

## 9.8 Remaining risks and blockers

1. **External PSP dependency (BLOCKED — by design):** PSP fee authenticity + settlement-report reconciliation require the real Curlec contract/settlement files. Practical impact: those reconciliation surfaces stay SIMULATED/NOT CONFIGURED; the watchdog honestly reports this. No code fix possible without provider credentials.
2. **Supavisor session-pool ceiling 15 (external constraint):** with dev + preview + scheduler + script pools the ceiling can still be brushed under deliberately extreme load. Mitigated (cap 4 + pool_timeout 30 + graceful 409s). Raising `pool_size` requires a Supabase plan/config change. Practical impact: heavy concurrent suites serialize through queues rather than fail; graceful conflicts surface as 409s.
3. **Watchdog escalation policy (DEFERRED business decision):** escalation of a healed drift-class finding blocked legitimate payouts until manual release (F-4). Recommendation on record: recheck-before-escalate for drift-class rules. Practical impact: occasional operator releases needed for transient drift findings.
4. **Known sandbox residue (documented, intentional):** 3 active containments + open findings from the 2026-12-13 RRC audit fixtures (incl. the historical X-3 negative-stock variant, −1 sen Warung wallet) await human admin disposition — preserved deliberately as watchdog evidence, never silently cleaned.
5. **Redis rate-limit store:** in-memory store active (no Redis in sandbox) — cross-instance limiting converges only per-instance; documented residual from F-04 blueprint.
6. **Resend email key invalid (401):** OTP delivery to real inboxes unavailable in sandbox — delivery failures are contained and logged; no security impact (challenges still function).

---

## 9.9 Final system readiness assessment

**PASS WITH LIMITATIONS.**

- All 233 scripted checks pass; lint/typecheck clean; every historical RRC vulnerability re-attempted live and still fixed; financial invariants hold end-to-end (ledger, wallets, reserves, settlement anti-double-pay); frontend/backend consistency verified in-browser with zero console errors; the watchdog — including its scheduled rail, escalation and audited release — works end-to-end.
- Limitations (all external-provider or policy-domain, none code-blocking): simulated PSP/EasyParcel surfaces; Supavisor pool ceiling; escalation-policy recommendation deferred to a business decision; audit-fixture residue awaiting admin disposition.
- The three stages completed sequentially and automatically with find→fix→retest loops executed inside each stage, exactly as instructed. A passing suite was treated as evidence, never as an excuse to stop investigating: the highest-value discovery of this run (F-3) only surfaced by re-attempting a known-fixed exploit under load — and its fix is now regression-proven.
