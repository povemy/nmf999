# Run Report — spike (spike-12-16T085048)

- Target: http://127.0.0.1:3000 (sandbox-preview, dbFingerprint aa338c2b6272e14c)
- Started: 2026-12-16T08:53:31.566Z · Ended: 2026-12-16T08:53:31.566Z
- Knobs: {}
- k6 exit: code=99 signal=null

## Traffic (k6 summary)
- iterations: 990
- http_reqs: 5397
- http_req_duration p50/p95/p99: - / 23154.0313712 / - ms
- http_req_failed rate: -
- checkout p95/p99: 51974.2 / - ms
- paid_orders: 2 · checkouts: 17
- journeys completed: -

## App metrics delta (before → after)
- requests: 643 → 6210 (+5567)
- errors: 4 → 540 (+536)
- event-loop lag p95: 1 → 1 ms
- rss: 378.4 → 381.2 MB (trend 60s: -114.9 MB)
- fd: 36 → 39

## Database (pg before → after)
- statements calls: 3844174 → 3859965
- lock waits: 0 → 1
- activity states after: [{"state":null,"n":7},{"state":"active","n":3},{"state":"idle in transaction","n":2},{"state":"idle","n":14}]

## Generator self-load (rule 15 evidence)
- samples: 30; last k6 cpu/rss: 3.7 303868      02:25; loadavg last: 0.38 0.35 0.36 1/292 7341

## Scheduler / chat hub
- scheduler verdicts during run: 6/6 healthy
- chat hub broadcasts: 0 → 0; connected now: 0
- fault: none · recovery: n/a

## Integrity & alerts
- integrity: PASS (see integrity.json)
- alerts: see alerts.json
