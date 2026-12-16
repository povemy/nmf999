# Run Report — stress (stress-12-16T033841)

- Target: http://127.0.0.1:3000 (sandbox-preview, dbFingerprint aa338c2b6272e14c)
- Started: 2026-12-16T03:41:50.069Z · Ended: 2026-12-16T03:41:50.069Z
- Knobs: {"PEAK":"20"}
- k6 exit: code=99 signal=null

## Traffic (k6 summary)
- iterations: 858
- http_reqs: 5246
- http_req_duration p50/p95/p99: - / 20043.218899 / - ms
- http_req_failed rate: -
- checkout p95/p99: 50750.5 / - ms
- paid_orders: 3 · checkouts: 36
- journeys completed: -

## App metrics delta (before → after)
- requests: 19538 → 24913 (+5375)
- errors: 102 → 364 (+262)
- event-loop lag p95: 1 → 2 ms
- rss: 334.3 → 371 MB (trend 60s: -118 MB)
- fd: 37 → 51

## Database (pg before → after)
- statements calls: 3391217 → 3413505
- lock waits: 0 → 0
- activity states after: [{"state":null,"n":7},{"state":"active","n":1},{"state":"idle","n":15}]

## Generator self-load (rule 15 evidence)
- samples: 34; last k6 cpu/rss: 3.3 281024      02:45; loadavg last: 0.16 0.22 0.17 2/305 7532

## Scheduler / chat hub
- scheduler verdicts during run: 9/9 healthy
- chat hub broadcasts: 0 → 0; connected now: 0
- fault: none · recovery: n/a

## Integrity & alerts
- integrity: PASS (see integrity.json)
- alerts: see alerts.json
