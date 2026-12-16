# Run Report — baseline (baseline-12-16T074409)

- Target: http://127.0.0.1:3000 (sandbox-preview, dbFingerprint aa338c2b6272e14c)
- Started: 2026-12-16T07:47:52.494Z · Ended: 2026-12-16T07:47:52.494Z
- Knobs: {"RATE":"1","DURATION":"3m"}
- k6 exit: code=0 signal=null

## Traffic (k6 summary)
- iterations: 178
- http_reqs: 1169
- http_req_duration p50/p95/p99: - / 1175.8668881999995 / - ms
- http_req_failed rate: -
- checkout p95/p99: 1957 / - ms
- paid_orders: 21 · checkouts: 38
- journeys completed: -

## App metrics delta (before → after)
- requests: 400 → 1689 (+1289)
- errors: 0 → 0 (+0)
- event-loop lag p95: 1 → 1 ms
- rss: 234.2 → 293.3 MB (trend 60s: 39.8 MB)
- fd: 37 → 37

## Database (pg before → after)
- statements calls: 3602388 → 3615275
- lock waits: 0 → 0
- activity states after: [{"state":null,"n":7},{"state":"active","n":1},{"state":"idle","n":13}]

## Generator self-load (rule 15 evidence)
- samples: 42; last k6 cpu/rss: 0.7 57868       03:25; loadavg last: 0.22 0.16 0.18 1/289 3144

## Scheduler / chat hub
- scheduler verdicts during run: 14/14 healthy
- chat hub broadcasts: 0 → 0; connected now: 0
- fault: none · recovery: n/a

## Integrity & alerts
- integrity: PASS (see integrity.json)
- alerts: see alerts.json
