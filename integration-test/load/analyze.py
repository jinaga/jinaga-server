#!/usr/bin/env python3
"""Summarise results/*.csv: rate sweep (crossover) and the R x W matrix.

    python3 analyze.py [results-dir]  -> prints markdown tables, writes summary.json
"""
import csv, json, statistics as st, sys, os
from collections import defaultdict

D = sys.argv[1] if len(sys.argv) > 1 else os.path.join(os.path.dirname(__file__), "results")
runs = list(csv.DictReader(open(f"{D}/runs.csv")))
inst = list(csv.DictReader(open(f"{D}/instances.csv")))
f = lambda r, k: float(r[k]) if r.get(k, "") not in ("", None) else None

def agg(vals):
    vals = [v for v in vals if v is not None]
    if not vals: return None
    m = st.mean(vals)
    return {"mean": m, "min": min(vals), "max": max(vals), "n": len(vals),
            "sd": st.stdev(vals) if len(vals) > 1 else 0.0}

out = {"sweep": {}, "matrix": {}, "init": {}}

# ---- rate sweep, one rate per run
sweep = [r for r in runs if r["mode"] == "sweep" and r["label"].startswith("rate") and r.get("instances")]
by = defaultdict(list)
for r in sweep:
    by[(r["mechanism"], r["label"])].append(r)
for (m, label), rs in sorted(by.items(), key=lambda kv: (kv[0][0], "-" in kv[0][1], float(kv[1][0]["rates"]))):
    rate = float(rs[0]["rates"])
    reads = [f(r, "client_reads") for r in rs]
    out["sweep"][f"{m}|{label}"] = {
        "mechanism": m, "rate": rate, "label": label, "reps": len(rs),
        "instances": int(rs[0]["instances"]),
        "pg_cpu_ms_per_read": agg([f(r, "pg_cpu_ms_per_read") for r in rs]),
        "pss_exec_ms_per_read": agg([f(r, "pss_exec_ms") / f(r, "client_reads") for r in rs]),
        "read_p50": agg([f(r, "read_p50_ms") for r in rs]),
        "read_p99": agg([f(r, "read_p99_ms") for r in rs]),
        "write_p50": agg([f(r, "write_p50_ms") for r in rs]),
        "write_p99": agg([f(r, "write_p99_ms") for r in rs]),
        "reads_per_s": agg([f(r, "reads_per_s") for r in rs]),
        "achieved_ratio": agg([f(r, "achieved_ratio") for r in rs]),
        "blks_hit_per_read": agg([f(r, "pss_blks_hit") / f(r, "client_reads") for r in rs]),
    }
    if m == "log-forced":
        out["init"][label] = {
            "rate": rate,
            "pin_pg_cpu_s": agg([f(r, "log_pin_pg_cpu_s") for r in rs]),
            "init_ms_total": agg([f(r, "log_init_ms_total") for r in rs]),
            "init_ms_max": agg([f(r, "log_init_ms_max") for r in rs]),
            "inits": agg([f(r, "log_inits_total") for r in rs]),
            "backfilled": agg([f(r, "log_backfilled_total") for r in rs]),
            "log_rel_bytes": agg([f(r, "log_rel_bytes") for r in rs]),
        }

# per-instance latency by shape & rate (sweep runs incl. all-rates)
lat = defaultdict(list)
for i in inst:
    if i["mode"] != "sweep": continue
    lat[(i["mechanism"], i["shape"], float(i["target_rate"]))].append(i)
out["sweep_latency"] = {
    f"{m}|{s}|{rate}": {"p50": agg([f(i, "p50_ms") for i in xs]), "p99": agg([f(i, "p99_ms") for i in xs]),
                        "mean": agg([f(i, "mean_ms") for i in xs]), "history": agg([f(i, "history_tuples") for i in xs])}
    for (m, s, rate), xs in sorted(lat.items())}

# ---- matrix
mat = defaultdict(list)
for r in runs:
    if r["mode"] != "matrix" or r["label"].startswith("probe"): continue
    mat[(r["mechanism"], int(r["readers"]), int(r["writers"]))].append(r)
keys = ["reads_per_s", "writes_per_s", "achieved_ratio", "read_p50_ms", "read_p95_ms", "read_p99_ms",
        "write_p50_ms", "write_p99_ms", "pg_cpu_ms_per_read", "loadgen_cpu_pct", "eventloop_p99_ms",
        "log_inits_total", "log_reads", "log_fallback_reads", "log_ready_instances", "log_init_ms_total",
        "log_backfilled_total", "log_rel_bytes", "read_errors", "write_errors"]
