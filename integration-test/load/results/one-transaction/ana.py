#!/usr/bin/env python3
"""Write cost of the append in one transaction against 8fec256 (no readers).

    python3 ana.py   -> markdown tables for RESULTS.md
"""
import csv, os, statistics as st
L = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
def rows(d):
    return list(csv.DictReader(open(f'{L}/{d}/writecost.csv')))
N = rows('one-transaction'); B = rows('one-transaction-baseline')
f = lambda r, k: float(r[k]) if r.get(k) not in ('', None) else 0.0
def sel(rs, shapes, k, t, W, hot=False):
    return [r for r in rs if r['shapes'] == shapes and r['k'] == k and r['fact_type'] == t
            and r['writers'] == str(W) and (r.get('label') == 'hot') == hot]
def m(rs, k):
    v = [f(r, k) for r in rs]
    return st.mean(v) if v else float('nan')
def rng(rs, k):
    v = [f(r, k) for r in rs]
    return (min(v), max(v)) if v else (float('nan'),) * 2
fb = lambda t, W: [r for r in N if r['mechanism'] == 'fallback' and r['fact_type'] == t and r['writers'] == str(W)]
APP_B = ['as_reserve_ms_per_save', 'as_insert_ms_per_save', 'as_resolve_ms_per_save']
STM_B = ['as_reserve_stmts_per_save', 'as_insert_stmts_per_save', 'as_resolve_stmts_per_save']
app_ms = lambda r: f(r, 'as_append_ms_per_save') + sum(f(r, c) for c in APP_B)
app_st = lambda r: f(r, 'as_append_stmts_per_save') + sum(f(r, c) for c in STM_B)
REL = {'sitePosts': ['post'], 'siteLivePosts': ['post', 'deletion'], 'postComments': ['comment'],
       'sitePosts+postComments+siteLivePosts': ['post', 'deletion', 'comment']}
name = lambda s: 'all three' if '+' in s else s
CPU = 'pg_cpu_ms_per_save_net'

print('## Per hit (W=1): k=all, every relevant save lands in a logged instance\n')
print('| shapes | type | appended/save | append stmts/save 8fec256 → after | append wall ms 8fec256 → after | per hit CPU ms (k=all − k=1) 8fec256 → after [lo, hi after] | afterSave ms 8fec256 → after |')
print('|---|---|---|---|---|---|---|')
for s, ts in REL.items():
    for t in ts:
        b1, ba, n1, na = (sel(B, s, '1', t, 1), sel(B, s, 'all', t, 1), sel(N, s, '1', t, 1), sel(N, s, 'all', t, 1))
        if not (b1 and ba and n1 and na): continue
        appb, appn = m(ba, 'appended_per_save'), m(na, 'appended_per_save')
        hitb = (m(ba, CPU) - m(b1, CPU)) / max(appb, 1e-9)
        hitn = (m(na, CPU) - m(n1, CPU)) / max(appn, 1e-9)
        lo = (min(f(a, CPU) for a in na) - max(f(a, CPU) for a in n1)) / max(appn, 1e-9)
        hi = (max(f(a, CPU) for a in na) - min(f(a, CPU) for a in n1)) / max(appn, 1e-9)
        print(f"| {name(s)} | {t} | {appn:.2f} | {st.mean(app_st(r) for r in ba)/appb:.1f} → {st.mean(app_st(r) for r in na)/appn:.1f} | "
              f"{st.mean(app_ms(r) for r in ba)/appb:.2f} → {st.mean(app_ms(r) for r in na)/appn:.2f} | "
              f"{hitb:.2f} → {hitn:.2f} [{lo:.2f}, {hi:.2f}] | {m(ba,'as_total_ms_per_save'):.2f} → {m(na,'as_total_ms_per_save'):.2f} |")

print('\n## Shape cost c_S (W=1, k=1, Δ CPU against the disabled log) and flatness in k\n')
print('| shapes | type | c_S 8fec256 | c_S after [lo, hi] | ρ_S after | Δ CPU after at k=1 / 100 / all | appended/save at 1 / 100 / all |')
print('|---|---|---|---|---|---|---|')
for s, ts in REL.items():
    for t in ts:
        base = m(fb(t, 1), CPU)
        n1 = sel(N, s, '1', t, 1); b1 = sel(B, s, '1', t, 1)
        if not n1: continue
        lo, hi = rng(n1, CPU)
        cs = m(n1, CPU) - base
        ks = [sel(N, s, k, t, 1) for k in ['1', '100', 'all']]
        print(f"| {name(s)} | {t} | {m(b1, CPU) - base:.2f} | {cs:.2f} [{lo-base:.2f}, {hi-base:.2f}] | {cs/0.48:.1f} | "
              + ' / '.join(f"{m(x, CPU)-base:.2f}" for x in ks) + ' | ' + ' / '.join(f"{m(x,'appended_per_save'):.2f}" for x in ks) + ' |')

