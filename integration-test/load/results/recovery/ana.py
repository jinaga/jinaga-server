#!/usr/bin/env python3
"""Summarise the crash-recovery runs (log-append/ana.py, with the lag of the
durable mark behind max(fact_id) added, in facts, sampled every 50 ms).

    python3 ana.py split       # results/recovery/split
    python3 ana.py matrix      # results/recovery/matrix

"head" rows are this checkout, "base" rows c75ee2b measured by the same
harness. Values are medians over reps with [min, max].
"""
import csv, os, re, statistics as st, sys
from collections import defaultdict

HERE = os.path.dirname(os.path.abspath(__file__))
which = sys.argv[1] if len(sys.argv) > 1 else "matrix"
D = os.path.join(HERE, which)


def load(p):
    path = os.path.join(D, p, "runs.csv")
    return list(csv.DictReader(open(path))) if os.path.exists(path) else []


f = lambda r, k: float(r[k]) if r and r.get(k, "") not in ("", None) else 0.0
p1 = {r["label"]: r for r in load("p1")}
p2 = {r["label"]: r for r in load("p2")}


def combine(label):
    a, b = p1[label], p2.get(label)
    rows = [a] + ([b] if b else [])
    reads = sum(f(r, "client_reads") for r in rows)
    writes = sum(f(r, "writes") for r in rows)
    el = f(a, "duration_s")
    wmean = lambda k, w: sum(f(r, k) * f(r, w) for r in rows) / max(1e-9, sum(f(r, w) for r in rows))
    pss_exec = f(a, "pss_exec_ms")
    lock, save, append, commit = (f(a, k) for k in ("pss_lock_ms", "pss_save_ms", "pss_append_ms", "pss_commit_ms"))
    waits = {}
    for part in (a.get("waits") or "").split(";"):
        if "=" in part:
            k, v = part.rsplit("=", 1)
            waits[k] = float(v)
    return {
        "reads/s": reads / el,
        "read p50": wmean("read_p50_ms", "client_reads"),
        "read p99": wmean("read_p99_ms", "client_reads"),
        "writes/s": writes / el,
        "write p50": wmean("write_p50_ms", "writes"),
        "write p99": wmean("write_p99_ms", "writes"),
        "reads/write": reads / max(1, writes),
        "PG CPU ms/read": f(a, "pg_cpu_s") * 1000 / max(1, reads),
        "PG CPU ms/(read+100·write)": f(a, "pg_cpu_s") * 1000 / max(1, reads + 100 * writes),
        "PG CPU s/s": f(a, "pg_cpu_s") / el,
        "save stmt ms/write": (save + append) / max(1, writes),
        "lock wait ms/write": lock / max(1, writes),
        "commit ms/write": commit / max(1, writes),
        "read exec ms/read": (pss_exec - lock - save - append - commit) / max(1, reads),
        "read co/read": sum(f(r, "read_checkouts") for r in rows) / max(1, reads),
        "read hold ms/read": sum(f(r, "read_hold_ms") for r in rows) / max(1, reads),
        "write co/save": sum(f(r, "write_checkouts") for r in rows) / max(1, writes),
        "write hold ms/save": sum(f(r, "write_hold_ms") for r in rows) / max(1, writes),
        "pool wait ms/save": sum(f(r, "write_pool_wait_ms") for r in rows) / max(1, writes),
        "conns held mean": sum(f(r, "conns_held_mean") for r in rows),
        "conns held max": sum(f(r, "conns_held_max") for r in rows),
        "gen CPU %": "/".join(f"{f(r, 'loadgen_cpu_pct'):.0f}" for r in rows),
        "gen CPU % max": max(f(r, "loadgen_cpu_pct") for r in rows),
        "loop p99 ms": max(f(r, "eventloop_p99_ms") for r in rows),
        "logs ready": f(a, "log_ready_instances") if a.get("log_ready_instances") else None,
        "waiting on save lock": sum(v for k, v in waits.items() if k.endswith("Lock:advisory")),
        "idle in txn": sum(v for k, v in waits.items() if k.endswith("@idle-in-txn")),
        "lock held": waits.get("lock-holder@active", 0) + waits.get("lock-holder@idle-in-txn", 0),
        "lock held idle share": waits.get("lock-holder@idle-in-txn", 0) / max(1e-9, waits.get("lock-holder@active", 0) + waits.get("lock-holder@idle-in-txn", 0)),
        "afterSave ms/save": f(a, "aftersave_ms_per_save"),
        "log-write idle in txn": waits.get("log-write@idle-in-txn", 0),
        "log-write lock wait": sum(v for k, v in waits.items() if k.startswith("log-write@Lock:")),
        "log-write active": sum(v for k, v in waits.items() if k.startswith("log-write@") and not k.endswith("@idle-in-txn") and not k.startswith("log-write@Lock:")),
        "mark lag p50": f(a, "mark_lag_p50") if a.get("mark_lag_p50") else None,
        "mark lag p99": f(a, "mark_lag_p99") if a.get("mark_lag_p99") else None,
        "mark lag max": f(a, "mark_lag_max") if a.get("mark_lag_max") else None,
        "waits": waits,
    }


