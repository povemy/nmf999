# SANDBOX-DATABASE-TEST-DATA-REGISTER
## NOMOFEE Sandbox Performance Benchmark — Synthetic Test Data & Isolation Record

**Programme:** Sandbox Performance Benchmark & Concurrency Stress Test · **Date:** 2026-12-16
**Governance:** the benchmark's §2 rules — existing development database used under STRICT test-data isolation; no destructive writes; every synthetic record traceable to its run.

---

## 1. Test-run identifiers

Every benchmark run mints a `RUN_ID` of the form `<scenario>-<ISO-timestamp>` (e.g. `baseline-12-16T074600`) used consistently across: fixture product slugs, shopper emails, session rows, idempotency keys, order `idemKey`s, evidence folder `tests/performance/reports/<RUN_ID>/`, and the integrity verifier. This is the `TEST_RUN_ID` namespace of the programme document (§2.1 option 3 — clearly identifiable synthetic entities with unique test identifiers), implemented through the proven Part 3 `[LT]` convention (namespace prefix + RUN_ID), which the document explicitly permits adapting to the existing repository.

Naming conventions in force:

| Entity | Pattern | Example |
|---|---|---|
| Fixture products | slug `lt-p3-<kind>-<RUN_ID>`, title `[LT] P3 <kind> <RUN_ID>` | `lt-p3-flash-baseline-12-16T074600` |
| Contended product | slug `lt-p3-contended-<RUN_ID>` | stock 500, same store |
| Synthetic buyers | `lt-<RUN_ID>-p<i>@lt.test` + DB `Session` row (sha256-at-rest) | POOL size per run (40 default; 60 for flash-sale brackets) |
| Idempotency keys (journeys) | `lt-p3-<RUN_ID>-<vuTag>-<iter>` | ≤ 1 order per key, verified |
| Idempotency keys (TEST 8) | `lt-b8-<RUN_ID>-seq<n>` / `lt-b8-<RUN_ID>-pair<k>` (+ `-ooo` out-of-order variant) | duplicate-submission probes |
| Flash-sale keys (TEST 7) | `lt-b7-<RUN_ID>-vu<n>` | one purchase attempt per buyer |

## 2. Synthetic entities per run (created by `tests/performance/fixtures/setup.ts`, idempotent per RUN_ID)

| Entity | Quantity per run | Notes |
|---|---|---|
| Flash product + variant | 1 | stock = `FLASH_STOCK` knob (3000 default; **10 for TEST 7 flash-sale**) |
| Contended product + variant | 1 | stock 500 (used by TEST 8 so flash arithmetic stays isolated) |
| Synthetic shopper users | POOL (default 40; 60 for the 50-buyer flash bracket) | real `ShopperUser` rows, `[LT]` emails |
| Seeded sessions | 1 per pool shopper | real `Session` rows (token sha256-at-rest); exported as ready cookies so the app's login/register rate limits (10/min/IP — correct production posture) are never touched or weakened |
| Live-catalogue rotation | ≤ 40 real store|slug pairs | READ-ONLY browse targets for realism |

## 3. Dataset scale actually used (vs the document's suggested initial dataset)

| Document suggestion | Actual in this benchmark | Reasoning |
|---|---|---|
| 50 synthetic buyers | 40–60 per run (POOL knob) | Sufficient for ≤ 100-VU concurrency brackets; the pool recycles across VUs at higher stages |
| 10 synthetic sellers / 10 shops | 5 existing dev stores (3 live) + **[LT] fixture rows under bytebazaar** | The marketplace under test is the EXISTING dev catalogue (its realistic query shapes are what production will face); creating 10 synthetic seller tenancies would alter admin/approval state, not needed for read-heavy seller workloads — sellers are used READ-ONLY (established Part 3 pattern) |
| 500 synthetic products | 28 live products (browse realism) + 2 [LT] products/run (transactional) + 40-slug rotation | The measured catalogue capacity is of THIS catalogue shape (documented limitation, Inventory §10.6) |
| ≤ 500 historical synthetic orders | 730 [LT] Part 3 evidence orders (RETAINED) + ~100–900 new benchmark orders depending on stage | Retention per owner instruction; all [LT]-keyed |
| Financial test records | Every paid [LT] order posts the REAL double-entry pipeline (T1 txn + wallet allocations) — balanced, verified after every run | §2.4 honoured: no manual/unbalanced financial inserts; financial services used, never bypassed |

**No dataset expansion beyond this was executed** — the first conservative dataset was verified safe (integrity PASS on smoke + every subsequent run) before any higher stage ran, per §2.3.

## 4. Isolation strategy (§2.1–2.6 compliance)

