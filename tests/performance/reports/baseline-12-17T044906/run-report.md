# Run Report — baseline (baseline-12-17T044906)

- Target: http://127.0.0.1:3000 (sandbox-preview, dbFingerprint aa338c2b6272e14c)
- Started: 2026-12-17T04:52:50.892Z · Ended: 2026-12-17T04:52:50.892Z
- Knobs: {}
- k6 exit: code=99 signal=null

## Traffic (k6 summary)
- iterations: 181
- http_reqs: 816
- http_req_duration p50/p95/p99: - / 46.587645499999994 / - ms
- http_req_failed rate: -
- checkout p95/p99: 0 / - ms
- paid_orders: - · checkouts: -
- journeys completed: -

## App metrics delta (before → after)
- requests: 122 → 1071 (+949)
- errors: 1 → 1 (+0)
- event-loop lag p95: 1 → 2 ms
- rss: 172.4 → 220.1 MB (trend 60s: 21.4 MB)
- fd: 36 → 36

## Database (pg before → after)
- statements calls: 3525 → 3547
- lock waits: 0 → 0
- activity states after: [{"state":null,"n":8},{"state":"active","n":1},{"state":"idle","n":14}]

## Generator self-load (rule 15 evidence)
- samples: 42; last k6 cpu/rss: 0.6 52728       03:25; loadavg last: 0.06 0.14 0.09 1/330 4893

## Scheduler / chat hub
- scheduler verdicts during run: 14/14 healthy
- chat hub broadcasts: 0 → 0; connected now: 0
- fault: none · recovery: n/a

## Integrity & alerts
- integrity: PASS (see integrity.json)
- alerts: see alerts.json
