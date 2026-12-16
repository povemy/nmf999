# Run Report — smoke (smoke-12-16T024256)

- Target: http://127.0.0.1:3000 (sandbox-preview, dbFingerprint aa338c2b6272e14c)
- Started: 2026-12-16T02:43:07.878Z · Ended: 2026-12-16T02:43:07.878Z
- Knobs: {}
- k6 exit: code=107 signal=null

## Traffic (k6 summary)
- iterations: -
- http_reqs: -
- http_req_duration p50/p95/p99: - / - / - ms
- http_req_failed rate: -
- checkout p95/p99: 0 / - ms
- paid_orders: - · checkouts: -
- journeys completed: -

## App metrics delta (before → after)
- requests: 87 → 90 (+3)
- errors: 0 → 0 (+0)
- event-loop lag p95: 1 → 1 ms
- rss: 174.5 → 174.5 MB (trend 60s: 17.3 MB)
- fd: 37 → 35

## Database (pg before → after)
- statements calls: 3222239 → 3222246
- lock waits: 0 → 0
- activity states after: [{"state":null,"n":7},{"state":"active","n":1},{"state":"idle","n":14}]

## Generator self-load (rule 15 evidence)
- samples: 1; last k6 cpu/rss: 0.0 23736       00:00; loadavg last: 0.22 0.68 0.46 3/308 3929

## Scheduler / chat hub
- scheduler verdicts during run: 1/1 healthy
- chat hub broadcasts: 0 → 0; connected now: 0
- fault: none · recovery: n/a

## Integrity & alerts
- integrity: PASS (see integrity.json)
- alerts: see alerts.json
