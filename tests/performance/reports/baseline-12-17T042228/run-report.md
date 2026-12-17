# Run Report — baseline (baseline-12-17T042228)

- Target: http://127.0.0.1:3000 (sandbox-preview, dbFingerprint 7181d49ce48c130e)
- Started: 2026-12-17T04:26:20.639Z · Ended: 2026-12-17T04:26:20.639Z
- Knobs: {}
- k6 exit: code=99 signal=null

## Traffic (k6 summary)
- iterations: 176
- http_reqs: 1078
- http_req_duration p50/p95/p99: - / 1822.0973555499997 / - ms
- http_req_failed rate: -
- checkout p95/p99: 4515.799999999999 / - ms
- paid_orders: 14 · checkouts: 29
- journeys completed: -

## App metrics delta (before → after)
- requests: 424 → 1637 (+1213)
- errors: 0 → 0 (+0)
- event-loop lag p95: 1 → 1 ms
- rss: 200.8 → 344.5 MB (trend 60s: 53.6 MB)
- fd: 37 → 36

## Database (pg before → after)
- statements calls: 7728 → 19986
- lock waits: 0 → 0
- activity states after: [{"state":null,"n":8},{"state":"active","n":1},{"state":"idle","n":12}]

## Generator self-load (rule 15 evidence)
- samples: 43; last k6 cpu/rss: 0.7 56964       03:30; loadavg last: 0.12 0.14 0.14 2/302 3238

## Scheduler / chat hub
- scheduler verdicts during run: 14/14 healthy
- chat hub broadcasts: 0 → 0; connected now: 0
- fault: none · recovery: n/a

## Integrity & alerts
- integrity: PASS (see integrity.json)
- alerts: see alerts.json
