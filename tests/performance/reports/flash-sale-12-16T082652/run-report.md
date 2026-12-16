# Run Report — flash-sale (flash-sale-12-16T082652)

- Target: http://127.0.0.1:3000 (sandbox-preview, dbFingerprint aa338c2b6272e14c)
- Started: 2026-12-16T08:27:26.714Z · Ended: 2026-12-16T08:27:26.714Z
- Knobs: {"VUS":"25","FLASH_STOCK":"10"}
- k6 exit: code=0 signal=null

## Traffic (k6 summary)
- iterations: 25
- http_reqs: 71
- http_req_duration p50/p95/p99: - / 6726.4014465 / - ms
- http_req_failed rate: -
- checkout p95/p99: 0 / - ms
- paid_orders: 5 · checkouts: 25
- journeys completed: -

## App metrics delta (before → after)
- requests: 44042 → 44132 (+90)
- errors: 1551 → 1565 (+14)
- event-loop lag p95: 1 → 1 ms
- rss: 358.8 → 372.6 MB (trend 60s: -174.4 MB)
- fd: 35 → 36

## Database (pg before → after)
- statements calls: 3806629 → 3808491
- lock waits: 0 → 0
- activity states after: [{"state":null,"n":7},{"state":"active","n":1},{"state":"idle","n":13}]

## Generator self-load (rule 15 evidence)
- samples: 4; last k6 cpu/rss: 1.1 48436       00:15; loadavg last: 0.55 0.38 0.28 2/288 5019

## Scheduler / chat hub
- scheduler verdicts during run: 2/2 healthy
- chat hub broadcasts: 0 → 0; connected now: 0
- fault: none · recovery: n/a

## Integrity & alerts
- integrity: PASS (see integrity.json)
- alerts: see alerts.json
