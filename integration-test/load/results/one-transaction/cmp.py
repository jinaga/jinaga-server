import csv, statistics as st, sys
import os; L=os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
def load(p, src):
    try: rows=list(csv.DictReader(open(p)))
    except FileNotFoundError: return []
    return [dict(r, src=src) for r in rows if r['mode']=='matrix' and not r['label'].startswith('2p')]
rows=load(f'{L}/one-transaction-baseline/runs.csv','base')+load(f'{L}/one-transaction/runs.csv','ot')
f=lambda r,k: float(r[k]) if r.get(k) not in (None,'') else None
def agg(rs,k):
    v=[f(r,k) for r in rs if f(r,k) is not None]
    if not v: return '–'
    m=st.mean(v); h=(max(v)-min(v))/2
    p=3 if abs(m)<1 else 1 if abs(m)<100 else 0
    return f"{m:.{p}f} ±{h:.{p}f}" if len(v)>1 else f"{m:.{p}f}"
cols=['reads_per_s','read_p50_ms','read_p99_ms','achieved_ratio','writes_per_s','write_p50_ms','write_p99_ms','pg_cpu_ms_per_read','loadgen_cpu_pct','eventloop_p99_ms','write_conns_per_save','write_pool_wait_ms_per_save','aftersave_ms_per_save','aftersave_conns_per_save','aftersave_pool_wait_ms_per_save']
print('| code | mech | R | W | n | '+' | '.join(cols)+' |')
print('|'+'---|'*(5+len(cols)))
for src in ['base','ot']:
  for m in ['fallback','log']:
    for R in ['10','100','500']:
      for W in ['1','16']:
        rs=[r for r in rows if r['src']==src and r['mechanism']==m and r['readers']==R and r['writers']==W]
        if not rs: continue
        print(f"| {src} | {m} | {R} | {W} | {len(rs)} | "+' | '.join(agg(rs,c) for c in cols)+' |')
