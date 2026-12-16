# Run Report — normal (normal-12-16T032932)

- Target: http://127.0.0.1:3000 (sandbox-preview, dbFingerprint aa338c2b6272e14c)
- Started: 2026-12-16T03:34:17.033Z · Ended: 2026-12-16T03:34:17.033Z
- Knobs: {"RATE":"2","DURATION":"4m"}
- k6 exit: code=99 signal=null

## Traffic (k6 summary)
- iterations: 537
- http_reqs: 2992
- http_req_duration p50/p95/p99: - / 1781.3978048999995 / - ms
- http_req_failed rate: -
- checkout p95/p99: 4571 / - ms
- paid_orders: 22 · checkouts: 66
- journeys completed: -

## App metrics delta (before → after)
- requests: 11541 → 14686 (+3145)
- errors: 24 → 24 (+0)
- event-loop lag p95: 1 → 1 ms
- rss: 315.9 → 308.9 MB (trend 60s: -121.8 MB)
- fd: 35 → 47

## Database (pg before → after)
- statements calls: 3336347 → 3363738
- lock waits: 0 → 0
- activity states after: [{"state":null,"n":7},{"state":"active","n":1},{"state":"idle","n":14}]

## Generator self-load (rule 15 evidence)
- samples: 54; last k6 cpu/rss: 1.2 75356       04:25; loadavg last: 0.49 0.26 0.15 1/303 7203

## Scheduler / chat hub
- scheduler verdicts during run: 18/18 healthy
- chat hub broadcasts: 0 → 0; connected now: 0
- fault: none · recovery: n/a

## Integrity & alerts
- integrity: PASS (see integrity.json)
- alerts: see alerts.json
