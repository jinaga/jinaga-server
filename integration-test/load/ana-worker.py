#!/usr/bin/env python3
"""Summarise results/worker/runs.csv (worker.ts, run-worker.sh) as markdown.

    python3 ana-worker.py [runs.csv] [label-prefix]

Costs per landing write are Postgres CPU (/proc, whole cluster) above the idle
rate of the same mechanism and shape (the `idle-bg` runs: streams open,
background writes, no landing writes, no reconnects). Per reconnect: the
`idle-reconnect` runs (reconnects every 5 s) above the same idle rate.
Per hour per instance at the nominal rates:
    3600 * rate * c_write(K, rate) + 12 * K * feeds * c_reconnect
"""
import csv, sys, statistics as st
from collections import defaultdict

path = sys.argv[1] if len(sys.argv) > 1 else "results/worker/runs.csv"
prefix = sys.argv[2] if len(sys.argv) > 2 else "p1-"
rows = [r for r in csv.DictReader(open(path)) if r["label"].startswith(prefix)]
F = lambda r, k: float(r[k]) if r[k] not in ("", None) else float("nan")
FEEDS = {"sitePosts": 1, "siteLivePosts": 2}


def group(kind):
    g = defaultdict(list)
    for r in rows:
        if r["label"] == prefix + kind:
            g[(r["shape"], int(r["K"]), float(r["rate"]), r["mechanism"], int(r["N"]), float(r["history"]))].append(r)
    return g


def mean(rs, k):
    xs = [F(r, k) for r in rs]
    return st.mean(xs)


def spread(rs, k):
    xs = [F(r, k) for r in rs]
    return (max(xs) - min(xs)) / 2 if len(xs) > 1 else float("nan")


idle = {}
for (shape, K, rate, mech, N, h), rs in group("idle-bg").items():
    idle[(shape, mech)] = mean(rs, "pg_cpu_s") / mean(rs, "duration_s")
idle_server = {}
for (shape, K, rate, mech, N, h), rs in group("idle-bg").items():
    idle_server[(shape, mech)] = mean(rs, "server_cpu_s") / mean(rs, "duration_s")
reconnect = {}
for (shape, K, rate, mech, N, h), rs in group("idle-reconnect").items():
    base = idle.get((shape, mech), 0)
    per = [(F(r, "pg_cpu_s") - base * F(r, "duration_s")) * 1000 / F(r, "reconnects") for r in rs]
    srv = [(F(r, "server_cpu_s") - idle_server.get((shape, mech), 0) * F(r, "duration_s")) * 1000 / F(r, "reconnects") for r in rs]
    reconnect[(shape, mech)] = (st.mean(per), st.mean(srv), mean(rs, "store_reads") / mean(rs, "reconnects"),
                                mean(rs, "pool_read_hold_ms") / mean(rs, "reconnects"))


def cw(r, mech, shape):
    return (F(r, "pg_cpu_s") - idle.get((shape, mech), 0) * F(r, "duration_s")) * 1000 / F(r, "landing")


def fmt(x, d=2):
    return "–" if x != x else f"{x:.{d}f}"


print("## Idle and reconnects\n")
print("| shape | mech | idle PG CPU ms/s | per reconnect: PG CPU ms | server CPU ms | store reads | pool hold ms |")
print("|---|---|---|---|---|---|---|")
for (shape, mech), v in sorted(idle.items()):
    rc = reconnect.get((shape, mech), (float("nan"),) * 4)
    print(f"| {shape} | {mech} | {v * 1000:.1f} | {fmt(rc[0])} | {fmt(rc[1])} | {fmt(rc[2])} | {fmt(rc[3])} |")

print("\n## Cells (means of reps; PG CPU per landing write above idle, ± half range)\n")
print("| shape | K | rate /s | mech | writes | store reads/write | merged | PG CPU ms/write | server CPU ms/write | pool read hold ms/write | deliver p50 | p99 | save p50 | p99 | conns held | PG conns | sockets |")
print("|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|")
cells = group("cell")
summary = {}
for key in sorted(cells):
    shape, K, rate, mech, N, h = key
    rs = cells[key]
    c = [cw(r, mech, shape) for r in rs]
    summary[key] = st.mean(c)
    print(f"| {shape} | {K} | {rate:g} | {mech} | {mean(rs, 'landing'):.0f} | {mean(rs, 'store_reads_per_write'):.2f} | "
          f"{mean(rs, 'merged_frac') * 100:.0f}% | {st.mean(c):.2f} ±{(max(c) - min(c)) / 2:.2f} | {mean(rs, 'server_cpu_ms_per_write'):.1f} | "
          f"{mean(rs, 'read_hold_ms_per_write'):.2f} | {mean(rs, 'deliver_p50'):.1f} | {mean(rs, 'deliver_p99'):.0f} | "
          f"{mean(rs, 'save_p50'):.1f} | {mean(rs, 'save_p99'):.0f} | {mean(rs, 'conns_held_mean'):.2f} | {mean(rs, 'pg_conns_mean'):.1f} | {mean(rs, 'sockets_mean'):.0f} |")

print("\n## Fallback − log, per landing write and per hour per instance (nominal rates)\n")
print("| shape | K | rate /s | Δ PG CPU ms/write [lo, hi] | fallback PG ms/h | log PG ms/h | Δ ms/h | Δ pool hold ms/write | Δ deliver p50 ms |")
print("|---|---|---|---|---|---|---|---|---|")
for key in sorted(cells):
    shape, K, rate, mech, N, h = key
    if mech != "fallback":
        continue
    lk = (shape, K, rate, "log-forced", N, h)
    if lk not in cells:
        continue
    fb, lg = cells[key], cells[lk]
    d = [cw(a, "fallback", shape) - cw(b, "log-forced", shape) for a, b in zip(fb, lg)]
    per_h = lambda m, c: 3600 * rate * c + 12 * K * FEEDS[shape] * reconnect.get((shape, m), (0,))[0]
    hf, hl = per_h("fallback", summary[key]), per_h("log-forced", summary[lk])
    print(f"| {shape} | {K} | {rate:g} | {st.mean(d):+.2f} [{min(d):+.2f}, {max(d):+.2f}] | {hf:.0f} | {hl:.0f} | {hf - hl:+.0f} | "
          f"{mean(fb, 'read_hold_ms_per_write') - mean(lg, 'read_hold_ms_per_write'):+.2f} | {mean(fb, 'deliver_p50') - mean(lg, 'deliver_p50'):+.1f} |")

print("\n## History size (K 5, 3 instances, 1 write/s each)\n")
print("| label | shape | mech | posts/site | store reads/write | PG CPU ms/write (raw) | feed+hwm exec ms/read | log page exec ms/read | pool read hold ms/read | deliver p50 |")
print("|---|---|---|---|---|---|---|---|---|---|")
for kind in ("small3", "large"):
    for key, rs in sorted(group(kind).items()):
        shape, K, rate, mech, N, h = key
        reads = mean(rs, "store_reads")
        print(f"| {kind} | {shape} | {mech} | ~{h:g} | {mean(rs, 'store_reads_per_write'):.2f} | {mean(rs, 'pg_cpu_ms_per_write'):.2f} | "
              f"{(mean(rs, 'pss_feed_ms') + mean(rs, 'pss_hwm_ms')) / reads:.3f} | {mean(rs, 'pss_logpage_ms') / reads:.3f} | "
              f"{mean(rs, 'pool_read_hold_ms') / reads:.2f} | {mean(rs, 'deliver_p50'):.1f} |")
