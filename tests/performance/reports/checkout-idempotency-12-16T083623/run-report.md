# Run Report — checkout-idempotency (checkout-idempotency-12-16T083623)

- Target: http://127.0.0.1:3000 (sandbox-preview, dbFingerprint aa338c2b6272e14c)
- Started: 2026-12-16T08:36:56.633Z · Ended: 2026-12-16T08:36:56.633Z
- Knobs: {"PAIRS":"10","SEQUENTIAL":"10"}
- k6 exit: code=99 signal=null

## Traffic (k6 summary)
- iterations: 14
- http_reqs: 80
- http_req_duration p50/p95/p99: - / 7984.855185699998 / - ms
- http_req_failed rate: -
- checkout p95/p99: 0 / - ms
- paid_orders: - · checkouts: 40
- journeys completed: -

## App metrics delta (before → after)
- requests: 44784 → 44888 (+104)
- errors: 1628 → 1643 (+15)
- event-loop lag p95: 1 → 1 ms
- rss: 402.1 → 405.4 MB (trend 60s: 6.8 MB)
- fd: 35 → 38

## Database (pg before → after)
- statements calls: 3822780 → 3825259
- lock waits: 0 → 0
- activity states after: [{"state":null,"n":7},{"state":"active","n":1},{"state":"idle in transaction","n":3},{"state":"idle","n":10}]

## Generator self-load (rule 15 evidence)
- samples: 4; last k6 cpu/rss: 1.3 52044       00:15; loadavg last: 0.41 0.54 0.39 2/294 5968

## Scheduler / chat hub
- scheduler verdicts during run: 2/2 healthy
- chat hub broadcasts: 0 → 0; connected now: 0
- fault: none · recovery: n/a

## Integrity & alerts
- integrity: PASS (see integrity.json)
- alerts: see alerts.json
