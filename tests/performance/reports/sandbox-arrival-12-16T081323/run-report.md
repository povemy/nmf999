# Run Report — sandbox-arrival (sandbox-arrival-12-16T081323)

- Target: http://127.0.0.1:3000 (sandbox-preview, dbFingerprint aa338c2b6272e14c)
- Started: 2026-12-16T08:16:45.845Z · Ended: 2026-12-16T08:16:45.845Z
- Knobs: {"RATE":"10","DURATION":"2m30s"}
- k6 exit: code=99 signal=null

## Traffic (k6 summary)
- iterations: 884
- http_reqs: 5592
- http_req_duration p50/p95/p99: - / 25664.951992349997 / - ms
- http_req_failed rate: -
- checkout p95/p99: 72196.2 / - ms
- paid_orders: - · checkouts: 43
- journeys completed: -

## App metrics delta (before → after)
- requests: 16230 → 22007 (+5777)
- errors: 115 → 432 (+317)
- event-loop lag p95: 1 → 1 ms
- rss: 269.6 → 289.4 MB (trend 60s: -186 MB)
- fd: 35 → 52

## Database (pg before → after)
- statements calls: 3727935 → 3752648
- lock waits: 0 → 0
- activity states after: [{"state":null,"n":7},{"state":"active","n":1},{"state":"idle","n":13}]

## Generator self-load (rule 15 evidence)
- samples: 37; last k6 cpu/rss: 2.9 245528      03:00; loadavg last: 0.22 0.25 0.17 1/288 4479

## Scheduler / chat hub
- scheduler verdicts during run: 8/8 healthy
- chat hub broadcasts: 0 → 0; connected now: 0
- fault: none · recovery: n/a

## Integrity & alerts
- integrity: PASS (see integrity.json)
- alerts: see alerts.json
