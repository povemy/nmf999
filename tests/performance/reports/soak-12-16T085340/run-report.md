# Run Report — soak (soak-12-16T085340)

- Target: http://127.0.0.1:3000 (sandbox-preview, dbFingerprint aa338c2b6272e14c)
- Started: 2026-12-16T09:09:32.811Z · Ended: 2026-12-16T09:09:32.811Z
- Knobs: {"RATE":"1","DURATION":"15m"}
- k6 exit: code=99 signal=null

## Traffic (k6 summary)
- iterations: 900
- http_reqs: 5704
- http_req_duration p50/p95/p99: - / 971.2341827499952 / - ms
- http_req_failed rate: -
- checkout p95/p99: 2275.3499999999995 / - ms
- paid_orders: 69 · checkouts: 142
- journeys completed: -

## App metrics delta (before → after)
- requests: 6244 → 12475 (+6231)
- errors: 540 → 540 (+0)
- event-loop lag p95: 1 → 1 ms
- rss: 349.8 → 471.9 MB (trend 60s: 0.3 MB)
- fd: 36 → 37

## Database (pg before → after)
- statements calls: 3860545 → 3918107
- lock waits: 0 → 0
- activity states after: [{"state":null,"n":7},{"state":"active","n":1},{"state":"idle","n":19}]

## Generator self-load (rule 15 evidence)
- samples: 186; last k6 cpu/rss: 0.8 66620       15:26; loadavg last: 0.18 0.23 0.25 2/303 8102

## Scheduler / chat hub
- scheduler verdicts during run: 62/62 healthy
- chat hub broadcasts: 0 → 0; connected now: 0
- fault: none · recovery: n/a

## Integrity & alerts
- integrity: PASS (see integrity.json)
- alerts: see alerts.json