for (m, R, W), rs in sorted(mat.items()):
    d = {"mechanism": m, "R": R, "W": W, "reps": len(rs)}
    for k in keys: d[k] = agg([f(r, k) for r in rs])
    d["pss_exec_ms_per_read"] = agg([f(r, "pss_exec_ms") / f(r, "client_reads") for r in rs])
    d["blks_hit_per_read"] = agg([f(r, "pss_blks_hit") / f(r, "client_reads") for r in rs])
    out["matrix"][f"{m}|{R}|{W}"] = d

# ---- break-even: reads a logged feed instance must serve to repay its init.
# N* = (Postgres CPU of one init) / (Postgres CPU saved per read).
for label, i in out["init"].items():
    fb = out["sweep"].get(f"fallback|{label}"); lg = out["sweep"].get(f"log-forced|{label}")
    if not fb or not lg or not i["pin_pg_cpu_s"]: continue
    inits = i["inits"]["mean"]
    c = i["pin_pg_cpu_s"]; cf = fb["pg_cpu_ms_per_read"]; cl = lg["pg_cpu_ms_per_read"]
    saved = cf["mean"] - cl["mean"]
    lo_saved, hi_saved = cf["min"] - cl["max"], cf["max"] - cl["min"]
    i["breakeven"] = {"init_pg_cpu_ms_per_feed": c["mean"] * 1000 / inits, "saved_ms_per_read": saved,
                      "reads": c["mean"] * 1000 / inits / saved,
                      "reads_lo": c["min"] * 1000 / inits / hi_saved, "reads_hi": c["max"] * 1000 / inits / lo_saved}

json.dump(out, open(f"{D}/summary.json", "w"), indent=1)

def fm(a, p=3):
    if a is None: return "–"
    return f"{a['mean']:.{p}g}" + (f" ±{(a['max']-a['min'])/2:.2g}" if a["n"] > 1 else "")

print("## Rate sweep (one rate per run; ± is half the range over reps)\n")
print("| mech | run label | reps | PG CPU ms/read | PG exec ms/read | read p50 | read p99 | write p50 | write p99 |")
print("|---|---|---|---|---|---|---|---|---|")
for v in out["sweep"].values():
    print(f"| {v['mechanism']} | {v['label']} | {v['reps']} | {fm(v['pg_cpu_ms_per_read'])} | {fm(v['pss_exec_ms_per_read'])} | "
          f"{fm(v['read_p50'])} | {fm(v['read_p99'])} | {fm(v['write_p50'])} | {fm(v['write_p99'])} |")
print("\n## Init (log-forced pins)\n")
print("| run label | inits | backfilled | init PG CPU ms/feed | init wall ms/feed | saved ms/read | break-even reads [lo, hi] |")
print("|---|---|---|---|---|---|---|")
for label, v in out["init"].items():
    b = v.get("breakeven")
    if not b: continue
    print(f"| {label} | {v['inits']['mean']:.0f} | {v['backfilled']['mean']:.0f} | {b['init_pg_cpu_ms_per_feed']:.2f} | "
          f"{v['init_ms_total']['mean']/v['inits']['mean']:.1f} | {b['saved_ms_per_read']:.3f} | {b['reads']:.1f} [{b['reads_lo']:.1f}, {b['reads_hi']:.1f}] |")
print("\n## Matrix\n")
print("| mech | R | W | reps | reads/s | ratio | read p50 | p95 | p99 | write p50 | write p99 | PG CPU ms/read | gen CPU % | ev-loop p99 | log reads | fallback reads | ready |")
print("|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|")
for v in out["matrix"].values():
    print(f"| {v['mechanism']} | {v['R']} | {v['W']} | {v['reps']} | {fm(v['reads_per_s'],4)} | {fm(v['achieved_ratio'])} | "
          f"{fm(v['read_p50_ms'])} | {fm(v['read_p95_ms'])} | {fm(v['read_p99_ms'])} | {fm(v['write_p50_ms'])} | {fm(v['write_p99_ms'])} | "
          f"{fm(v['pg_cpu_ms_per_read'])} | {fm(v['loadgen_cpu_pct'])} | {fm(v['eventloop_p99_ms'])} | "
          f"{fm(v['log_reads'],4)} | {fm(v['log_fallback_reads'],4)} | {fm(v['log_ready_instances'])} |")
