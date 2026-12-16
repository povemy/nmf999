# Run Report — smoke (smoke-12-16T024429)

- Target: http://127.0.0.1:3000 (sandbox-preview, dbFingerprint aa338c2b6272e14c)
- Started: 2026-12-16T02:44:45.403Z · Ended: 2026-12-16T02:44:45.403Z
- Knobs: {}
- k6 exit: code=99 signal=null

## Traffic (k6 summary)
- iterations: 1
- http_reqs: 6
- http_req_duration p50/p95/p99: - / 1211.47346475 / - ms
- http_req_failed rate: -
- checkout p95/p99: 0 / - ms
- paid_orders: - · checkouts: -
- journeys completed: -

## App metrics delta (before → after)
- requests: 154 → 174 (+20)
- errors: 0 → 0 (+0)
- event-loop lag p95: 1 → 1 ms
- rss: 183.2 → 202.6 MB (trend 60s: 28.2 MB)
- fd: 37 → 47

## Database (pg before → after)
- statements calls: 3223089 → 3223262
- lock waits: 0 → 0
- activity states after: [{"state":null,"n":7},{"state":"active","n":1},{"state":"idle","n":15}]

## Generator self-load (rule 15 evidence)
- samples: 2; last k6 cpu/rss: 0.7 35660       00:05; loadavg last: 0.20 0.53 0.43 1/313 4201

## Scheduler / chat hub
- scheduler verdicts during run: 1/1 healthy
- chat hub broadcasts: 0 → 0; connected now: 0
- fault: none · recovery: n/a

## Integrity & alerts
- integrity: PASS (see integrity.json)
- alerts: see alerts.json
