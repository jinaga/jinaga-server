# Fit the init cost model to init.csv and score the candidate estimators.
#   python3 fit.py [init.csv]   -> markdown on stdout
import csv, sys, math, os
import numpy as np
here = os.path.dirname(os.path.abspath(__file__))
rows = list(csv.DictReader(open(sys.argv[1] if len(sys.argv) > 1 else f"{here}/init.csv")))
for r in rows:
    for k in ["size", "tuples", "pages", "wall_ms", "hold_ms", "conn_ms", "snapshot_ms", "append_ms", "pg_cpu_ms", "explain_rows", "count", "count_ms", "fhat_ms", "load", "rep"]:
        r[k] = float(r[k])
    r["probe_pages"] = math.floor(r["count"] / 10000) + 1
y = np.array([r["conn_ms"] for r in rows])

def fit(cols, label):
    X = np.column_stack([np.ones(len(rows))] + [np.array([c(r) for r in rows]) for c in cols])
    # Least squares on relative error: weight each row by 1/y.
    w = 1 / y
    coef, *_ = np.linalg.lstsq(X * w[:, None], y * w, rcond=None)
    pred = X @ coef
    ratio = pred / y
    return coef, ratio

def summary(ratio):
    lr = np.abs(np.log(ratio))
    return f"median ×{math.exp(np.median(lr)):.2f}, worst ×{math.exp(lr.max()):.2f}, within 2× {np.mean(lr <= math.log(2)) * 100:.0f}%"

print("## Fits of connection ms (all rows; weighted by 1/y)\n")
models = {
    "a + b·tuples": [lambda r: r["tuples"]],
    "a + b·tuples + c·scanned·pages (true)": [lambda r: r["tuples"], lambda r: r["size"] * r["pages"]],
    "a + b·count + s·count_ms·pages (probe)": [lambda r: r["count"], lambda r: r["count_ms"] * r["probe_pages"]],
}
fits = {}
for name, cols in models.items():
    coef, ratio = fit(cols, name)
    fits[name] = (coef, ratio)
    print(f"- **{name}**: coef {', '.join(f'{c:.4g}' for c in coef)}; {summary(ratio)}")

# Phase fits
print("\n## Phases\n")
for phase, cols in [("append_ms", [lambda r: r["tuples"]]), ("snapshot_ms", [lambda r: r["count_ms"] * r["probe_pages"]])]:
    yy = np.array([r[phase] for r in rows]); keep = yy > 0
    X = np.column_stack([np.ones(len(rows))] + [np.array([c(r) for r in rows]) for c in cols])[keep]
    w = 1 / yy[keep]
    coef, *_ = np.linalg.lstsq(X * w[:, None], yy[keep] * w, rcond=None)
    print(f"- {phase}: coef {', '.join(f'{c:.4g}' for c in coef)}; {summary((X @ coef) / yy[keep])}")

coef, ratio = fits["a + b·count + s·count_ms·pages (probe)"]
a, b, s = coef
def probe_est(r, a=a, b=b, s=s): return a + b * r["count"] + s * r["count_ms"] * r["probe_pages"]
# Rounded constants, as configured
A, B, S = 6, 0.023, 1.1
def probe_rounded(r): return A + B * r["count"] + S * r["count_ms"] * r["probe_pages"]
estimators = {
    "old: max(10, 20·f̂)": lambda r: max(10, 20 * r["fhat_ms"]),
    "EXPLAIN rows: a + b·rows": lambda r: A + B * r["explain_rows"],
    "count only: a + b·count": lambda r: A + B * r["count"],
    f"probe, fitted ({a:.2f} + {b:.4f}·N + {s:.2f}·T·pages)": probe_est,
    f"probe, rounded ({A} + {B}·N + {S}·T·pages)": probe_rounded,
}
print("\n## Estimators against the measured connection ms\n")
print("| estimator | by load | median error | worst | within 2× |")
print("|---|---|---|---|---|")
for name, f in estimators.items():
    for load in [0, 1]:
        sel = [r for r in rows if r["load"] == load]
        ratio = np.array([f(r) / r["conn_ms"] for r in sel])
        lr = np.abs(np.log(ratio))
        print(f"| {name} | {'idle' if load == 0 else 'read load'} | ×{math.exp(np.median(lr)):.2f} | ×{math.exp(lr.max()):.2f} ({'over' if ratio[lr.argmax()] > 1 else 'under'}) | {np.mean(lr <= math.log(2)) * 100:.0f}% |")

print("\n## Per case (means over reps)\n")
print("| case | load | tuples | pages | conn ms | snapshot | append | wall | PG CPU | count ms | f̂ ms | old est | probe est (rounded) | ratio |")
print("|---|---|---|---|---|---|---|---|---|---|---|---|---|---|")
keys = sorted({(r["name"], r["load"]) for r in rows}, key=lambda k: (k[0].split()[0], k[0], k[1]))
def mean(sel, k): return sum(r[k] for r in sel) / len(sel)
import re
def order(k):
    m = re.match(r"(.*?)(\d+) (.*)", k[0]); return (m.group(1) + m.group(3), int(m.group(2)), k[1])
for name, load in sorted(keys, key=order):
    sel = [r for r in rows if r["name"] == name and r["load"] == load]
    est = sum(probe_rounded(r) for r in sel) / len(sel)
    old = sum(max(10, 20 * r["fhat_ms"]) for r in sel) / len(sel)
    c = mean(sel, "conn_ms")
    print(f"| {name} | {int(load)} | {mean(sel,'tuples'):.0f} | {mean(sel,'pages'):.0f} | {c:.1f} | {mean(sel,'snapshot_ms'):.1f} | {mean(sel,'append_ms'):.1f} | {mean(sel,'wall_ms'):.1f} | {mean(sel,'pg_cpu_ms'):.0f} | {mean(sel,'count_ms'):.1f} | {mean(sel,'fhat_ms'):.2f} | {old:.0f} | {est:.0f} | {est / c:.2f} |")
