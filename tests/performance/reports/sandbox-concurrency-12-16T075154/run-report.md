# Run Report — sandbox-concurrency (sandbox-concurrency-12-16T075154)

- Target: http://127.0.0.1:3000 (sandbox-preview, dbFingerprint aa338c2b6272e14c)
- Started: 2026-12-16T07:54:52.627Z · Ended: 2026-12-16T07:54:52.627Z
- Knobs: {"VUS":"10","DURATION":"2m30s"}
- k6 exit: code=0 signal=null

## Traffic (k6 summary)
- iterations: 98
- http_reqs: 608
- http_req_duration p50/p95/p99: - / 1020.6198175999994 / - ms
- http_req_failed rate: -
- checkout p95/p99: 2164.75 / - ms
- paid_orders: 6 · checkouts: 16
- journeys completed: -

## App metrics delta (before → after)
- requests: 2152 → 2885 (+733)
- errors: 0 → 0 (+0)
- event-loop lag p95: 1 → 1 ms
- rss: 349.6 → 350 MB (trend 60s: 0.6 MB)
- fd: 35 → 37

## Database (pg before → after)
- statements calls: 3621413 → 3628397
- lock waits: 0 → 0
- activity states after: [{"state":null,"n":7},{"state":"active","n":1},{"state":"idle","n":13}]

## Generator self-load (rule 15 evidence)
- samples: 33; last k6 cpu/rss: 0.6 46668       02:40; loadavg last: 0.13 0.11 0.14 1/291 3463

## Scheduler / chat hub
- scheduler verdicts during run: 11/11 healthy
- chat hub broadcasts: 0 → 0; connected now: 0
- fault: none · recovery: n/a

## Integrity & alerts
- integrity: PASS (see integrity.json)
- alerts: see alerts.json
