# Run Report — normal (normal-12-16T032324)

- Target: http://127.0.0.1:3000 (sandbox-preview, dbFingerprint aa338c2b6272e14c)
- Started: 2026-12-16T03:28:10.749Z · Ended: 2026-12-16T03:28:10.749Z
- Knobs: {"RATE":"3","DURATION":"4m"}
- k6 exit: code=99 signal=null

## Traffic (k6 summary)
- iterations: 656
- http_reqs: 3913
- http_req_duration p50/p95/p99: - / 7579.181681399994 / - ms
- http_req_failed rate: -
- checkout p95/p99: 27552.899999999998 / - ms
- paid_orders: 47 · checkouts: 119
- journeys completed: -

## App metrics delta (before → after)
- requests: 7429 → 11482 (+4053)
- errors: 0 → 24 (+24)
- event-loop lag p95: 1 → 1 ms
- rss: 314.6 → 473 MB (trend 60s: 2.2 MB)
- fd: 35 → 37

## Database (pg before → after)
- statements calls: 3302480 → 3335062
- lock waits: 0 → 0
- activity states after: [{"state":null,"n":7},{"state":"active","n":1},{"state":"idle","n":14}]

## Generator self-load (rule 15 evidence)
- samples: 54; last k6 cpu/rss: 1.4 111864      04:25; loadavg last: 0.13 0.17 0.12 5/304 6896

## Scheduler / chat hub
- scheduler verdicts during run: 18/18 healthy
- chat hub broadcasts: 0 → 0; connected now: 0
- fault: none · recovery: n/a

## Integrity & alerts
- integrity: PASS (see integrity.json)
- alerts: see alerts.json
