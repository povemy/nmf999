# Run Report — smoke (smoke-12-16T024333)

- Target: http://127.0.0.1:3000 (sandbox-preview, dbFingerprint aa338c2b6272e14c)
- Started: 2026-12-16T02:43:44.215Z · Ended: 2026-12-16T02:43:44.215Z
- Knobs: {}
- k6 exit: code=107 signal=null

## Traffic (k6 summary)
- iterations: -
- http_reqs: 2
- http_req_duration p50/p95/p99: - / 121.6812253 / - ms
- http_req_failed rate: -
- checkout p95/p99: 0 / - ms
- paid_orders: - · checkouts: -
- journeys completed: -

## App metrics delta (before → after)
- requests: 110 → 126 (+16)
- errors: 0 → 0 (+0)
- event-loop lag p95: 1 → 1 ms
- rss: 174.5 → 175.2 MB (trend 60s: 0.7 MB)
- fd: 36 → 47

## Database (pg before → after)
- statements calls: 3222519 → 3222616
- lock waits: 0 → 0
- activity states after: [{"state":null,"n":7},{"state":"active","n":1},{"state":"idle","n":15}]

## Generator self-load (rule 15 evidence)
- samples: 1; last k6 cpu/rss: 0.0 23016       00:00; loadavg last: 0.12 0.61 0.45 4/308 4024

## Scheduler / chat hub
- scheduler verdicts during run: 1/1 healthy
- chat hub broadcasts: 0 → 0; connected now: 0
- fault: none · recovery: n/a

## Integrity & alerts
- integrity: PASS (see integrity.json)
- alerts: see alerts.json
