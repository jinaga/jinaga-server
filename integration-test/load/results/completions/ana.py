#!/usr/bin/env python3
"""Tables for the completions-feed campaign (campaign.sh).

    python3 ana.py > ana.md

plans.csv: statement-level cost of each join order by gap. bench-*/bench.csv:
one read at a time through PostgresStore.feed, base (1582bdb) and head.
queue-worker-*/runs.csv: workers polling queues through HTTP.
"""
import csv, os, statistics, subprocess, sys
from collections import defaultdict

HERE = os.path.dirname(os.path.abspath(__file__))
LOAD = os.path.dirname(os.path.dirname(HERE))

def f(x):
    try: return float(x)
    except: return float("nan")

def mean(xs):
    xs = [x for x in xs if x == x]
    return statistics.mean(xs) if xs else float("nan")

print("## plans.csv: one statement, by gap (median of 7 runs)\n")
rows = list(csv.DictReader(open(f"{HERE}/plans.csv")))
g = defaultdict(dict)
for r in rows:
    g[(r["shape"], r["instance"], int(r["gap"]))][r["order"]] = r
print("| feed | instance | gap | written ms | written buffers | newest first ms | newest first buffers | rows |")
print("|---|---|---|---|---|---|---|---|")
for (shape, inst, gap), o in g.items():
    w, n = o.get("written"), o.get("newest-first")
    print(f"| {shape} | {inst} | {gap:,} | {w['exec_ms']} | {int(w['buffers']):,} | "
          f"{n['exec_ms'] if n else '–'} | {int(n['buffers']):,} | {w['rows']} |" if n else
          f"| {shape} | {inst} | {gap:,} | {w['exec_ms']} | {int(w['buffers']):,} | – | – | {w['rows']} |")

print("\n## bench: caught-up empty read through PostgresStore.feed (fallback), base → head, means of reps\n")
bench = {}
for v in ("base", "head"):
    p = f"{HERE}/bench-{v}/bench.csv"
    if os.path.exists(p):
        bench[v] = list(csv.DictReader(open(p)))
print("| history | feed | read | wall ms | checkouts | hold ms | Postgres CPU ms | stmt ms | buffers |")
print("|---|---|---|---|---|---|---|---|---|")
keys = sorted({(int(r["size"]), r["feed"], r["kind"]) for rs in bench.values() for r in rs},
              key=lambda k: (k[0], k[1], {"empty": 0, "from-empty": 1, "catch-up": 2}.get(k[2], 9)))
for k in keys:
    cells = []
    for c, d in (("wall_ms", 2), ("checkouts", 2), ("hold_ms", 2), ("pg_cpu_ms", 2), ("stmt_ms", 3), ("blocks", 0)):
        vals = []
        for v in ("base", "head"):
            xs = [f(r[c]) for r in bench.get(v, []) if (int(r["size"]), r["feed"], r["kind"]) == k]
            vals.append(f"{mean(xs):,.{d}f}" if xs else "–")
        cells.append(" → ".join(vals))
    print(f"| {k[0]:,} | {k[1]} | {k[2]} | " + " | ".join(cells) + " |")

for v in ("base", "head"):
    p = f"{HERE}/queue-worker-{v}/runs.csv"
    if os.path.exists(p):
        print(f"\n## queue-worker, {v}\n")
        sys.stdout.flush()
        subprocess.run([sys.executable, f"{LOAD}/ana-queue.py", p, "/nonexistent"], check=True)
