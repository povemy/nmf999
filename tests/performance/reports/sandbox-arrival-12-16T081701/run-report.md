# Run Report — sandbox-arrival (sandbox-arrival-12-16T081701)

- Target: http://127.0.0.1:3000 (sandbox-preview, dbFingerprint aa338c2b6272e14c)
- Started: 2026-12-16T08:19:42.006Z · Ended: 2026-12-16T08:19:42.006Z
- Knobs: {"RATE":"20","DURATION":"2m30s"}
- k6 exit: code=99 signal=null

## Traffic (k6 summary)
- iterations: 1717
- http_reqs: 9573
- http_req_duration p50/p95/p99: - / 18324.797681199994 / - ms
- http_req_failed rate: -
- checkout p95/p99: 70505 / - ms
- paid_orders: - · checkouts: 47
- journeys completed: -

## App metrics delta (before → after)
- requests: 22126 → 31819 (+9693)
- errors: 437 → 1461 (+1024)
- event-loop lag p95: 1 → 2 ms
- rss: 299.8 → 633.3 MB (trend 60s: 156.8 MB)
- fd: 47 → 39

## Database (pg before → after)
- statements calls: 3753874 → 3768893
- lock waits: 0 → 0
- activity states after: [{"state":null,"n":7},{"state":"active","n":1},{"state":"idle","n":13}]

## Generator self-load (rule 15 evidence)
- samples: 28; last k6 cpu/rss: 5.7 391032      02:15; loadavg last: 0.87 0.46 0.26 6/300 4628

## Scheduler / chat hub
- scheduler verdicts during run: 5/5 healthy
- chat hub broadcasts: 0 → 0; connected now: 0
- fault: none · recovery: n/a

## Integrity & alerts
- integrity: PASS (see integrity.json)
- alerts: see alerts.json
