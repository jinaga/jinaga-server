#!/usr/bin/env python3
"""Summarise results/writecost.csv: the feed log's write cost per shape.

    python3 analyze-writecost.py [results-dir]  -> markdown tables, writecost-summary.json

Overhead of a configuration = its value minus the log-disabled (fallback)
value for the same fact type and writer count, per rep pair, then averaged.
Postgres CPU is net of the idle rate each process measured before writing.
"""
import csv, json, os, statistics as st, sys
from collections import defaultdict

D = sys.argv[1] if len(sys.argv) > 1 else os.path.join(os.path.dirname(os.path.abspath(__file__)), "results")
rows = list(csv.DictReader(open(f"{D}/writecost.csv")))
f = lambda r, k: float(r[k]) if r.get(k, "") not in ("", None) else 0.0

# Fact types whose arrival can change a shape's log (pin types of its inverses).
RELEVANT = {
    "sitePosts": {"post"},
    "siteLivePosts": {"post", "deletion"},
    "postComments": {"comment"},
}
ALL = "sitePosts+postComments+siteLivePosts"
# CPU saved per read by a logged instance (RESULTS.md, rate sweep 0.5-50/s,
# ~50-tuple instances): mean and range.
SAVED = {"mean": 0.48, "lo": 0.42, "hi": 0.56}
TYPES = ["post", "deletion", "comment", "title"]

def key(r): return (r["mechanism"], r["shapes"], r["k"], r["fact_type"], int(r["writers"]))
by = defaultdict(list)
for r in rows: by[key(r)].append(r)

def agg(vals):
    vals = [v for v in vals if v is not None]
    if not vals: return None
    return {"mean": st.mean(vals), "min": min(vals), "max": max(vals), "n": len(vals)}

def fm(a, p=2):
    if a is None: return "–"
    s = f"{a['mean']:.{p}f}"
    return s + (f" ±{(a['max'] - a['min']) / 2:.{p}f}" if a["n"] > 1 else "")

def base(t, w): return by.get(("fallback", "none", "off", t, w), [])

BREAK = ["lookup", "factId", "inverse", "remove", "reserve", "insert", "resolve"]

def cell(mech, shapes, k, t, w):
    rs = by.get((mech, shapes, k, t, w))
    if not rs: return None
    b = base(t, w)
    bm = lambda col: st.mean(f(x, col) for x in b) if b else None
    d = {"reps": len(rs)}
    for col in ["pg_cpu_ms_per_save_net", "lat_mean_ms", "lat_p50_ms", "lat_p95_ms", "lat_p99_ms", "saves_per_s"]:
        d[col] = agg([f(r, col) for r in rs])
        d["d_" + col] = agg([f(r, col) - bm(col) for r in rs]) if b else None
    for c in BREAK:
        d[c] = agg([f(r, f"as_{c}_ms_per_save") for r in rs])
    d["afterSave"] = agg([f(r, "as_total_ms_per_save") for r in rs])
    d["js_other"] = agg([f(r, "as_total_ms_per_save") - sum(f(r, f"as_{c}_ms_per_save") for c in BREAK) for r in rs])
    d["rest_of_save"] = agg([f(r, "lat_mean_ms") - f(r, "as_total_ms_per_save") for r in rs])
    for c in ["lookup_rows", "inverse_stmts", "inverse_rows", "inverse_matched", "appends"]:
        d[c] = agg([f(r, f"as_{c}_per_save") for r in rs])
    d["appended"] = agg([f(r, "appended_per_save") for r in rs])
    # Postgres time (exec + plan) by statement category, per save.
    for c in ["lookup", "factid", "inverse", "reserve", "insert", "resolve", "remove", "save", "txctl"]:
        d[f"pg_{c}"] = agg([f(r, f"pss_{c}_ms_per_save") + f(r, f"pss_{c}_plan_ms_per_save") for r in rs])
        d[f"pg_{c}_plan"] = agg([f(r, f"pss_{c}_plan_ms_per_save") for r in rs])
        d[f"pg_{c}_calls"] = agg([f(r, f"pss_{c}_calls_per_save") for r in rs])
    d["by_feed"] = rs[0].get("as_inverse_by_feed", "")
    return d

