# Run Report — baseline (baseline-12-16T030101)

- Target: http://127.0.0.1:3000 (sandbox-preview, dbFingerprint aa338c2b6272e14c)
- Started: 2026-12-16T03:04:31.888Z · Ended: 2026-12-16T03:04:31.888Z
- Knobs: {"RATE":"1","DURATION":"3m"}
- k6 exit: code=0 signal=null

## Traffic (k6 summary)
- iterations: 174
- http_reqs: 438
- http_req_duration p50/p95/p99: - / 1285.1793990499982 / - ms
- http_req_failed rate: -
- checkout p95/p99: 2079.05 / - ms
- paid_orders: 10 · checkouts: 20
- journeys completed: -

## App metrics delta (before → after)
- requests: 1409 → 1959 (+550)
- errors: 0 → 0 (+0)
- event-loop lag p95: 1 → 1 ms
- rss: 346.1 → 344.7 MB (trend 60s: 1.1 MB)
- fd: 47 → 37

## Database (pg before → after)
- statements calls: 3238689 → 3244931
- lock waits: 0 → 0
- activity states after: [{"state":null,"n":7},{"state":"active","n":1},{"state":"idle","n":16}]

## Generator self-load (rule 15 evidence)
- samples: 39; last k6 cpu/rss: 0.5 47520       03:10; loadavg last: 0.07 0.05 0.14 2/303 5681

## Scheduler / chat hub
- scheduler verdicts during run: 13/13 healthy
- chat hub broadcasts: 0 → 0; connected now: 0
- fault: none · recovery: n/a

## Integrity & alerts
- integrity: FAIL (see integrity.json / integrity-failure.log)
- alerts: see alerts.json
