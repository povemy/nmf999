# Run Report — sandbox-arrival (sandbox-arrival-12-16T080629)

- Target: http://127.0.0.1:3000 (sandbox-preview, dbFingerprint aa338c2b6272e14c)
- Started: 2026-12-16T08:09:47.534Z · Ended: 2026-12-16T08:09:47.534Z
- Knobs: {"RATE":"2","DURATION":"2m30s"}
- k6 exit: code=99 signal=null

## Traffic (k6 summary)
- iterations: 290
- http_reqs: 1718
- http_req_duration p50/p95/p99: - / 1508.7065436499981 / - ms
- http_req_failed rate: -
- checkout p95/p99: 4365 / - ms
- paid_orders: 27 · checkouts: 41
- journeys completed: -

## App metrics delta (before → after)
- requests: 10647 → 12467 (+1820)
- errors: 59 → 59 (+0)
- event-loop lag p95: 1 → 1 ms
- rss: 276.2 → 370.8 MB (trend 60s: 3.1 MB)
- fd: 35 → 48

## Database (pg before → after)
- statements calls: 3688634 → 3704374
- lock waits: 0 → 0
- activity states after: [{"state":null,"n":7},{"state":"active","n":1},{"state":"idle","n":13}]

## Generator self-load (rule 15 evidence)
- samples: 37; last k6 cpu/rss: 1.1 69424       03:00; loadavg last: 0.11 0.14 0.10 1/288 4145

## Scheduler / chat hub
- scheduler verdicts during run: 12/12 healthy
- chat hub broadcasts: 0 → 0; connected now: 0
- fault: none · recovery: n/a

## Integrity & alerts
- integrity: PASS (see integrity.json)
- alerts: see alerts.json
