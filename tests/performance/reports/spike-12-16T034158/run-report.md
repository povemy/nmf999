# Run Report — spike (spike-12-16T034158)

- Target: http://127.0.0.1:3000 (sandbox-preview, dbFingerprint aa338c2b6272e14c)
- Started: 2026-12-16T03:44:40.813Z · Ended: 2026-12-16T03:44:40.813Z
- Knobs: {"PEAK":"25"}
- k6 exit: code=99 signal=null

## Traffic (k6 summary)
- iterations: 729
- http_reqs: 4539
- http_req_duration p50/p95/p99: - / 30221.86237329997 / - ms
- http_req_failed rate: -
- checkout p95/p99: 68837.89999999998 / - ms
- paid_orders: - · checkouts: 12
- journeys completed: -

## App metrics delta (before → after)
- requests: 25047 → 29738 (+4691)
- errors: 373 → 626 (+253)
- event-loop lag p95: 1 → 2 ms
- rss: 332.4 → 328.6 MB (trend 60s: -178 MB)
- fd: 37 → 40

## Database (pg before → after)
- statements calls: 3415270 → 3433032
- lock waits: 0 → 0
- activity states after: [{"state":null,"n":7},{"state":"active","n":1},{"state":"idle in transaction","n":1},{"state":"idle","n":14}]

## Generator self-load (rule 15 evidence)
- samples: 30; last k6 cpu/rss: 3.2 292796      02:25; loadavg last: 0.20 0.22 0.18 1/305 7675

## Scheduler / chat hub
- scheduler verdicts during run: 7/7 healthy
- chat hub broadcasts: 0 → 0; connected now: 0
- fault: none · recovery: n/a

## Integrity & alerts
- integrity: PASS (see integrity.json)
- alerts: see alerts.json
