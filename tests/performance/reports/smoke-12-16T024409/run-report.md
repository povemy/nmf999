# Run Report — smoke (smoke-12-16T024409)

- Target: http://127.0.0.1:3000 (sandbox-preview, dbFingerprint aa338c2b6272e14c)
- Started: 2026-12-16T02:44:21.091Z · Ended: 2026-12-16T02:44:21.091Z
- Knobs: {}
- k6 exit: code=107 signal=null

## Traffic (k6 summary)
- iterations: -
- http_reqs: -
- http_req_duration p50/p95/p99: - / - / - ms
- http_req_failed rate: -
- checkout p95/p99: - / - ms
- paid_orders: - · checkouts: -
- journeys completed: -

## App metrics delta (before → after)
- requests: 146 → 149 (+3)
- errors: 0 → 0 (+0)
- event-loop lag p95: 2 → 2 ms
- rss: 183.2 → 183.2 MB (trend 60s: 8.7 MB)
- fd: 48 → 36

## Database (pg before → after)
- statements calls: 3222883 → 3223056
- lock waits: 0 → 0
- activity states after: [{"state":null,"n":7},{"state":"active","n":1},{"state":"idle","n":15}]

## Generator self-load (rule 15 evidence)
- samples: 1; last k6 cpu/rss: 0.0 22680       00:00; loadavg last: 0.07 0.54 0.43 5/311 4123

## Scheduler / chat hub
- scheduler verdicts during run: 1/1 healthy
- chat hub broadcasts: 0 → 0; connected now: 0
- fault: none · recovery: n/a

## Integrity & alerts
- integrity: PASS (see integrity.json)
- alerts: see alerts.json
