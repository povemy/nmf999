# Run Report — smoke (smoke-12-16T024535)

- Target: http://127.0.0.1:3000 (sandbox-preview, dbFingerprint aa338c2b6272e14c)
- Started: 2026-12-16T02:45:55.280Z · Ended: 2026-12-16T02:45:55.280Z
- Knobs: {}
- k6 exit: code=99 signal=null

## Traffic (k6 summary)
- iterations: 1
- http_reqs: 8
- http_req_duration p50/p95/p99: - / 910.9183400499996 / - ms
- http_req_failed rate: -
- checkout p95/p99: - / - ms
- paid_orders: - · checkouts: -
- journeys completed: -

## App metrics delta (before → after)
- requests: 198 → 220 (+22)
- errors: 0 → 0 (+0)
- event-loop lag p95: 1 → 1 ms
- rss: 206.2 → 228.1 MB (trend 60s: 25.3 MB)
- fd: 36 → 37

## Database (pg before → after)
- statements calls: 3223665 → 3223987
- lock waits: 0 → 0
- activity states after: [{"state":null,"n":7},{"state":"active","n":1},{"state":"idle","n":15}]

## Generator self-load (rule 15 evidence)
- samples: 3; last k6 cpu/rss: 0.5 37200       00:10; loadavg last: 0.06 0.41 0.39 1/308 4335

## Scheduler / chat hub
- scheduler verdicts during run: 1/1 healthy
- chat hub broadcasts: 0 → 0; connected now: 0
- fault: none · recovery: n/a

## Integrity & alerts
- integrity: PASS (see integrity.json)
- alerts: see alerts.json
