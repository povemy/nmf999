#!/usr/bin/env python3
"""bench-summarize.py <RUN_FOLDER> [<RUN_FOLDER> ...] — compact metrics digest
of tests/performance/reports/<RUN_ID>/ evidence folders for the benchmark reports.
Prints one block per run: k6 traffic, funnel percentiles, outcomes, generator
self-load, integrity, alerts, app-metrics deltas."""
import json, sys, os, glob

def jload(p, default=None):
    try:
        with open(p) as f: return json.load(f)
    except Exception: return default

def pct(k6, metric, field):
    try: return k6["metrics"][metric][field]
    except Exception: return None

def fmt(v, unit=""):
    if v is None: return "-"
    if isinstance(v, float) and v < 1: return f"{v:.4f}{unit}"
    return f"{v:g}{unit}" if isinstance(v, (int, float)) else f"{v}"

for folder in sys.argv[1:]:
    rid = os.path.basename(folder.rstrip("/"))
    k6 = jload(os.path.join(folder, "k6-summary.json"), {})
    integrity = jload(os.path.join(folder, "integrity.json"), {})
    alerts = jload(os.path.join(folder, "alerts.json"), {})
    gen = jload(os.path.join(folder, "generator-load.json"), []) or []
    before = jload(os.path.join(folder, "app-metrics-before.json"), {}) or {}
    after = jload(os.path.join(folder, "app-metrics-after.json"), {}) or {}
    cfg = jload(os.path.join(folder, "config-used.json"), {}) or {}
    trend = jload(os.path.join(folder, "metrics-trend.json"), []) or []
    m = k6.get("metrics", {})
    def val(name, field):
        x = m.get(name, {})
        return x.get(field) if isinstance(x, dict) else None

    # funnel latency percentiles
    def lat(name):
        x = m.get(name, {})
        return {k: x.get(k) for k in ("avg", "med", "p(90)", "p(95)", "p(99)", "max")} if isinstance(x, dict) else {}

    print(f"### {rid}")
    print(f"knobs: {json.dumps(cfg.get('knobs', {}))}  started: {cfg.get('startedAt','-')}")
    it = val("iterations", "count")
    reqs = val("http_reqs", "count")
    print(f"iterations={it}  http_reqs={reqs}  dropped_iters={val('iterations_dropped','count') or val('dropped_iterations','count')}")
    print(f"http_req_duration p50={fmt(val('http_req_duration','p(50)'))}ms p95={fmt(val('http_req_duration','p(95)'))}ms p99={fmt(val('http_req_duration','p(99)'))}ms")
    print(f"http_req_failed rate={fmt(val('http_req_failed','rate'))}")
    for stage in ("home","browse","search","pdp","store","cart","checkout","webhook","payment","seller"):
        l = lat(f"funnel_{stage}_ms")
        if l:
            print(f"  {stage:9s} med={fmt(l.get('med'))}ms p95={fmt(l.get('p(95)'))}ms p99={fmt(l.get('p(99)'))}ms max={fmt(l.get('max'))}ms")
    for name in ("checkout_create_total","paid_orders_total","duplicate_webhooks_total","journey_total",
                 "flash_buyers_total","idem_resubmit_total","idem_webhook_total","seller_mutation_total","seller_read_total"):
        x = m.get(name)
        if isinstance(x, dict) and x.get("count") is not None:
            print(f"  {name}: {x.get('count')}  rates={json.dumps(x.get('values') or {})}" if "values" in x else f"  {name}: {x.get('count')}  (tagged)")
    # vus max
    print(f"vus max={fmt(val('vus','max'))} active_max={fmt(val('vus','value'))}")
    # generator evidence
    if gen:
        k6cpu = [g.get("k6") for g in gen if g.get("k6")]
        last = gen[-1]
        print(f"generator: samples={len(gen)} loadavg_last={last.get('loadavg','-')} k6_proc_last={last.get('k6','-')}")
    # app deltas
    try:
        b = before.get("data", before); a = after.get("data", after)
        print(f"app: requests {b.get('totals',{}).get('requests','?')} -> {a.get('totals',{}).get('requests','?')}  errors {b.get('totals',{}).get('errors','?')} -> {a.get('totals',{}).get('errors','?')}")
        print(f"     lagP95 {b.get('eventLoopLag',{}).get('p95Ms','?')} -> {a.get('eventLoopLag',{}).get('p95Ms','?')}ms  rss {b.get('process',{}).get('rssMb','?')} -> {a.get('process',{}).get('rssMb','?')}MB  inflightMax={a.get('inFlight',{}).get('max','?')}")
    except Exception as e:
        pass
    print(f"integrity: failures={integrity.get('failures','-')} checks={len(integrity.get('checks',[]))}")
    if alerts:
        crit = alerts.get("critical") or alerts.get("CRITICAL") or []
        warn = alerts.get("warning") or alerts.get("WARN") or []
        print(f"alerts: critical={len(crit) if isinstance(crit,list) else crit} warn={len(warn) if isinstance(warn,list) else warn}")
    print()
