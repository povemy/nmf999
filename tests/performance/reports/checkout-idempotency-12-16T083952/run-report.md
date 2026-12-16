# Run Report — checkout-idempotency (checkout-idempotency-12-16T083952)

- Target: http://127.0.0.1:3000 (sandbox-preview, dbFingerprint aa338c2b6272e14c)
- Started: 2026-12-16T08:40:35.064Z · Ended: 2026-12-16T08:40:35.064Z
- Knobs: {"PAIRS":"10","SEQUENTIAL":"10"}
- k6 exit: code=0 signal=null

## Traffic (k6 summary)
- iterations: 30
- http_reqs: 106
- http_req_duration p50/p95/p99: - / 10621.3850045 / - ms
- http_req_failed rate: -
- checkout p95/p99: 0 / - ms
- paid_orders: 15 · checkouts: 42
- journeys completed: -

## App metrics delta (before → after)
- requests: 25 → 150 (+125)
- errors: 0 → 7 (+7)
- event-loop lag p95: 1 → 1 ms
- rss: 171.3 → 218.7 MB (trend 60s: 96.3 MB)
- fd: 36 → 36

## Database (pg before → after)
- statements calls: 3827775 → 3830802
- lock waits: 0 → 0
- activity states after: [{"state":null,"n":7},{"state":"active","n":1},{"state":"idle","n":18}]

## Generator self-load (rule 15 evidence)
- samples: 6; last k6 cpu/rss: 0.9 53272       00:25; loadavg last: 0.40 0.38 0.35 1/298 6384

## Scheduler / chat hub
- scheduler verdicts during run: 2/2 healthy
- chat hub broadcasts: 0 → 0; connected now: 0
- fault: none · recovery: n/a

## Integrity & alerts
- integrity: PASS (see integrity.json)
- alerts: see alerts.json
