# Run Report — sandbox-arrival (sandbox-arrival-12-16T080957)

- Target: http://127.0.0.1:3000 (sandbox-preview, dbFingerprint aa338c2b6272e14c)
- Started: 2026-12-16T08:13:17.129Z · Ended: 2026-12-16T08:13:17.129Z
- Knobs: {"RATE":"5","DURATION":"2m30s"}
- k6 exit: code=99 signal=null

## Traffic (k6 summary)
- iterations: 555
- http_reqs: 3641
- http_req_duration p50/p95/p99: - / 10213.922617 / - ms
- http_req_failed rate: -
- checkout p95/p99: 42391.79999999999 / - ms
- paid_orders: 8 · checkouts: 49
- journeys completed: -

## App metrics delta (before → after)
- requests: 12474 → 16223 (+3749)
- errors: 59 → 115 (+56)
- event-loop lag p95: 1 → 1 ms
- rss: 382.5 → 249.2 MB (trend 60s: -180.2 MB)
- fd: 35 → 49

## Database (pg before → after)
- statements calls: 3704780 → 3727553
- lock waits: 0 → 0
- activity states after: [{"state":null,"n":7},{"state":"active","n":1},{"state":"idle in transaction","n":1},{"state":"idle","n":12}]

## Generator self-load (rule 15 evidence)
- samples: 37; last k6 cpu/rss: 2.0 150936      03:00; loadavg last: 0.19 0.23 0.14 1/290 4313

## Scheduler / chat hub
- scheduler verdicts during run: 12/12 healthy
- chat hub broadcasts: 0 → 0; connected now: 0
- fault: none · recovery: n/a

## Integrity & alerts
- integrity: PASS (see integrity.json)
- alerts: see alerts.json
