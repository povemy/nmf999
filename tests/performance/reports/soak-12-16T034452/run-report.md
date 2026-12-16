# Run Report — soak (soak-12-16T034452)

- Target: http://127.0.0.1:3000 (sandbox-preview, dbFingerprint aa338c2b6272e14c)
- Started: 2026-12-16T03:55:34.216Z · Ended: 2026-12-16T03:55:34.216Z
- Knobs: {"RATE":"1","DURATION":"10m"}
- k6 exit: code=99 signal=null

## Traffic (k6 summary)
- iterations: 601
- http_reqs: 3781
- http_req_duration p50/p95/p99: - / 1070.010137 / - ms
- http_req_failed rate: -
- checkout p95/p99: 2285.249999999999 / - ms
- paid_orders: 45 · checkouts: 98
- journeys completed: -

## App metrics delta (before → after)
- requests: 29806 → 33945 (+4139)
- errors: 628 → 628 (+0)
- event-loop lag p95: 2 → 1 ms
- rss: 341.5 → 439.1 MB (trend 60s: 0 MB)
- fd: 36 → 36

## Database (pg before → after)
- statements calls: 3433919 → 3473883
- lock waits: 0 → 0
- activity states after: [{"state":null,"n":7},{"state":"active","n":1},{"state":"idle","n":14}]

## Generator self-load (rule 15 evidence)
- samples: 125; last k6 cpu/rss: 0.8 65040       10:21; loadavg last: 0.12 0.12 0.15 1/303 8134

## Scheduler / chat hub
- scheduler verdicts during run: 42/42 healthy
- chat hub broadcasts: 0 → 0; connected now: 0
- fault: none · recovery: n/a

## Integrity & alerts
- integrity: PASS (see integrity.json)
- alerts: see alerts.json
