# Run Report — smoke (smoke-12-16T074313)

- Target: http://127.0.0.1:3000 (sandbox-preview, dbFingerprint aa338c2b6272e14c)
- Started: 2026-12-16T07:44:03.233Z · Ended: 2026-12-16T07:44:03.233Z
- Knobs: {}
- k6 exit: code=0 signal=null

## Traffic (k6 summary)
- iterations: 1
- http_reqs: 19
- http_req_duration p50/p95/p99: - / 2188.4183246999964 / - ms
- http_req_failed rate: -
- checkout p95/p99: 2034 / - ms
- paid_orders: 1 · checkouts: 1
- journeys completed: -

## App metrics delta (before → after)
- requests: 344 → 383 (+39)
- errors: 0 → 0 (+0)
- event-loop lag p95: 1 → 1 ms
- rss: 229.2 → 232.9 MB (trend 60s: 23.3 MB)
- fd: 36 → 36

## Database (pg before → after)
- statements calls: 3601422 → 3601909
- lock waits: 0 → 0
- activity states after: [{"state":null,"n":7},{"state":"active","n":1},{"state":"idle","n":12}]

## Generator self-load (rule 15 evidence)
- samples: 7; last k6 cpu/rss: 0.4 38808       00:30; loadavg last: 0.00 0.13 0.18 1/293 2881

## Scheduler / chat hub
- scheduler verdicts during run: 3/3 healthy
- chat hub broadcasts: 0 → 0; connected now: 0
- fault: none · recovery: n/a

## Integrity & alerts
- integrity: PASS (see integrity.json)
- alerts: see alerts.json
