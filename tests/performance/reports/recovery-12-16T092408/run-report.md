# Run Report — recovery (recovery-12-16T092408)

- Target: http://127.0.0.1:3000 (sandbox-preview, dbFingerprint aa338c2b6272e14c)
- Started: 2026-12-16T09:28:54.994Z · Ended: 2026-12-16T09:28:54.994Z
- Knobs: {"FAULT_AFTER":"90"}
- k6 exit: code=99 signal=null

## Traffic (k6 summary)
- iterations: 458
- http_reqs: 2705
- http_req_duration p50/p95/p99: - / 1699.6897743999982 / - ms
- http_req_failed rate: -
- checkout p95/p99: 5066 / - ms
- paid_orders: 43 · checkouts: 70
- journeys completed: -

## App metrics delta (before → after)
- requests: 13036 → 1765 (+-11271)
- errors: 540 → 0 (+-540)
- event-loop lag p95: 1 → 1 ms
- rss: 478.3 → 180.7 MB (trend 60s: -147.7 MB)
- fd: 36 → 36

## Database (pg before → after)
- statements calls: 3926477 → 3951006
- lock waits: 0 → 0
- activity states after: [{"state":null,"n":7},{"state":"active","n":1},{"state":"idle","n":18}]

## Generator self-load (rule 15 evidence)
- samples: 54; last k6 cpu/rss: 1.1 65976       04:25; loadavg last: 0.39 0.17 0.12 3/307 8558

## Scheduler / chat hub
- scheduler verdicts during run: 17/17 healthy
- chat hub broadcasts: 0 → 0; connected now: 0
- fault: {"killedAt":"2026-12-16T09:25:48.166Z","pid":"6821"} · recovery: {"detectedAfterMs":7,"at":"2026-12-16T09:28:50.494Z"}

## Integrity & alerts
- integrity: PASS (see integrity.json)
- alerts: see alerts.json
