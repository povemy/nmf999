# Run Report — baseline (baseline-12-17T050206)

- Target: http://127.0.0.1:3000 (sandbox-preview, dbFingerprint ef4c5518ea27bb85)
- Started: 2026-12-17T05:05:50.237Z · Ended: 2026-12-17T05:05:50.237Z
- Knobs: {}
- k6 exit: code=0 signal=null

## Traffic (k6 summary)
- iterations: 180
- http_reqs: 1114
- http_req_duration p50/p95/p99: - / 1055.9405639999989 / - ms
- http_req_failed rate: -
- checkout p95/p99: 2358 / - ms
- paid_orders: 12 · checkouts: 26
- journeys completed: -

## App metrics delta (before → after)
- requests: 44 → 1274 (+1230)
- errors: 0 → 0 (+0)
- event-loop lag p95: 1 → 2 ms
- rss: 199.7 → 300 MB (trend 60s: 52.3 MB)
- fd: 36 → 36

## Database (pg before → after)
- statements calls: 4486 → 15765
- lock waits: 0 → 0
- activity states after: [{"state":null,"n":8},{"state":"active","n":1},{"state":"idle","n":11}]

## Generator self-load (rule 15 evidence)
- samples: 42; last k6 cpu/rss: 0.7 56356       03:25; loadavg last: 0.09 0.07 0.08 1/302 5911

## Scheduler / chat hub
- scheduler verdicts during run: 14/14 healthy
- chat hub broadcasts: 0 → 0; connected now: 0
- fault: none · recovery: n/a

## Integrity & alerts
- integrity: PASS (see integrity.json)
- alerts: see alerts.json