configs = sorted({(r["mechanism"], r["shapes"], r["k"]) for r in rows},
                 key=lambda c: (c[0] != "fallback", c[1], c[2] == "all", float(c[2]) if c[2] not in ("all", "off") else 0))
writers = sorted({int(r["writers"]) for r in rows})
out = {"cells": {}, "saved_per_read": SAVED}
for (m, s, k) in configs:
    for t in TYPES:
        for w in writers:
            c = cell(m, s, k, t, w)
            if c: out["cells"][f"{m}|{s}|{k}|{t}|{w}"] = c

def C(s, k, t, w): return out["cells"].get(f"log|{s}|{k}|{t}|{w}")

# ---- Baseline
print("## Baseline: log disabled\n")
print("| fact type | W | saves/s | PG CPU ms/save | lat p50 | p95 | p99 |")
print("|---|---|---|---|---|---|---|")
for t in TYPES:
    for w in writers:
        c = out["cells"].get(f"fallback|none|off|{t}|{w}")
        if c: print(f"| {t} | {w} | {fm(c['saves_per_s'], 0)} | {fm(c['pg_cpu_ms_per_save_net'])} | {fm(c['lat_p50_ms'], 1)} | {fm(c['lat_p95_ms'], 1)} | {fm(c['lat_p99_ms'], 1)} |")

# ---- Overhead per shape at W=1, relevant vs irrelevant
print("\n## Overhead over the disabled log, W=1 (relevant types in bold)\n")
print("| shapes | k | type | Δ PG CPU ms/save | Δ lat mean | Δ p99 | afterSave ms | lookup | factId | inverse | reserve+insert+resolve | remove | JS other | lookup rows | inverse q | appended |")
print("|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|")
for (m, s, k) in configs:
    if m == "fallback": continue
    for t in TYPES:
        c = C(s, k, t, 1)
        if not c: continue
        rel = any(t in RELEVANT.get(x, ()) for x in s.split("+"))
        tt = f"**{t}**" if rel else t
        rir = agg([sum(x) for x in zip(*[[v for v in (c[n]["min"], c[n]["max"])] for n in ("reserve", "insert", "resolve")])])
        rir = {"mean": c["reserve"]["mean"] + c["insert"]["mean"] + c["resolve"]["mean"], "min": 0, "max": 0, "n": 1}
        print(f"| {s.replace(ALL, 'all three')} | {k} | {tt} | {fm(c['d_pg_cpu_ms_per_save_net'])} | {fm(c['d_lat_mean_ms'], 1)} | {fm(c['d_lat_p99_ms'], 1)} | "
              f"{fm(c['afterSave'])} | {fm(c['lookup'])} | {fm(c['factId'])} | {fm(c['inverse'])} | {rir['mean']:.2f} | {fm(c['remove'])} | {fm(c['js_other'])} | "
              f"{c['lookup_rows']['mean']:.0f} | {c['inverse_stmts']['mean']:.2f} | {c['appended']['mean']:.3f} |")

# ---- Writers
print("\n## Overhead by writer count (relevant types, k = 10)\n")
print("| shape | type | W | saves/s off | saves/s log | Δ PG CPU ms/save | lat p50 off → log | p99 off → log | afterSave ms |")
print("|---|---|---|---|---|---|---|---|---|")
for s, ts in RELEVANT.items():
    for t in sorted(ts):
        for w in writers:
            c = C(s, "10", t, w); b = out["cells"].get(f"fallback|none|off|{t}|{w}")
            if not c or not b: continue
            print(f"| {s} | {t} | {w} | {fm(b['saves_per_s'], 0)} | {fm(c['saves_per_s'], 0)} | {fm(c['d_pg_cpu_ms_per_save_net'])} | "
                  f"{b['lat_p50_ms']['mean']:.1f} → {c['lat_p50_ms']['mean']:.1f} | {b['lat_p99_ms']['mean']:.1f} → {c['lat_p99_ms']['mean']:.1f} | {fm(c['afterSave'])} |")