print('\n## Writers: saves/s and p50 by W (k=all, relevant types)\n')
print('| shapes | type | W | saves/s off | 8fec256 | after | p50 off | 8fec256 | after | CPU/save 8fec256 → after |')
print('|---|---|---|---|---|---|---|---|---|---|')
for s, ts in REL.items():
    for t in ts:
        for W in (1, 4, 16):
            b, n, o = sel(B, s, 'all', t, W), sel(N, s, 'all', t, W), fb(t, W)
            if not (b and n): continue
            print(f"| {name(s)} | {t} | {W} | {m(o,'saves_per_s'):.0f} | {m(b,'saves_per_s'):.0f} | {m(n,'saves_per_s'):.0f} | "
                  f"{m(o,'lat_p50_ms'):.1f} | {m(b,'lat_p50_ms'):.1f} | {m(n,'lat_p50_ms'):.1f} | {m(b,CPU):.2f} → {m(n,CPU):.2f} |")

print('\n## Hot instance: every post into one logged instance\n')
print('| shapes | W | saves/s 8fec256 | after | p50 ms 8fec256 | after | p99 8fec256 | after | afterSave ms 8fec256 | after | append wall ms 8fec256 | after | CPU ms/save 8fec256 | after |')
print('|---|---|---|---|---|---|---|---|---|---|---|---|---|---|')
for s in ['sitePosts', 'siteLivePosts']:
    for W in (1, 4, 16):
        b, n = sel(B, s, '1', 'post', W, True), sel(N, s, '1', 'post', W, True)
        if not (b and n): continue
        sp = lambda rs: '±'.join([f"{m(rs,'saves_per_s'):.0f}", f"{(rng(rs,'saves_per_s')[1]-rng(rs,'saves_per_s')[0])/2:.0f}"])
        print(f"| {s} | {W} | {sp(b)} | {sp(n)} | {m(b,'lat_p50_ms'):.1f} | {m(n,'lat_p50_ms'):.1f} | {m(b,'lat_p99_ms'):.1f} | {m(n,'lat_p99_ms'):.1f} | "
              f"{m(b,'as_total_ms_per_save'):.2f} | {m(n,'as_total_ms_per_save'):.2f} | {st.mean(app_ms(r) for r in b):.2f} | {st.mean(app_ms(r) for r in n):.2f} | "
              f"{m(b,CPU):.2f} | {m(n,CPU):.2f} |")

print('\n## Per hit by the statement model (W=1, k=all): Postgres time of the append statements + β × their count, per appended tuple\n')
print('| shapes | type | β=0.08: 8fec256 → after | β=0.14: 8fec256 → after | pss exec+plan per hit 8fec256 → after |')
print('|---|---|---|---|---|')
PSS = lambda r, cats: sum(f(r, f'pss_{c}_ms_per_save') + f(r, f'pss_{c}_plan_ms_per_save') for c in cats)
CB, CN = ['reserve', 'insert', 'resolve'], ['append']
for s, ts in REL.items():
    for t in ts:
        b, n = sel(B, s, 'all', t, 1), sel(N, s, 'all', t, 1)
        if not (b and n): continue
        out = []
        for beta in (0.08, 0.14):
            mb = st.mean((PSS(r, CB) + beta * app_st(r)) / f(r, 'appended_per_save') for r in b)
            mn = st.mean((PSS(r, CN) + beta * app_st(r)) / f(r, 'appended_per_save') for r in n)
            out.append(f'{mb:.2f} → {mn:.2f}')
        pb = st.mean(PSS(r, CB) / f(r, 'appended_per_save') for r in b); pn = st.mean(PSS(r, CN) / f(r, 'appended_per_save') for r in n)
        print(f"| {name(s)} | {t} | {out[0]} | {out[1]} | {pb:.2f} → {pn:.2f} |")
