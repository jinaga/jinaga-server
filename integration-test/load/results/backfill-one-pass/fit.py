# Init cost after the backfill became one statement (init-head/init.csv)
# against the paged backfill (init-base/init.csv): per-case means, the refit
# of the trigger's estimate, and each estimate's error.
#   python3 fit.py > ana-init.md
import csv, math, os, re
import numpy as np
here = os.path.dirname(os.path.abspath(__file__))
def load(sub):
    rows = list(csv.DictReader(open(f"{here}/{sub}/init.csv")))
    for r in rows:
        for k in ["size", "tuples", "pages", "wall_ms", "conn_ms", "snapshot_ms", "append_ms", "count", "count_ms", "load"]:
            r[k] = float(r[k])
    return rows
head, base = load("init-head"), load("init-base")

def fit(rows, cols):
    y = np.array([r["conn_ms"] for r in rows])
    X = np.column_stack([np.ones(len(rows))] + [np.array([c(r) for r in rows]) for c in cols])
    w = 1 / y   # least squares on relative error
    coef, *_ = np.linalg.lstsq(X * w[:, None], y * w, rcond=None)
    return coef

def score(rows, est):
    ratio = np.array([est(r) / r["conn_ms"] for r in rows])
    lr = np.abs(np.log(ratio))
    i = lr.argmax()
    return f"×{math.exp(np.median(lr)):.2f} | ×{math.exp(lr[i]):.2f} ({'over' if ratio[i] > 1 else 'under'}, {rows[i]['name']}) | {np.mean(lr <= math.log(2)) * 100:.0f}%"

pages = lambda r: math.floor(r["count"] / 10000) + 1
a, b, c = fit(head, [lambda r: r["count"], lambda r: r["count_ms"]])
A, B, C = ROUNDED = (round(a), round(b, 3), round(c, 1))
print("## Refit (one statement), all 210 inits, weighted by 1/cost\n")
print(f"connection ms ≈ {a:.2f} + {b:.4f}·N + {c:.3f}·T; rounded {A} + {B}·N + {C}·T\n")
for phase, cols in [("append_ms", [lambda r: r["tuples"]]), ("snapshot_ms", [lambda r: r["count_ms"]]), ("snapshot_ms", [lambda r: r["count_ms"], lambda r: r["count"]])]:
    sel = [r for r in head if r[phase] > 0]
    y = np.array([r[phase] for r in sel])
    X = np.column_stack([np.ones(len(sel))] + [np.array([f(r) for r in sel]) for f in cols])
    co, *_ = np.linalg.lstsq(X * (1 / y)[:, None], y / y, rcond=None)
    print(f"- {phase} ≈ {' + '.join(f'{x:.4g}' for x in co)} (terms: 1, {'T' if phase == 'snapshot_ms' else 'N'}{', N' if len(cols) > 1 else ''})")

est_new = lambda r: A + B * r["count"] + C * r["count_ms"]
est_old = lambda r: 6 + 0.023 * r["count"] + 1.1 * r["count_ms"] * pages(r)
print("\n## Estimates against the measured connection ms\n")
print("| estimate | inits | load | median error | worst | within 2× |")
print("|---|---|---|---|---|---|")
for label, est, rows in [
        ("before: 6 + 0.023·N + 1.1·T·(⌊N/10⁴⌋+1)", est_old, base),
        ("before, applied to one-statement inits", est_old, head),
        (f"after: {A} + {B}·N + {C}·T", est_new, head)]:
    for load in (0, 1):
        sel = [r for r in rows if r["load"] == load]
        print(f"| {label} | {'paged' if rows is base else 'one statement'} | {'idle' if load == 0 else 'read load'} | {score(sel, est)} |")

print("\n## Per case, means of 3 (paged → one statement)\n")
print("| case | load | tuples | statements | connection ms | snapshot ms | append ms | count ms | estimate after | ratio |")
print("|---|---|---|---|---|---|---|---|---|---|")
def order(k):
    m = re.match(r"(.*?)(\d+) (.*)", k[0]); return (m.group(1) + m.group(3), int(m.group(2)), k[1])
mean = lambda sel, k: sum(r[k] for r in sel) / len(sel)
for name, load in sorted({(r["name"], r["load"]) for r in head}, key=order):
    h = [r for r in head if r["name"] == name and r["load"] == load]
    bb = [r for r in base if r["name"] == name and r["load"] == load]
    e = mean(h, "conn_ms") and sum(est_new(r) for r in h) / len(h)
    print(f"| {name} | {'idle' if load == 0 else 'load'} | {mean(h, 'tuples'):.0f} | {mean(bb, 'pages'):.0f} → {mean(h, 'pages'):.0f} | "
          f"{mean(bb, 'conn_ms'):,.1f} → {mean(h, 'conn_ms'):,.1f} | {mean(bb, 'snapshot_ms'):,.1f} → {mean(h, 'snapshot_ms'):,.1f} | "
          f"{mean(bb, 'append_ms'):,.1f} → {mean(h, 'append_ms'):,.1f} | {mean(h, 'count_ms'):.1f} | {e:,.0f} | {e / mean(h, 'conn_ms'):.2f} |")