# ---- Postgres-side breakdown (exec + plan), W=1, k=10
print("\n## Postgres time per save by statement category (exec + plan, ms; plan share), W=1, k=10\n")
cats = ["lookup", "factid", "inverse", "reserve", "insert", "resolve", "remove"]
print("| shape | type | " + " | ".join(cats) + " | inverse calls |")
print("|---|---|" + "---|" * len(cats) + "---|")
for s in list(RELEVANT) + [ALL]:
    for t in TYPES:
        c = C(s, "10", t, 1)
        if not c: continue
        cols = [f"{c['pg_' + x]['mean']:.3f} ({100 * c['pg_' + x + '_plan']['mean'] / c['pg_' + x]['mean']:.0f}%)" if c['pg_' + x]['mean'] > 0 else "0" for x in cats]
        print(f"| {s.replace(ALL, 'all three')} | {t} | " + " | ".join(cols) + f" | {c['pg_inverse_calls']['mean']:.2f} |")

# ---- A per-statement model of the log's Postgres CPU.
# /proc CPU deltas are clean for post and deletion saves (~1.6 ms baseline) but
# not for comment and title saves: their baseline is ~50 ms of sequential
# scans whose cost grows with the fact table, and a process with the log on
# writes fewer posts before those segments, so its table is smaller. So fit
#   Δ CPU per save = pss time (exec + plan) of the log's statements + β × statements
# on the clean rows, and apply it to comments. β is the per-statement cost
# pss does not see: parse, analyze, protocol, transaction bookkeeping.
LOGCATS = ["lookup", "factid", "inverse", "reserve", "insert", "resolve", "remove"]
STMTS = ["lookup", "factId", "inverse", "reserve", "insert", "resolve", "remove"]
def model_x(r):
    pss = sum(f(r, f"pss_{c}_ms_per_save") + f(r, f"pss_{c}_plan_ms_per_save") for c in LOGCATS)
    n = sum(f(r, f"as_{c}_stmts_per_save") for c in STMTS)
    return pss, n
pts = []
for r in rows:
    if r["mechanism"] != "log" or r["fact_type"] not in ("post", "deletion") or r["writers"] != "1": continue
    b = base(r["fact_type"], 1)
    if not b: continue
    y = f(r, "pg_cpu_ms_per_save_net") - st.mean(f(x, "pg_cpu_ms_per_save_net") for x in b)
    pss, n = model_x(r)
    pts.append((y - pss, n))
# least squares through the origin: (y - pss) = β n
beta = sum(a * n for a, n in pts) / sum(n * n for a, n in pts)
resid = [a - beta * n for a, n in pts]
rmse = (sum(e * e for e in resid) / len(resid)) ** 0.5
out["model"] = {"beta_ms_per_statement": beta, "rmse_ms": rmse, "points": len(pts)}
print(f"\nModel of the log's Postgres CPU per save: pss(exec+plan) + β·statements, β = {beta:.3f} ms per statement, "
      f"rmse {rmse:.2f} ms over {len(pts)} post/deletion segments at W=1.\n")

def modeled(s, k, t, w=1):
    rs = by.get(("log", s, k, t, w))
    if not rs: return None
    vals = []
    for r in rs:
        pss, n = model_x(r)
        vals.append(pss + beta * n)
    return agg(vals)

