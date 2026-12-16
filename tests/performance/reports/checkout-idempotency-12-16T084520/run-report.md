# Run Report — checkout-idempotency (checkout-idempotency-12-16T084520)

- Target: http://127.0.0.1:3000 (sandbox-preview, dbFingerprint aa338c2b6272e14c)
- Started: 2026-12-16T08:46:09.148Z · Ended: 2026-12-16T08:46:09.148Z
- Knobs: {"PAIRS":"10","SEQUENTIAL":"10"}
- k6 exit: code=0 signal=null

## Traffic (k6 summary)
- iterations: 30
- http_reqs: 104
- http_req_duration p50/p95/p99: - / 11010.470325099996 / - ms
- http_req_failed rate: -
- checkout p95/p99: 0 / - ms
- paid_orders: 12 · checkouts: 42
- journeys completed: -

## App metrics delta (before → after)
- requests: 43 → 167 (+124)
- errors: 0 → 4 (+4)
- event-loop lag p95: 1 → 1 ms
- rss: 170.2 → 230.4 MB (trend 60s: 36.8 MB)
- fd: 36 → 36

## Database (pg before → after)
- statements calls: 3834193 → 3837503
- lock waits: 0 → 0
- activity states after: [{"state":null,"n":7},{"state":"active","n":1},{"state":"idle","n":18}]

## Generator self-load (rule 15 evidence)
- samples: 7; last k6 cpu/rss: 0.8 53496       00:30; loadavg last: 0.46 0.55 0.43 1/297 6951

## Scheduler / chat hub
- scheduler verdicts during run: 3/3 healthy
- chat hub broadcasts: 0 → 0; connected now: 0
- fault: none · recovery: n/a

## Integrity & alerts
- integrity: PASS (see integrity.json)
- alerts: see alerts.json
