# Run Report — smoke (smoke-12-16T025245)

- Target: http://127.0.0.1:3000 (sandbox-preview, dbFingerprint aa338c2b6272e14c)
- Started: 2026-12-16T02:53:12.625Z · Ended: 2026-12-16T02:53:12.625Z
- Knobs: {}
- k6 exit: code=0 signal=null

## Traffic (k6 summary)
- iterations: 1
- http_reqs: 13
- http_req_duration p50/p95/p99: - / 2856.1103463999975 / - ms
- http_req_failed rate: -
- checkout p95/p99: 2165 / - ms
- paid_orders: 1 · checkouts: 1
- journeys completed: -

## App metrics delta (before → after)
- requests: 477 → 506 (+29)
- errors: 0 → 0 (+0)
- event-loop lag p95: 1 → 1 ms
- rss: 267.3 → 253.2 MB (trend 60s: -10.5 MB)
- fd: 39 → 36

## Database (pg before → after)
- statements calls: 3227834 → 3228099
- lock waits: 0 → 0
- activity states after: [{"state":null,"n":7},{"state":"active","n":1},{"state":"idle","n":14}]

## Generator self-load (rule 15 evidence)
- samples: 4; last k6 cpu/rss: 0.5 37368       00:15; loadavg last: 0.41 0.21 0.28 1/303 4974

## Scheduler / chat hub
- scheduler verdicts during run: 2/2 healthy
- chat hub broadcasts: 0 → 0; connected now: 0
- fault: none · recovery: n/a

## Integrity & alerts
- integrity: PASS (see integrity.json)
- alerts: see alerts.json
