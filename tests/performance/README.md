# NOMOFEE — Part 3 Performance Test Infrastructure (`tests/performance/`)

Reusable, evidence-first load-test kit for the NOMOFEE marketplace, per the
Part 3 programme (observability → realistic k6 simulation → progressive
capacity validation). Grafana k6 is the driver (`k6 run`); DB-side helpers run
under `bun` with direct Prisma access.

## Directory layout (programme §5.1)

```
tests/performance/
├── README.md                 ← this runbook
├── run.ts                    ← ORCHESTRATOR: snapshots + k6 + generator evidence
│                               + integrity + alerts + per-run report folder
├── socket-io-driver.ts       ← real socket.io chat capacity driver (§3.5/§6.7)
├── config/                   (knob defaults live in scenario files)
├── scenarios/                smoke · baseline · normal · load · stress · spike
│                             · soak · breakpoint · recovery · funnel (A-to-Z)
├── helpers/                  guard (fail-closed target validation) · journey
│                             (the funnel model) · session (retry semantics)
│                             · metrics (k6 series) · fixtures loader
├── data/                     funnel-weights (stage probabilities, think times)
├── fixtures/                 setup.ts / cleanup.ts / verify.ts ([LT]-owned data)
├── thresholds/               thresholds.js — per-endpoint-class gates
├── alerts/                   eval-alerts.ts — §3.7 alert policy, evaluated
└── reports/<RUN_ID>/         every run's full evidence chain (see run.ts)
```

## Safety rails baked in

- **Fail-closed target guard** (`helpers/guard.js`): every scenario's
  `setup()` aborts unless `TARGET_CONFIRM=sandbox-preview|dev-sandbox-local|staging`
  validates. `sandbox-preview` (the Part 1–3 benchmark target, production-mode
  preview on loopback `:3000`) requires a LOOPBACK BASE + a pinned
  `DB_FINGERPRINT` + ARMED telemetry — production-nodeEnv is accepted only
  under those structural proofs (a real production URL can never satisfy them).
- **Telemetry mandatory**: the guard refuses to run if `/api/metrics` is not
  answering 200 with the token — blind load runs are refused. Recovery:
  `bun scripts/ensure-preview-secrets.ts` + preview restart.
- **No real provider credits**: payment exercises the deterministic
  `fpx_toyyibpay` mock rail and the SIGNED webhook pipeline with the sandbox
  PSP secret. Curlec/EasyParcel are never called by this suite.
- **Zero raw-5xx criterion**: `http_req_failed` counts only infrastructure
  failures (timeouts, connection errors); 409 semantic rejections and 503
  admission-control sheds are expected controlled responses.
- **Retries honour `Retry-After`** and never re-key a checkout intent
  (`helpers/session.js smartRequest`).
- **Same-host generator honesty (rule 14/15)**: this sandbox has ONE host, so
  every run samples the k6 process's own CPU/RAM (`generator-load.json`) and
  the system loadavg as evidence the generator was not the hidden bottleneck.
  Results are sandbox single-host measurements, never production capacity
  claims. Large-scale scenarios (≥10k concurrent sessions) are NOT TESTED —
  documented in the final capacity report with the infrastructure limitation.
- **Test data is [LT]-owned and isolated**: fixtures (`[LT]`-prefixed products,
  `lt-*` shoppers, `lt-p3-*` idem keys) are created per RUN_ID and cleaned via
  `fixtures/cleanup.ts`. Historical financial records are never touched;
  `fixtures/verify.ts` proves the money invariants after every run.

## The ladder (run in order; every run archives its own report folder)

```bash
# One-time: k6 binary (v0.57+), and telemetry armed:
bun scripts/ensure-preview-secrets.ts        # METRICS_TOKEN into .env
bash scripts/preview-supervisor.sh restart   # preview loads the token

# Each step (run.ts sets TARGET_CONFIRM/DB_FINGERPRINT/METRICS_TOKEN/etc):
bun tests/performance/run.ts smoke                     # TEST 0 wiring sanity
bun tests/performance/run.ts baseline --rate 1 --duration 3m   # TEST 1
bun tests/performance/run.ts normal --rate 3 --duration 4m     # TEST 2
bun tests/performance/run.ts load --start 4 --peak 12          # TEST 3
bun tests/performance/run.ts stress --peak 20                 # TEST 4
bun tests/performance/run.ts spike --peak 25                  # TEST 5
bun tests/performance/run.ts soak --rate 4 --duration 10m      # TEST 6
bun tests/performance/run.ts breakpoint --peak 60              # TEST 7 (aborts at first failing bracket)
bun tests/performance/run.ts recovery --fault-after 90         # TEST 8 (kills preview mid-run)
bun tests/performance/run.ts funnel --rate 6 --duration 5m     # A-to-Z simulation

# Socket.IO capacity (real clients):
RUN_ID=sio-1 CLIENTS=25 MESSAGES=50 OUT=tests/performance/reports/sio-1/socketio.json \
  bun tests/performance/socket-io-driver.ts

# Post-run hygiene for any RUN_ID:
RUN_ID=<runid> bun tests/performance/fixtures/cleanup.ts
```

## What each run captures

`tests/performance/reports/<RUN_ID>/`: `config-used.json`,
`app-metrics-before/after.json` (full first-party registry),
`prometheus-before.txt` (scrape-format contract), `metrics-trend.json`
(10 s poll), `generator-load.json` (5 s k6 self-load),
`pg-before/after.json` (activity/statement snapshots),
`chat-before/after.json`, `scheduler.json`, `k6-summary.json`,
`k6-output.log`, `integrity.json` (oversell/idempotency/exactly-once T1/
ledger), `alerts.json` (§3.7 policy evaluation), `run-report.md`.

## Threshold policy

`thresholds/thresholds.js` gates each endpoint class separately
(cached public / search / cart / checkout / payment webhook / seller).
Initial values are transcribed from Part 1 measured baselines with stated
headroom; the file's history records every refinement with its derivation.
Thresholds marked `abortOnFail` are hard stop conditions (stress/spike/
breakpoint) — the run stops at the first failing bracket and keeps evidence.

## The funnel model (§6 realism)

`data/funnel-weights.js`: homepage 100% → browse 80% → cart 60% → checkout
40% → pay 20% (per the programme's illustrative 50k→10k funnel), with
triangular think times per stage, cart update/remove/refetch behaviour,
2–4 randomised browse page visits (listings/search/store front/PDP), checkout
abandonment feeding the real expiry-sweep (F3) rail, duplicate-webhook
redelivery convergence checks, and concurrent seller dashboard polling with
shared read-only sessions.
