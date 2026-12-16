# Run Report — sandbox-concurrency (sandbox-concurrency-12-16T075819)

- Target: http://127.0.0.1:3000 (sandbox-preview, dbFingerprint aa338c2b6272e14c)
- Started: 2026-12-16T08:01:37.891Z · Ended: 2026-12-16T08:01:37.891Z
- Knobs: {"VUS":"50","DURATION":"2m30s"}
- k6 exit: code=99 signal=null

## Traffic (k6 summary)
- iterations: 401
- http_reqs: 2505
- http_req_duration p50/p95/p99: - / 2903.500282199999 / - ms
- http_req_failed rate: -
- checkout p95/p99: 9230.2 / - ms
- paid_orders: 25 · checkouts: 57
- journeys completed: -

## App metrics delta (before → after)
- requests: 4494 → 7093 (+2599)
- errors: 0 → 1 (+1)
- event-loop lag p95: 1 → 1 ms
- rss: 301.1 → 251 MB (trend 60s: -158.7 MB)
- fd: 36 → 37

## Database (pg before → after)
- statements calls: 3643475 → 3663663
- lock waits: 0 → 0
- activity states after: [{"state":null,"n":7},{"state":"active","n":1},{"state":"idle","n":13}]

## Generator self-load (rule 15 evidence)
- samples: 37; last k6 cpu/rss: 1.3 79612       03:00; loadavg last: 0.14 0.10 0.11 2/290 3790

## Scheduler / chat hub
- scheduler verdicts during run: 12/12 healthy
- chat hub broadcasts: 0 → 0; connected now: 0
- fault: none · recovery: n/a

## Integrity & alerts
- integrity: PASS (see integrity.json)
- alerts: see alerts.json
