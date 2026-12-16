# Run Report — funnel (funnel-12-16T040843)

- Target: http://127.0.0.1:3000 (sandbox-preview, dbFingerprint aa338c2b6272e14c)
- Started: 2026-12-16T04:14:31.294Z · Ended: 2026-12-16T04:14:31.294Z
- Knobs: {"RATE":"3","DURATION":"5m"}
- k6 exit: code=99 signal=null

## Traffic (k6 summary)
- iterations: 891
- http_reqs: 5267
- http_req_duration p50/p95/p99: - / 7231.617528499998 / - ms
- http_req_failed rate: -
- checkout p95/p99: 31489.19999999999 / - ms
- paid_orders: 34 · checkouts: 115
- journeys completed: -

## App metrics delta (before → after)
- requests: 2051 → 7477 (+5426)
- errors: 0 → 44 (+44)
- event-loop lag p95: 1 → 1 ms
- rss: 271.6 → 286.7 MB (trend 60s: -151.4 MB)
- fd: 36 → 39

## Database (pg before → after)
- statements calls: 3516614 → 3557184
- lock waits: 0 → 0
- activity states after: [{"state":null,"n":7},{"state":"active","n":2},{"state":"idle in transaction","n":1},{"state":"idle","n":12}]

## Generator self-load (rule 15 evidence)
- samples: 66; last k6 cpu/rss: 1.6 121200      05:25; loadavg last: 0.10 0.20 0.23 2/303 9027

## Scheduler / chat hub
- scheduler verdicts during run: 21/21 healthy
- chat hub broadcasts: 350 → 350; connected now: 0
- fault: none · recovery: n/a

## Integrity & alerts
- integrity: PASS (see integrity.json)
- alerts: see alerts.json
