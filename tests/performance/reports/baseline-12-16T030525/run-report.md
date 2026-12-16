# Run Report — baseline (baseline-12-16T030525)

- Target: http://127.0.0.1:3000 (sandbox-preview, dbFingerprint aa338c2b6272e14c)
- Started: 2026-12-16T03:08:59.444Z · Ended: 2026-12-16T03:08:59.444Z
- Knobs: {"RATE":"1","DURATION":"3m"}
- k6 exit: code=0 signal=null

## Traffic (k6 summary)
- iterations: 172
- http_reqs: 527
- http_req_duration p50/p95/p99: - / 1390.227924899999 / - ms
- http_req_failed rate: -
- checkout p95/p99: 1963.4999999999998 / - ms
- paid_orders: 12 · checkouts: 28
- journeys completed: -

## App metrics delta (before → after)
- requests: 1997 → 2649 (+652)
- errors: 0 → 0 (+0)
- event-loop lag p95: 2 → 1 ms
- rss: 354.7 → 396.7 MB (trend 60s: 15.2 MB)
- fd: 35 → 37

## Database (pg before → after)
- statements calls: 3245717 → 3253557
- lock waits: 0 → 0
- activity states after: [{"state":null,"n":7},{"state":"active","n":1},{"state":"idle","n":15}]

## Generator self-load (rule 15 evidence)
- samples: 40; last k6 cpu/rss: 0.5 46500       03:15; loadavg last: 0.00 0.02 0.10 1/304 5942

## Scheduler / chat hub
- scheduler verdicts during run: 13/13 healthy
- chat hub broadcasts: 0 → 0; connected now: 0
- fault: none · recovery: n/a

## Integrity & alerts
- integrity: PASS (see integrity.json)
- alerts: see alerts.json
