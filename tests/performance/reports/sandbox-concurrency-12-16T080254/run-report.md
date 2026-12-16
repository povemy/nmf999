# Run Report — sandbox-concurrency (sandbox-concurrency-12-16T080254)

- Target: http://127.0.0.1:3000 (sandbox-preview, dbFingerprint aa338c2b6272e14c)
- Started: 2026-12-16T08:06:15.715Z · Ended: 2026-12-16T08:06:15.715Z
- Knobs: {"VUS":"100","DURATION":"2m30s"}
- k6 exit: code=99 signal=null

## Traffic (k6 summary)
- iterations: 521
- http_reqs: 3355
- http_req_duration p50/p95/p99: - / 8954.909059299998 / - ms
- http_req_failed rate: -
- checkout p95/p99: 34548 / - ms
- paid_orders: 20 · checkouts: 81
- journeys completed: -

## App metrics delta (before → after)
- requests: 7165 → 10637 (+3472)
- errors: 1 → 59 (+58)
- event-loop lag p95: 1 → 2 ms
- rss: 262.1 → 264.4 MB (trend 60s: -154.3 MB)
- fd: 36 → 48

## Database (pg before → after)
- statements calls: 3664711 → 3688325
- lock waits: 0 → 0
- activity states after: [{"state":null,"n":7},{"state":"active","n":1},{"state":"idle","n":13}]

## Generator self-load (rule 15 evidence)
- samples: 37; last k6 cpu/rss: 1.8 112768      03:00; loadavg last: 0.15 0.11 0.10 1/288 3983

## Scheduler / chat hub
- scheduler verdicts during run: 12/12 healthy
- chat hub broadcasts: 0 → 0; connected now: 0
- fault: none · recovery: n/a

## Integrity & alerts
- integrity: PASS (see integrity.json)
- alerts: see alerts.json