# ---- Shape-level cost and threshold.
# c_S: the CPU a shape adds to each relevant save whatever the number of its
# instances, i.e. with no appends: measured at k = 1 (appends ~0.3%), minus
# the cost of the enabled log's lookup alone (k = 0) on the same type.
# Per hit: the extra CPU of a relevant save that lands in a logged instance,
# from k = all (every relevant save hits) minus k = 1, per appended save.
print("## Shape-level write cost and threshold\n")
enabled = {t: out["cells"].get(f"log|none|0|{t}|1") for t in TYPES}
thr = {}
print("| shape | relevant type | method | Δ CPU/save, log on, 0 instances | Δ CPU/save at k=1 | shape part c_S [lo, hi] | Δ CPU/save at k=all | per hit (k=all − k=1) | per hit, append statements only (model) |")
print("|---|---|---|---|---|---|---|---|---|")
for s, ts in RELEVANT.items():
    thr[s] = {}
    for t in sorted(ts):
        e = enabled[t]; c1 = C(s, "1", t, 1); ca = C(s, "all", t, 1)
        if not (e and c1 and ca): continue
        if t in ("post", "deletion"):
            method = "/proc"
            m1 = c1["d_pg_cpu_ms_per_save_net"]; ma = ca["d_pg_cpu_ms_per_save_net"]; me = e["d_pg_cpu_ms_per_save_net"]
        else:
            method = "model"
            m1 = modeled(s, "1", t); ma = modeled(s, "all", t); me = modeled("none", "0", t)
        # Since the write-path fixes an enabled log with no instance sends no
        # statement (a save of a type no logged shape pins is skipped), so its
        # Δ is noise and nothing is subtracted; before them it was the lookup.
        if not any(f(r, "as_lookup_stmts_per_save") > 0 for r in by.get(("log", "none", "0", t, 1), [])):
            me = {"mean": 0.0}
        cs = {q: m1[q] - me["mean"] for q in ("mean", "min", "max")}
        if method == "model":   # widen by the model's error
            cs = {"mean": cs["mean"], "min": cs["min"] - rmse, "max": cs["max"] + rmse}
        app = ca["appended"]["mean"] - c1["appended"]["mean"]
        hit = (ma["mean"] - m1["mean"]) / app if app > 0 else None
        # Append work alone (reserve, insert, resolve, remove), modelled, per hit:
        # free of the lookup's growth with the instance count.
        rs_all = by[("log", s, "all", t, 1)]
        ac = ["reserve", "insert", "resolve", "remove"]
        hit_model = st.mean((sum(f(r, f"pss_{c}_ms_per_save") + f(r, f"pss_{c}_plan_ms_per_save") for c in ac)
                             + beta * sum(f(r, f"as_{c}_stmts_per_save") for c in ac)) / max(f(r, "appended_per_save"), 1e-9) for r in rs_all)
        thr[s][t] = {"method": method, "per_hit_model_ms": hit_model, "enabled_ms": me["mean"], "c_shape_ms": cs, "k_all_ms": ma["mean"], "per_hit_ms": hit,
                     "lat_shape_ms": c1["afterSave"]["mean"] - e["afterSave"]["mean"],
                     "lookup_rows_all": ca["lookup_rows"]["mean"]}
        print(f"| {s} | {t} | {method} | {me['mean']:.2f} | {fm(m1)} | {cs['mean']:.2f} [{cs['min']:.2f}, {cs['max']:.2f}] | "
              f"{ma['mean']:.2f} | {hit:.2f} | {hit_model:.2f} |")

print("\nReads per relevant write a shape's logged instances must serve together (ρ_S = c_S / CPU saved per read, "
      f"{SAVED['mean']} [{SAVED['lo']}, {SAVED['hi']}] ms):\n")
print("| shape | relevant type | c_S ms | ρ_S [lo, hi] | afterSave wall per relevant save, ms |")
print("|---|---|---|---|---|")
for s, ts in thr.items():
    for t, v in ts.items():
        cs = v["c_shape_ms"]
        v["rho"] = {"mean": cs["mean"] / SAVED["mean"], "lo": max(cs["min"], 0) / SAVED["hi"], "hi": cs["max"] / SAVED["lo"]}
        v["rho_hit"] = v["per_hit_ms"] / SAVED["mean"] if v["per_hit_ms"] else None
        print(f"| {s} | {t} | {cs['mean']:.2f} | {v['rho']['mean']:.1f} [{v['rho']['lo']:.1f}, {v['rho']['hi']:.1f}] | {v['lat_shape_ms']:.2f} |")
