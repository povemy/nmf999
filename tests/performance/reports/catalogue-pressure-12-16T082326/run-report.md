# Run Report — catalogue-pressure (catalogue-pressure-12-16T082326)

- Target: http://127.0.0.1:3000 (sandbox-preview, dbFingerprint aa338c2b6272e14c)
- Started: 2026-12-16T08:26:43.658Z · Ended: 2026-12-16T08:26:43.658Z
- Knobs: {"RATE":"10","DURATION":"2m30s"}
- k6 exit: code=99 signal=null

## Traffic (k6 summary)
- iterations: 1342
- http_reqs: 8410
- http_req_duration p50/p95/p99: - / 7696.605852749992 / - ms
- http_req_failed rate: -
- checkout p95/p99: 0 / - ms
- paid_orders: - · checkouts: -
- journeys completed: -

## App metrics delta (before → after)
- requests: 35500 → 44033 (+8533)
- errors: 1551 → 1551 (+0)
- event-loop lag p95: 1 → 2 ms
- rss: 341.2 → 548.1 MB (trend 60s: 20.7 MB)
- fd: 35 → 47

## Database (pg before → after)
- statements calls: 3782461 → 3806243
- lock waits: 0 → 0
- activity states after: [{"state":null,"n":7},{"state":"active","n":1},{"state":"idle in transaction","n":1},{"state":"idle","n":12}]

## Generator self-load (rule 15 evidence)
- samples: 36; last k6 cpu/rss: 2.8 142088      02:55; loadavg last: 0.43 0.35 0.26 1/290 4943

## Scheduler / chat hub
- scheduler verdicts during run: 11/11 healthy
- chat hub broadcasts: 0 → 0; connected now: 0
- fault: none · recovery: n/a

## Integrity & alerts
- integrity: PASS (see integrity.json)
- alerts: see alerts.json
