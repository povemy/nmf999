# Run Report — baseline (baseline-12-16T025418)

- Target: http://127.0.0.1:3000 (sandbox-preview, dbFingerprint aa338c2b6272e14c)
- Started: 2026-12-16T02:57:44.688Z · Ended: 2026-12-16T02:57:44.688Z
- Knobs: {"RATE":"1","DURATION":"3m"}
- k6 exit: code=99 signal=null

## Traffic (k6 summary)
- iterations: 173
- http_reqs: 616
- http_req_duration p50/p95/p99: - / 1281.4915715 / - ms
- http_req_failed rate: -
- checkout p95/p99: 1890.3 / - ms
- paid_orders: 15 · checkouts: 27
- journeys completed: -

## App metrics delta (before → after)
- requests: 551 → 1286 (+735)
- errors: 0 → 0 (+0)
- event-loop lag p95: 1 → 2 ms
- rss: 265.8 → 326.6 MB (trend 60s: 34.8 MB)
- fd: 37 → 48

## Database (pg before → after)
- statements calls: 3228990 → 3236682
- lock waits: 0 → 0
- activity states after: [{"state":null,"n":7},{"state":"active","n":1},{"state":"idle","n":15}]

## Generator self-load (rule 15 evidence)
- samples: 40; last k6 cpu/rss: 0.5 46792       03:15; loadavg last: 0.02 0.11 0.22 1/302 5291

## Scheduler / chat hub
- scheduler verdicts during run: 13/13 healthy
- chat hub broadcasts: 0 → 0; connected now: 0
- fault: none · recovery: n/a

## Integrity & alerts
- integrity: FAIL (see integrity.json / integrity-failure.log)
- alerts: see alerts.json
