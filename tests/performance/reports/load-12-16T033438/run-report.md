# Run Report — load (load-12-16T033438)

- Target: http://127.0.0.1:3000 (sandbox-preview, dbFingerprint aa338c2b6272e14c)
- Started: 2026-12-16T03:38:31.007Z · Ended: 2026-12-16T03:38:31.007Z
- Knobs: {"START":"4","PEAK":"12","STEP":"4","STEP_SECONDS":"60"}
- k6 exit: code=99 signal=null

## Traffic (k6 summary)
- iterations: 669
- http_reqs: 4530
- http_req_duration p50/p95/p99: - / 16180.485019150003 / - ms
- http_req_failed rate: -
- checkout p95/p99: 54123.799999999996 / - ms
- paid_orders: 6 · checkouts: 49
- journeys completed: -

## App metrics delta (before → after)
- requests: 14707 → 19443 (+4736)
- errors: 24 → 100 (+76)
- event-loop lag p95: 1 → 1 ms
- rss: 322.5 → 322 MB (trend 60s: -160.3 MB)
- fd: 36 → 45

## Database (pg before → after)
- statements calls: 3364393 → 3389925
- lock waits: 0 → 0
- activity states after: [{"state":null,"n":7},{"state":"active","n":1},{"state":"idle","n":15}]

## Generator self-load (rule 15 evidence)
- samples: 43; last k6 cpu/rss: 2.2 220572      03:30; loadavg last: 0.17 0.20 0.15 2/304 7379

## Scheduler / chat hub
- scheduler verdicts during run: 13/13 healthy
- chat hub broadcasts: 0 → 0; connected now: 0
- fault: none · recovery: n/a

## Integrity & alerts
- integrity: PASS (see integrity.json)
- alerts: see alerts.json
