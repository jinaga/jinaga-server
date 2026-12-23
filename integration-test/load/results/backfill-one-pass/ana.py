# The trigger's decision for queue workers against the after-the-fact cost
# comparison (decision.sh's runs). A copy of results/init-cost/ana.py; its
# blog-matrix tables print only where matrix/ exists, which it does not here.
#   python3 ana.py > ana-decision.md
import csv, json, os, statistics
from collections import defaultdict
here = os.path.dirname(os.path.abspath(__file__))
H_READS = 72          # polls of one worker per 6 h horizon at a 5-minute period
WRITE_MS = 1.0        # connection time a landing write adds (hitCostMs)

def load(sub):
    p = os.path.join(here, sub, "runs.csv")
    return list(csv.DictReader(open(p))) if os.path.exists(p) else []

def instances(r):
    return json.loads(r["instances"].replace(";", ",")) if r.get("instances") else []

rows = load("queue-worker")
base = load("queue-worker-base")
cells = defaultdict(dict)
for r in rows:
    cells[(int(r["history"]), int(r["K"]))].setdefault(r["mechanism"], []).append(r)
for r in base:
    cells[(int(r["history"]), int(r["K"]))].setdefault("base " + r["mechanism"], []).append(r)
mean = lambda rs, k: statistics.mean(float(r[k]) for r in rs)

# Per feed, a fallback read's connection time is the store's own measure of
# it (the trigger instances' f, wall from the read's first checkout to its
# last release), averaged over the two queues; the fallback run's pool hold
# per request, the mean over both feeds, is shown beside it as a check.
print("| history | workers | fallback hold ms/req (both feeds) | log+cache hold ms/req | feed | fallback read ms | init ms (measured) | saved per horizon ms | after the fact | trigger (probe) | its estimate | its net, steady | trigger before (20·f̂) |")
print("|---|---|---|---|---|---|---|---|---|---|---|---|---|")
agree = disagree = 0
for (h, K) in sorted(cells):
    c = cells[(h, K)]
    if "fallback" not in c or "log-forced+cache" not in c:
        continue
    f = mean(c["fallback"], "hold_ms_per_req")
    l = mean(c["log-forced+cache"], "hold_ms_per_req")
    forced = defaultdict(list)
    for r in c["log-forced+cache"]:
        for i in instances(r):
            forced[i["id"].split("-", 1)[1]].append(i["c"])
    trig = defaultdict(list)
    for r in c.get("log+cache", []):
        for i in instances(r):
            trig[i["id"].split("-", 1)[1]].append(i)
    before = defaultdict(list)
    for r in c.get("base log+cache", []):
        for i in instances(r):
            before["?"].append(i["s"])
    rate = float(c["fallback"][0]["rate_per_h"])
    for feed in ("completions", "open"):
        init = statistics.mean(forced[feed]) if forced[feed] else float("nan")
        t = trig.get(feed, [])
        fs = [i["f"] for i in t if i.get("f") is not None]
        ff = statistics.mean(fs) if fs else f
        # Landing writes per horizon per feed: items and completions at `rate` per hour.
        landing = rate * 6 * (2 if feed == "open" else 1)
        saved = K * H_READS * (ff - l) - landing * WRITE_MS
        pays = saved > init
        logged = [i["s"] == "ready" for i in t]
        verdict = "–" if not t else ("logged" if all(logged) else "not logged" if not any(logged) else f"{sum(logged)}/{len(logged)} logged")
        est = "–" if not t else f"{statistics.mean(i['c'] for i in t):.0f}" + ("" if all(i.get("k") for i in t) else " (bound)")
        # The run ends before the decayed counts reach steady state: scale
        # each instance's net by K·72 reads over the decayed reads it had.
        steady = [i["n"] * K * H_READS / i["r"] for i in t if i["r"] > 0]
        st = "–" if not steady else f"{statistics.mean(steady):.0f}" + ("" if all((sv > i["c"]) == (i["s"] == "ready") for sv, i in zip(steady, t)) else " †")
        if t and (all(logged) or not any(logged)):
            if all(logged) == pays: agree += 1
            else: disagree += 1
        b = before.get("?", [])
        bv = "–" if not b else f"{sum(s == 'ready' for s in b)}/{len(b)} logged (both feeds)"
        print(f"| {h:,} | {K} | {f:.2f} | {l:.2f} | {feed} | {ff:.2f} | {init:.0f} | {saved:.0f} | {'pays' if pays else 'does not pay'} | {verdict} | {est} | {st} | {bv if feed == 'completions' else ''} |")
print(f"\nTrigger agrees with the after-the-fact comparison in {agree} of {agree + disagree} feed-cells.")
print("† the trigger's net, projected to steady state, passes its estimate: it would log the instance once its counts settle.\n")
print("| history | workers | probes | probe ms, summed | probe ms per instance | init ms of the logs it made |")
print("|---|---|---|---|---|---|")
for (h, K) in sorted(cells):
    for r in cells[(h, K)].get("log+cache", []):
        print(f"| {h:,} | {K} | {r['probes']} | {float(r['probe_ms']):.0f} | {float(r['probe_ms']) / max(1, int(r['probes'])):.0f} | {float(r['init_conn_ms']):.0f} |")

# Matrix
def mrows(sub):
    return load(sub)
for sub, label in (("matrix", "probe (this change)"), ("matrix-base", "20·f̂ (6a4566e)")):
    rs = mrows(sub)
    if not rs: continue
    print(f"\n**{label}**\n")
    print("| R | W | reads/s | logs ready | inits | init ms total | PG CPU ms/read |")
    print("|---|---|---|---|---|---|---|")
    for r in rs:
        print(f"| {r['readers']} | {r['writers']} | {float(r['reads_per_s']):,.0f} | {r['log_ready_instances']} | {r['log_inits_total']} | {r['log_init_ms_total']} | {r['pg_cpu_ms_per_read']} |")
