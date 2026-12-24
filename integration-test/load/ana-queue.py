#!/usr/bin/env python3
"""Summarise queue-worker runs (results/queue-worker/runs.csv) and queue-bench
rows (results/queue/bench.csv): mean over reps, with the spread (min-max)
where there are two or more.

    python3 ana-queue.py [results/queue-worker/runs.csv] [results/queue/bench.csv]
"""
import csv, sys, statistics
from collections import defaultdict

runs = sys.argv[1] if len(sys.argv) > 1 else "results/queue-worker/runs.csv"
bench = sys.argv[2] if len(sys.argv) > 2 else "results/queue/bench.csv"

def f(x):
    try: return float(x)
    except: return float("nan")

def cell(xs, d=2):
    xs = [x for x in xs if x == x]
    if not xs: return "–"
    m = statistics.mean(xs)
    if len(xs) > 1 and max(xs) - min(xs) > 1e-9:
        return f"{m:.{d}f} ({min(xs):.{d}f}–{max(xs):.{d}f})"
    return f"{m:.{d}f}"

order = {"fallback": 0, "log-forced": 1, "log-forced+cache": 2, "log+cache": 3}
rows = list(csv.DictReader(open(runs)))
idle = [r for r in rows if r["label"] == "idle"]
if idle:
    print("idle PG CPU %:", cell([f(r["pg_cpu_pct"]) for r in idle]))
g = defaultdict(list)
for r in rows:
    if r["label"] == "idle": continue
    g[(r["rate_per_h"], int(r["history"]), r["mechanism"])].append(r)
cols = [("req/s", "req_per_s", 1), ("checkouts/req", "checkouts_per_req", 3), ("hold ms/req", "hold_ms_per_req", 3),
        ("occ mean", "occupancy_mean", 3), ("occ max", "occupancy_max", 0), ("PG CPU ms/req", "pg_cpu_ms_per_req", 2),
        ("stmt ms/req", "stmt_ms_per_req", 3), ("blocks/req", "blocks_per_req", 0), ("poll p50 ms", "poll_p50_ms", 2),
        ("poll p99 ms", "poll_p99_ms", 2), ("ready", "log_ready", 0), ("cached", "cached_reads", 0), ("n", None, 0)]
print("| writes/h/queue | history | mechanism | " + " | ".join(c[0] for c in cols) + " |")
print("|" + "---|" * (3 + len(cols)))
for key in sorted(g, key=lambda k: (f(k[0]), k[1], order.get(k[2], 9))):
    rs = g[key]
    vals = [cell([f(r[c]) for r in rs], d) if c else str(len(rs)) for _, c, d in cols]
    print(f"| {key[0]} | {key[1]} | {key[2]} | " + " | ".join(vals) + " |")

try:
    b = list(csv.DictReader(open(bench)))
except FileNotFoundError:
    b = []
if b:
    print()
    print("queue-bench: one read, sequential, per history and feed")
    gb = defaultdict(list)
    for r in b:
        gb[(int(r["size"]), r["feed"], r["kind"], r["mechanism"])].append(r)
    print("| history | feed | read | mechanism | wall ms | checkouts | hold ms | stmt ms | blocks | statements | n |")
    print("|---|---|---|---|---|---|---|---|---|---|---|")
    korder = {"empty": 0, "from-empty": 1, "catch-up": 2, "init": 3}
    for key in sorted(gb, key=lambda k: (k[0], k[1], korder.get(k[2], 9), order.get(k[3], 9))):
        rs = gb[key]
        print(f"| {key[0]} | {key[1]} | {key[2]} | {key[3]} | " + " | ".join(
            cell([f(r[c]) for r in rs], d) for c, d in
            [("wall_ms", 3), ("checkouts", 2), ("hold_ms", 3), ("stmt_ms", 3), ("blocks", 0), ("statements", 1)]) + f" | {len(rs)} |")
