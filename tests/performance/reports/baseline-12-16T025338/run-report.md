# Run Report — baseline (baseline-12-16T025338)

- Target: http://127.0.0.1:3000 (sandbox-preview, dbFingerprint aa338c2b6272e14c)
- Started: 2026-12-16T02:53:49.946Z · Ended: 2026-12-16T02:53:49.946Z
- Knobs: {"RATE":"1","DURATION":"3m"}
- k6 exit: code=107 signal=null

## Traffic (k6 summary)
- iterations: -
- http_reqs: -
- http_req_duration p50/p95/p99: - / - / - ms
- http_req_failed rate: -
- checkout p95/p99: - / - ms
- paid_orders: - · checkouts: -
- journeys completed: -

## App metrics delta (before → after)
- requests: 519 → 530 (+11)
- errors: 0 → 0 (+0)
- event-loop lag p95: 1 → 1 ms
- rss: 254.5 → 255.3 MB (trend 60s: -11.9 MB)
- fd: 36 → 36

## Database (pg before → after)
- statements calls: 3228510 → 3228687
- lock waits: 0 → 0
- activity states after: [{"state":null,"n":7},{"state":"active","n":1},{"state":"idle","n":15}]

## Generator self-load (rule 15 evidence)
- samples: 1; last k6 cpu/rss: 0.0 16312       00:00; loadavg last: 0.23 0.19 0.27 3/302 5071

## Scheduler / chat hub
- scheduler verdicts during run: 1/1 healthy
- chat hub broadcasts: 0 → 0; connected now: 0
- fault: none · recovery: n/a

## Integrity & alerts
- integrity: PASS (see integrity.json)
- alerts: see alerts.json
