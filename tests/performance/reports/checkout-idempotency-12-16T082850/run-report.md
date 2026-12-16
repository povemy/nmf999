# Run Report — checkout-idempotency (checkout-idempotency-12-16T082850)

- Target: http://127.0.0.1:3000 (sandbox-preview, dbFingerprint aa338c2b6272e14c)
- Started: 2026-12-16T08:29:24.143Z · Ended: 2026-12-16T08:29:24.143Z
- Knobs: {"PAIRS":"10","SEQUENTIAL":"10"}
- k6 exit: code=99 signal=null

## Traffic (k6 summary)
- iterations: 16
- http_reqs: 79
- http_req_duration p50/p95/p99: - / 7245.765619999988 / - ms
- http_req_failed rate: -
- checkout p95/p99: 0 / - ms
- paid_orders: - · checkouts: 38
- journeys completed: -

## App metrics delta (before → after)
- requests: 44331 → 44439 (+108)
- errors: 1599 → 1613 (+14)
- event-loop lag p95: 1 → 1 ms
- rss: 402.5 → 413.6 MB (trend 60s: 37.6 MB)
- fd: 36 → 36

## Database (pg before → after)
- statements calls: 3812551 → 3815029
- lock waits: 0 → 0
- activity states after: [{"state":null,"n":7},{"state":"active","n":1},{"state":"idle","n":13}]

## Generator self-load (rule 15 evidence)
- samples: 4; last k6 cpu/rss: 1.2 53124       00:15; loadavg last: 0.73 0.47 0.32 3/290 5251

## Scheduler / chat hub
- scheduler verdicts during run: 2/2 healthy
- chat hub broadcasts: 0 → 0; connected now: 0
- fault: none · recovery: n/a

## Integrity & alerts
- integrity: PASS (see integrity.json)
- alerts: see alerts.json
