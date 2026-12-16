# Run Report — normal (normal-12-16T030913)

- Target: http://127.0.0.1:3000 (sandbox-preview, dbFingerprint aa338c2b6272e14c)
- Started: 2026-12-16T03:13:44.136Z · Ended: 2026-12-16T03:13:44.136Z
- Knobs: {"RATE":"3","DURATION":"4m"}
- k6 exit: code=99 signal=null

## Traffic (k6 summary)
- iterations: 726
- http_reqs: 2105
- http_req_duration p50/p95/p99: - / 1808.466789399999 / - ms
- http_req_failed rate: -
- checkout p95/p99: 3204.3999999999996 / - ms
- paid_orders: 49 · checkouts: 103
- journeys completed: -

## App metrics delta (before → after)
- requests: 2667 → 4897 (+2230)
- errors: 0 → 0 (+0)
- event-loop lag p95: 1 → 1 ms
- rss: 397.1 → 403.6 MB (trend 60s: 55 MB)
- fd: 36 → 35

## Database (pg before → after)
- statements calls: 3253967 → 3278390
- lock waits: 0 → 0
- activity states after: [{"state":null,"n":7},{"state":"active","n":1},{"state":"idle","n":15}]

## Generator self-load (rule 15 evidence)
- samples: 51; last k6 cpu/rss: 1.0 60400       04:10; loadavg last: 0.10 0.15 0.13 1/305 6132

## Scheduler / chat hub
- scheduler verdicts during run: 17/17 healthy
- chat hub broadcasts: 0 → 0; connected now: 0
- fault: none · recovery: n/a

## Integrity & alerts
- integrity: PASS (see integrity.json)
- alerts: see alerts.json
