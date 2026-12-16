# Run Report — seller-workload (seller-workload-12-16T084627)

- Target: http://127.0.0.1:3000 (sandbox-preview, dbFingerprint aa338c2b6272e14c)
- Started: 2026-12-16T08:49:51.291Z · Ended: 2026-12-16T08:49:51.291Z
- Knobs: {"SELLERS":"6","DURATION":"3m"}
- k6 exit: code=0 signal=null

## Traffic (k6 summary)
- iterations: 247
- http_reqs: 287
- http_req_duration p50/p95/p99: - / 697.8998637 / - ms
- http_req_failed rate: -
- checkout p95/p99: 0 / - ms
- paid_orders: - · checkouts: -
- journeys completed: -

## App metrics delta (before → after)
- requests: 187 → 604 (+417)
- errors: 4 → 4 (+0)
- event-loop lag p95: 1 → 1 ms
- rss: 242.5 → 372.7 MB (trend 60s: 5.9 MB)
- fd: 35 → 36

## Database (pg before → after)
- statements calls: 3837949 → 3843521
- lock waits: 0 → 0
- activity states after: [{"state":null,"n":7},{"state":"active","n":1},{"state":"idle","n":19}]

## Generator self-load (rule 15 evidence)
- samples: 38; last k6 cpu/rss: 0.4 40316       03:05; loadavg last: 0.17 0.31 0.35 1/297 7186

## Scheduler / chat hub
- scheduler verdicts during run: 13/13 healthy
- chat hub broadcasts: 0 → 0; connected now: 0
- fault: none · recovery: n/a

## Integrity & alerts
- integrity: PASS (see integrity.json)
- alerts: see alerts.json
