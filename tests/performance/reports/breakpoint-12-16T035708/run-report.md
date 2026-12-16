# Run Report — breakpoint (breakpoint-12-16T035708)

- Target: http://127.0.0.1:3000 (sandbox-preview, dbFingerprint aa338c2b6272e14c)
- Started: 2026-12-16T04:01:46.581Z · Ended: 2026-12-16T04:01:46.581Z
- Knobs: {"START":"10","PEAK":"60","STEP":"10","STEP_SECONDS":"45"}
- k6 exit: code=99 signal=null

## Traffic (k6 summary)
- iterations: 4436
- http_reqs: 22312
- http_req_duration p50/p95/p99: - / 10005.43864905 / - ms
- http_req_failed rate: -
- checkout p95/p99: 48689.85 / - ms
- paid_orders: 2 · checkouts: 70
- journeys completed: -

## App metrics delta (before → after)
- requests: 34013 → 56523 (+22510)
- errors: 628 → 2972 (+2344)
- event-loop lag p95: 1 → 3 ms
- rss: 440.6 → 869.5 MB (trend 60s: 21.2 MB)
- fd: 47 → 38

## Database (pg before → after)
- statements calls: 3475500 → 3490128
- lock waits: 0 → 0
- activity states after: [{"state":null,"n":7},{"state":"active","n":1},{"state":"idle","n":14}]

## Generator self-load (rule 15 evidence)
- samples: 52; last k6 cpu/rss: 6.4 423148      04:15; loadavg last: 0.96 0.43 0.25 2/323 8355

## Scheduler / chat hub
- scheduler verdicts during run: 7/7 healthy
- chat hub broadcasts: 0 → 0; connected now: 0
- fault: none · recovery: n/a

## Integrity & alerts
- integrity: PASS (see integrity.json)
- alerts: see alerts.json
