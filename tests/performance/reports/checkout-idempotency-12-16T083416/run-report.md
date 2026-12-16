# Run Report — checkout-idempotency (checkout-idempotency-12-16T083416)

- Target: http://127.0.0.1:3000 (sandbox-preview, dbFingerprint aa338c2b6272e14c)
- Started: 2026-12-16T08:34:50.513Z · Ended: 2026-12-16T08:34:50.513Z
- Knobs: {"PAIRS":"10","SEQUENTIAL":"10"}
- k6 exit: code=99 signal=null

## Traffic (k6 summary)
- iterations: 11
- http_reqs: 77
- http_req_duration p50/p95/p99: - / 8455.292883400001 / - ms
- http_req_failed rate: -
- checkout p95/p99: 0 / - ms
- paid_orders: - · checkouts: 38
- journeys completed: -

## App metrics delta (before → after)
- requests: 44614 → 44714 (+100)
- errors: 1613 → 1628 (+15)
- event-loop lag p95: 1 → 1 ms
- rss: 342.2 → 377.2 MB (trend 60s: -76.1 MB)
- fd: 36 → 37

## Database (pg before → after)
- statements calls: 3818309 → 3820716
- lock waits: 0 → 0
- activity states after: [{"state":null,"n":7},{"state":"active","n":1},{"state":"idle in transaction","n":2},{"state":"idle","n":10}]

## Generator self-load (rule 15 evidence)
- samples: 4; last k6 cpu/rss: 1.3 51916       00:15; loadavg last: 0.75 0.59 0.39 2/291 5724

## Scheduler / chat hub
- scheduler verdicts during run: 2/2 healthy
- chat hub broadcasts: 0 → 0; connected now: 0
- fault: none · recovery: n/a

## Integrity & alerts
- integrity: PASS (see integrity.json)
- alerts: see alerts.json