def key(label):
    m = re.match(r"(.+)_m(\d)_R(\d+)_W(\d+)_rep(\d+)$", label)
    if m:
        return (int(m.group(3)), int(m.group(4)), m.group(1)), int(m.group(5))
    m = re.match(r"(.+)_(alone|apart|beside)_rep(\d+)$", label)
    return (m.group(2), m.group(1)), int(m.group(3))


cells = defaultdict(list)
for label in p1:
    k, rep = key(label)
    cells[k].append(combine(label))


def med(vals):
    vals = [v for v in vals if v is not None]
    if not vals: return None
    return st.median(vals), min(vals), max(vals)


def fmt(t, p=None, spread=True):
    if t is None: return "–"
    m, lo, hi = t
    if p is None: p = 0 if abs(m) >= 100 else 1 if abs(m) >= 10 else 2 if abs(m) >= 1 else 3
    s = f"{m:,.{p}f}"
    if spread and hi - lo > 1e-9 and (hi - lo) / max(abs(m), 1e-9) > 0.02:
        s += f" [{lo:,.{p}f}–{hi:,.{p}f}]"
    return s


def table(cols, spread_cols=()):
    order = sorted(cells, key=lambda k: tuple(str(x).zfill(4) if isinstance(x, int) else x for x in k))
    head = ["cell", "mechanism", "reps"] + cols
    print("| " + " | ".join(head) + " |")
    print("|" + "---|" * len(head))
    for k in order:
        rs = cells[k]
        cell = f"R={k[0]} W={k[1]}" if isinstance(k[0], int) else k[0]
        vals = []
        for c in cols:
            if c == "gen CPU %":
                vals.append(", ".join(r[c] for r in rs)); continue
            vals.append(fmt(med([r[c] for r in rs]), spread=c in spread_cols))
        print("| " + " | ".join([cell, k[-1], str(len(rs))] + vals) + " |")
    print()


print(f"## {which}\n")
table(["reads/s", "read p50", "read p99", "writes/s", "write p50", "write p99", "reads/write", "logs ready"],
      spread_cols=("reads/s", "writes/s", "write p50", "read p50"))
table(["PG CPU ms/read", "PG CPU ms/(read+100·write)", "PG CPU s/s", "read exec ms/read", "save stmt ms/write", "lock wait ms/write", "commit ms/write"],
      spread_cols=("PG CPU ms/read",))
table(["read co/read", "read hold ms/read", "write co/save", "write hold ms/save", "pool wait ms/save", "conns held mean", "conns held max"])
table(["gen CPU %", "loop p99 ms", "waiting on save lock", "idle in txn", "lock held", "lock held idle share"])
table(["afterSave ms/save", "log-write idle in txn", "log-write lock wait", "log-write active"],
      spread_cols=("afterSave ms/save",))
table(["writes/s", "mark lag p50", "mark lag p99", "mark lag max"])

# Wait profile: mean active backends per state, median over reps.
print("Wait profile (mean active backends per sample, top states):\n")
for k in sorted(cells, key=lambda k: tuple(str(x).zfill(4) if isinstance(x, int) else x for x in k)):
    agg = defaultdict(list)
    for r in cells[k]:
        for w, v in r["waits"].items(): agg[w].append(v)
    top = sorted(((st.median(v + [0] * (len(cells[k]) - len(v))), w) for w, v in agg.items()), reverse=True)[:6]
    print(f"- {k}: " + ", ".join(f"{w} {v:.2f}" for v, w in top))
