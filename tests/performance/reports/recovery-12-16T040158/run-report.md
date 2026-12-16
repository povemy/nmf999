# Run Report — recovery (recovery-12-16T040158)

- Target: http://127.0.0.1:3000 (sandbox-preview, dbFingerprint aa338c2b6272e14c)
- Started: 2026-12-16T04:06:43.703Z · Ended: 2026-12-16T04:06:43.703Z
- Knobs: {"FAULT_AFTER":"90","RATE":"3","DURATION":"4m"}
- k6 exit: code=99 signal=null

## Traffic (k6 summary)
- iterations: 468
- http_reqs: 2720
- http_req_duration p50/p95/p99: - / 1448.2401040999998 / - ms
- http_req_failed rate: -
- checkout p95/p99: 3665.8999999999987 / - ms
- paid_orders: 31 · checkouts: 64
- journeys completed: -

## App metrics delta (before → after)
- requests: 56617 → 1725 (+-54892)
- errors: 3044 → 0 (+-3044)
- event-loop lag p95: 3 → 2 ms
- rss: 549 → 176 MB (trend 60s: -130.4 MB)
- fd: 35 → 36

## Database (pg before → after)
- statements calls: 3491350 → 3514555
- lock waits: 0 → 0
- activity states after: [{"state":null,"n":7},{"state":"active","n":1},{"state":"idle","n":15}]

## Generator self-load (rule 15 evidence)
- samples: 54; last k6 cpu/rss: 1.1 65564       04:25; loadavg last: 0.11 0.30 0.25 1/304 8607

## Scheduler / chat hub
- scheduler verdicts during run: 16/16 healthy
- chat hub broadcasts: 0 → 0; connected now: 0
- fault: {"killedAt":"2026-12-16T04:03:37.575Z","pid":"3486"} · recovery: {"detectedAfterMs":8,"at":"2026-12-16T04:06:39.428Z"}

## Integrity & alerts
- integrity: PASS (see integrity.json)
- alerts: see alerts.json
