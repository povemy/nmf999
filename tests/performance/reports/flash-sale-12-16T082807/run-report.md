# Run Report — flash-sale (flash-sale-12-16T082807)

- Target: http://127.0.0.1:3000 (sandbox-preview, dbFingerprint aa338c2b6272e14c)
- Started: 2026-12-16T08:28:43.952Z · Ended: 2026-12-16T08:28:43.952Z
- Knobs: {"VUS":"50","FLASH_STOCK":"10","POOL":"60"}
- k6 exit: code=0 signal=null

## Traffic (k6 summary)
- iterations: 50
- http_reqs: 140
- http_req_duration p50/p95/p99: - / 7601.115164649993 / - ms
- http_req_failed rate: -
- checkout p95/p99: 0 / - ms
- paid_orders: 9 · checkouts: 50
- journeys completed: -

## App metrics delta (before → after)
- requests: 44167 → 44324 (+157)
- errors: 1565 → 1599 (+34)
- event-loop lag p95: 1 → 1 ms
- rss: 378.7 → 402.5 MB (trend 60s: 28.9 MB)
- fd: 36 → 47

## Database (pg before → after)
- statements calls: 3809365 → 3812115
- lock waits: 0 → 0
- activity states after: [{"state":null,"n":7},{"state":"active","n":1},{"state":"idle","n":13}]

## Generator self-load (rule 15 evidence)
- samples: 4; last k6 cpu/rss: 1.7 63744       00:15; loadavg last: 0.41 0.39 0.29 1/289 5173

## Scheduler / chat hub
- scheduler verdicts during run: 2/2 healthy
- chat hub broadcasts: 0 → 0; connected now: 0
- fault: none · recovery: n/a

## Integrity & alerts
- integrity: PASS (see integrity.json)
- alerts: see alerts.json
