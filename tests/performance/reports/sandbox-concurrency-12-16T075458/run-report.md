# Run Report — sandbox-concurrency (sandbox-concurrency-12-16T075458)

- Target: http://127.0.0.1:3000 (sandbox-preview, dbFingerprint aa338c2b6272e14c)
- Started: 2026-12-16T07:58:08.291Z · Ended: 2026-12-16T07:58:08.291Z
- Knobs: {"VUS":"25","DURATION":"2m30s"}
- k6 exit: code=99 signal=null

## Traffic (k6 summary)
- iterations: 240
- http_reqs: 1479
- http_req_duration p50/p95/p99: - / 1140.2564405999967 / - ms
- http_req_failed rate: -
- checkout p95/p99: 2493.25 / - ms
- paid_orders: 12 · checkouts: 34
- journeys completed: -

## App metrics delta (before → after)
- requests: 2892 → 4475 (+1583)
- errors: 0 → 0 (+0)
- event-loop lag p95: 1 → 1 ms
- rss: 355.6 → 300.7 MB (trend 60s: 56.2 MB)
- fd: 35 → 35

## Database (pg before → after)
- statements calls: 3628637 → 3642937
- lock waits: 0 → 0
- activity states after: [{"state":null,"n":7},{"state":"active","n":1},{"state":"idle","n":13}]

## Generator self-load (rule 15 evidence)
- samples: 35; last k6 cpu/rss: 1.0 58928       02:50; loadavg last: 0.07 0.09 0.12 1/289 3618

## Scheduler / chat hub
- scheduler verdicts during run: 12/12 healthy
- chat hub broadcasts: 0 → 0; connected now: 0
- fault: none · recovery: n/a

## Integrity & alerts
- integrity: PASS (see integrity.json)
- alerts: see alerts.json