out["threshold"] = thr

# The lookup scans every logged instance row (no index on fact_types), so
# each logged instance taxes every save of every type. Fitted on irrelevant
# post/deletion saves against the number of logged feed instances.
tax = []
for (m, s, k) in configs:
    if m != "log": continue
    for t in ("post", "deletion"):
        if any(t in RELEVANT.get(x, ()) for x in s.split("+")): continue
        c = C(s, k, t, 1)
        if not c: continue
        n = int(by[("log", s, k, t, 1)][0]["feed_instances"])
        tax.append((n, c["d_pg_cpu_ms_per_save_net"]["mean"], c["lookup"]["mean"]))
if tax:
    sxx = sum(n * n for n, _, _ in tax)
    slope = sum(n * y for n, y, _ in tax) / sxx
    wslope = sum(n * l for n, _, l in tax) / sxx
    out["instance_tax"] = {"cpu_ms_per_instance_per_save": slope, "wall_ms_per_instance_per_save": wslope, "points": tax}
    print(f"\nLookup tax on saves of irrelevant types: {slope * 1000:.3f} µs Postgres CPU and {wslope * 1000:.3f} µs wall per logged feed instance per save "
          f"(through the origin, {len(tax)} points, largest {max(n for n, _, _ in tax)} instances).\n")

# ---- Cost versus k
print("\n## Cost versus k (W=1, relevant type; and title, irrelevant to every shape)\n")
print("| shapes | type | k | feed instances | Δ PG CPU ms/save | afterSave ms | lookup ms | lookup rows | inverse ms | append ms | JS other ms | appended/save |")
print("|---|---|---|---|---|---|---|---|---|---|---|---|")
for s in list(RELEVANT) + [ALL]:
    for t in sorted(set().union(*[RELEVANT[x] for x in s.split("+")])) + ["title"]:
        for (m, s2, k) in configs:
            if m != "log" or s2 != s: continue
            c = C(s, k, t, 1)
            if not c: continue
            fi = by[("log", s, k, t, 1)][0]["feed_instances"]
            app = c["reserve"]["mean"] + c["insert"]["mean"] + c["resolve"]["mean"]
            print(f"| {s.replace(ALL, 'all three')} | {t} | {k} | {fi} | {fm(c['d_pg_cpu_ms_per_save_net'])} | {fm(c['afterSave'])} | {fm(c['lookup'])} | "
                  f"{c['lookup_rows']['mean']:.0f} | {fm(c['inverse'])} | {app:.2f} | {fm(c['js_other'])} | {c['appended']['mean']:.3f} |")

# ---- Additivity: all three at k vs the sum of single shapes, per type.
print("\n## Additivity (W=1): all three shapes logged vs the sum of each alone\n")
print("| type | k | Δ CPU all three | Σ single shapes − (n−1)·enabled | Δ afterSave all three | Σ afterSave singles − (n−1)·lookup-only |")
print("|---|---|---|---|---|---|")
for t in TYPES:
    for k in ["1", "10", "100", "all"]:
        a = C(ALL, k, t, 1)
        singles = [C(s, k, t, 1) for s in RELEVANT]
        e = enabled[t]
        if not a or not all(singles) or not e: continue
        n = len(singles)
        sc = sum(x["d_pg_cpu_ms_per_save_net"]["mean"] for x in singles) - (n - 1) * e["d_pg_cpu_ms_per_save_net"]["mean"]
        sa = sum(x["afterSave"]["mean"] for x in singles) - (n - 1) * e["afterSave"]["mean"]
        print(f"| {t} | {k} | {a['d_pg_cpu_ms_per_save_net']['mean']:.2f} | {sc:.2f} | {a['afterSave']['mean']:.2f} | {sa:.2f} |")

json.dump(out, open(f"{D}/writecost-summary.json", "w"), indent=1)
