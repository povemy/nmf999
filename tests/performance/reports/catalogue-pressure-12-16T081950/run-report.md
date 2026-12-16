# Run Report — catalogue-pressure (catalogue-pressure-12-16T081950)

- Target: http://127.0.0.1:3000 (sandbox-preview, dbFingerprint aa338c2b6272e14c)
- Started: 2026-12-16T08:23:19.379Z · Ended: 2026-12-16T08:23:19.379Z
- Knobs: {"RATE":"3","DURATION":"3m"}
- k6 exit: code=0 signal=null

## Traffic (k6 summary)
- iterations: 541
- http_reqs: 3435
- http_req_duration p50/p95/p99: - / 454.7980046999999 / - ms
- http_req_failed rate: -
- checkout p95/p99: 0 / - ms
- paid_orders: - · checkouts: -
- journeys completed: -

## App metrics delta (before → after)
- requests: 31929 → 35493 (+3564)
- errors: 1551 → 1551 (+0)
- event-loop lag p95: 2 → 1 ms
- rss: 364.4 → 343.8 MB (trend 60s: -153.7 MB)
- fd: 36 → 38

## Database (pg before → after)
- statements calls: 3769481 → 3782292
- lock waits: 0 → 0
- activity states after: [{"state":null,"n":7},{"state":"active","n":1},{"state":"idle","n":13}]

## Generator self-load (rule 15 evidence)
- samples: 39; last k6 cpu/rss: 1.3 58184       03:10; loadavg last: 0.14 0.26 0.22 1/289 4784

## Scheduler / chat hub
- scheduler verdicts during run: 13/13 healthy
- chat hub broadcasts: 0 → 0; connected now: 0
- fault: none · recovery: n/a

## Integrity & alerts
- integrity: PASS (see integrity.json)
- alerts: see alerts.json
