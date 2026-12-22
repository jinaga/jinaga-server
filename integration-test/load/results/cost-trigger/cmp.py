#!/usr/bin/env python3
"""The reduced matrix: fallback and the read-rate window at 4a6cda5, the cost
trigger with the watermark cache at this checkout. Means of reps (range)."""
import csv, statistics, os
from collections import defaultdict
here = os.path.dirname(os.path.abspath(__file__))
rows = []
for sub in ("baseline", "matrix"):
    p = os.path.join(here, sub, "runs.csv")
    if os.path.exists(p):
        rows += list(csv.DictReader(open(p)))
g = defaultdict(list)
for r in rows:
    g[(int(r["readers"]), int(r["writers"]), r["label"])].append(r)
def c(rs, k, d=1):
    xs = [float(r[k]) for r in rs if r.get(k) not in (None, "")]
    if not xs: return "–"
    m = statistics.mean(xs)
    return f"{m:.{d}f}" + (f" ({min(xs):.{d}f}–{max(xs):.{d}f})" if len(xs) > 1 else "")
labels = ["fallback@4a6cda5", "window@4a6cda5", "cost@HEAD"]
print("| R | W | mechanism | reads/s | read p50 ms | write p50 ms | writes/s | reads per write | PG CPU ms/read | generator CPU % | logs ready | n |")
print("|---|---|---|---|---|---|---|---|---|---|---|---|")
for R in (10, 100, 500):
    for W in (1, 16):
        for l in labels:
            rs = g.get((R, W, l), [])
            if not rs: continue
            print(f"| {R} | {W} | {l} | {c(rs,'reads_per_s',0)} | {c(rs,'read_p50_ms',2)} | {c(rs,'write_p50_ms',0)} | {c(rs,'writes_per_s',1)} | {c(rs,'achieved_ratio',0)} | {c(rs,'pg_cpu_ms_per_read',3)} | {c(rs,'loadgen_cpu_pct',0)} | {c(rs,'log_ready_instances',0)} | {len(rs)} |")
