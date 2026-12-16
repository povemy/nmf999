# Run Report — sandbox-concurrency (sandbox-concurrency-12-16T074831)

- Target: http://127.0.0.1:3000 (sandbox-preview, dbFingerprint aa338c2b6272e14c)
- Started: 2026-12-16T07:51:44.660Z · Ended: 2026-12-16T07:51:44.660Z
- Knobs: {"VUS":"5","DURATION":"2m30s"}
- k6 exit: code=0 signal=null

## Traffic (k6 summary)
- iterations: 41
- http_reqs: 299
- http_req_duration p50/p95/p99: - / 1828.3163863999994 / - ms
- http_req_failed rate: -
- checkout p95/p99: 2067.6499999999996 / - ms
- paid_orders: 7 · checkouts: 12
- journeys completed: -

## App metrics delta (before → after)
- requests: 1724 → 2144 (+420)
- errors: 0 → 0 (+0)
- event-loop lag p95: 1 → 1 ms
- rss: 304.7 → 344.9 MB (trend 60s: 13.4 MB)
- fd: 47 → 48

## Database (pg before → after)
- statements calls: 3615893 → 3621116
- lock waits: 0 → 0
- activity states after: [{"state":null,"n":7},{"state":"active","n":2},{"state":"idle","n":12}]

## Generator self-load (rule 15 evidence)
- samples: 36; last k6 cpu/rss: 0.4 42380       02:55; loadavg last: 0.06 0.09 0.14 1/287 3303

## Scheduler / chat hub
- scheduler verdicts during run: 12/12 healthy
- chat hub broadcasts: 0 → 0; connected now: 0
- fault: none · recovery: n/a

## Integrity & alerts
- integrity: PASS (see integrity.json)
- alerts: see alerts.json
