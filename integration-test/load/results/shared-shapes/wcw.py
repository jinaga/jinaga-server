import csv, statistics as st
import os; L=os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
def rows(d): return list(csv.DictReader(open(f'{L}/{d}/writecost.csv')))
B=rows('shared-shapes-baseline'); N=rows('shared-shapes')
fb=[r for r in N if r['mechanism']=='fallback']
def m(rs,k):
    v=[float(r[k]) for r in rs if r.get(k) not in ('',None)]
    return st.mean(v) if v else float('nan')
def sel(rs,shapes,k,t,W): return [r for r in rs if r['shapes']==shapes and r['k']==k and r['fact_type']==t and r['writers']==W]
rel={'sitePosts':['post'],'siteLivePosts':['post','deletion'],'postComments':['comment'],'sitePosts+postComments+siteLivePosts':['post','deletion','comment']}
print('| shapes | type | k | W | saves/s off | base | after | p50 off | base | after | ΔCPU base | ΔCPU after | conns/save base→after |')
print('|'+'---|'*13)
for s,ts in rel.items():
  for t in ts:
    for k in ['1','100','all']:
      for W in ['1','4','16']:
        o=[r for r in fb if r['fact_type']==t and r['writers']==W]
        b=sel(B,s,k,t,W); n=sel(N,s,k,t,W)
        if not b or not n: continue
        c0=m(o,'pg_cpu_ms_per_save')
        print(f"| {s.replace('sitePosts+postComments+siteLivePosts','all three')} | {t} | {k} | {W} | {m(o,'saves_per_s'):.0f} | {m(b,'saves_per_s'):.0f} | {m(n,'saves_per_s'):.0f} | {m(o,'lat_p50_ms'):.1f} | {m(b,'lat_p50_ms'):.1f} | {m(n,'lat_p50_ms'):.1f} | {m(b,'pg_cpu_ms_per_save')-c0:.2f} | {m(n,'pg_cpu_ms_per_save')-c0:.2f} | {m(b,'as_acquisitions_per_save'):.1f}→{m(n,'as_acquisitions_per_save') if n[0].get('as_acquisitions_per_save') else 0} |")
