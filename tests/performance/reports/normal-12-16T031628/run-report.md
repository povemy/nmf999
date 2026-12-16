# Run Report — normal (normal-12-16T031628)

- Target: http://127.0.0.1:3000 (sandbox-preview, dbFingerprint aa338c2b6272e14c)
- Started: 2026-12-16T03:21:17.580Z · Ended: 2026-12-16T03:21:17.580Z
- Knobs: {"RATE":"3","DURATION":"4m"}
- k6 exit: code=99 signal=null

## Traffic (k6 summary)
- iterations: 426
- http_reqs: 2181
- http_req_duration p50/p95/p99: - / 1092.341995 / - ms
- http_req_failed rate: -
- checkout p95/p99: 2857.9999999999995 / - ms
- paid_orders: 23 · checkouts: 48
- journeys completed: -

## App metrics delta (before → after)
- requests: 5014 → 7355 (+2341)
- errors: 0 → 0 (+0)
- event-loop lag p95: 1 → 1 ms
- rss: 306 → 310.2 MB (trend 60s: -49.7 MB)
- fd: 35 → 48

## Database (pg before → after)
- statements calls: 3280185 → 3301054
- lock waits: 0 → 0
- activity states after: [{"state":null,"n":7},{"state":"active","n":1},{"state":"idle","n":16}]

## Generator self-load (rule 15 evidence)
- samples: 55; last k6 cpu/rss: 0.9 60992       04:30; loadavg last: 0.08 0.10 0.09 1/303 6560

## Scheduler / chat hub
- scheduler verdicts during run: 18/18 healthy
- chat hub broadcasts: 0 → 0; connected now: 0
- fault: none · recovery: n/a

## Integrity & alerts
- integrity: PASS (see integrity.json)
- alerts: see alerts.json