1. **Namespace isolation:** every synthetic row is `[LT]`-prefixed and RUN_ID-suffixed — trivially greppable (`slug LIKE 'lt-%'`, `email LIKE 'lt-%'`, `idemKey LIKE 'lt-p3-<RUN_ID>%'`).
2. **Transactional isolation:** buyer journeys only ever transact against `[LT]` fixture products (flash/contended); the live catalogue is browsed READ-ONLY.
3. **Seller isolation:** the 3 seeded dev seller accounts (`byte@`, `lumina@`, `glow@` `nomofee.io`) are used **read-only** (dashboard/orders/products/wallet/me polling). The ONLY seller mutation in the suite is `PATCH description` on the **[LT] fixture product** by its rightful owner (bytebazaar's seller) — a synthetic row, never a dev product. Dev seller/store state is never modified.
4. **Financial isolation:** [LT] orders flow through the real ledger pipeline; ledger-wide invariants (balanced double-entry, wallet↔ledger zero drift) are verified DB-side before/after every run — the dev ledger remains exactly-consistent at all times; no historical records altered.
5. **Write protection honoured:** zero `TRUNCATE`/`DROP`/broad `DELETE`/destructive migrations; no balance/inventory/order/ledger resets of dev data. The dev inventory of real products was never decremented (fixture products only).

## 5. Pre-benchmark database state (recorded before any benchmark traffic)

- Full inventory: see `reports/benchmark/sandbox/preflight-db.json` (pg settings, activity, top statements, per-table rows/sizes, business counts, [LT] footprint).
- Headline: 5 stores · 28 products · 1 570 orders (463 paid / 102 payment-pending) · 5 sellers · 7 real shopper users · 1 602 ledger txns · 68 MB · cache-hit 100% · 0 lock waits · ledger invariants OK (re-verified via `/api/health`).
- Retained Part 3 evidence: 730 [LT] orders, 400 [LT] sessions, 0 leftover [LT] products (cleanup executed at Part 3 close).

## 6. Backup record (§2.2 requirement — attempt + record)

| Field | Value |
|---|---|
| Attempted | YES — before any benchmark traffic (07:38 UTC) |
| Method | `scripts/backup-supabase.ts` — full logical backup, per-table JSONL+gzip + FK-ordered manifest (no `pg_dump` in this sandbox — documented tool) |
| Result | **OBTAINED: `db/backup/supabase-2026-12-16T07-38-52/` — 120 tables, 56 586 rows** |
| Older snapshot also on disk | `db/backup/supabase-2026-12-04T03-15-36/` |

## 7. Cleanup manifest — DRY-RUN ONLY (§2.5)

- Cleanup tool: `tests/performance/fixtures/cleanup.ts` — deletes ONLY rows matching the given `RUN_ID`'s `[LT]` namespace (products, sessions, pool shoppers, that run's orders/webhooks/carts unwind where safe).
- **Status: NOT EXECUTED.** Per §2.5, the cleanup script exists but is dry-run only for the duration of the benchmark; the owner will request cleanup separately before the eventual final dev-DB reset. All [LT] benchmark data is RETAINED until that explicit request.
- Retention footprint after the benchmark completes is recorded in the final report's data section (orders/payments added by this benchmark are [LT]-keyed and greppable).

## 8. Secrets & privacy

No secrets, credentials, tokens or private user data appear in this register, in the per-run evidence folders, or in any benchmark report. Webhook/payment exercise uses the sandbox's deterministic mock rail + the sandbox PSP secret (never a production credential); the metrics endpoint is token-gated and its content contains no PII/SQL/params.

---

## 9. Post-benchmark footprint (final state, 2026-12-16 ~09:45 UTC)

| Entity | [LT] rows at benchmark completion | Notes |
|---|---|---|
| [LT] fixture products | 57 (26 distinct run-ids across Part 3 + benchmark eras) | all `lt-p3-*`-slug-keyed |
| [LT] shopper accounts | 1 126 | `lt-*@lt.test` |
| Sessions (shoppers) | 1 538 | pool sessions, sha256-at-rest |
| [LT] orders | 1 401 (652 paid) | all idemKey-prefixed (`lt-p3-`/`lt-b7-`/`lt-b8-`) |
| Ledger transactions | 1 991 | balanced, 0 drift — the financial authority untouched |
| Expiry backlog | 3 abandoned groups draining on cadence | sweeps to 0 within cadence |

Dry-run cleanup manifest: `reports/benchmark/sandbox/cleanup-manifest.json` — **NO cleanup executed** (per programme §2.5); retention until explicit owner request. The per-RUN_ID cleanup tool (`tests/performance/fixtures/cleanup.ts`) and the proven full purge pattern (`scripts/purge-loadtest-data-2026-12-04.ts`) are both available for that request.
