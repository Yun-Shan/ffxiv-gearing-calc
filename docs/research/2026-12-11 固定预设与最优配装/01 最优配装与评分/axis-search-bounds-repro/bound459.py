"""WAR preset with external buffs. Default 459 candidates, optional external list as argument 3."""
from pathlib import Path
from fractions import Fraction as F
from math import gcd
from collections import defaultdict,Counter
from hashlib import sha256
from tempfile import TemporaryDirectory
from zipfile import ZipFile
from functools import lru_cache
import sys,json,runpy
if not __debug__:raise RuntimeError("Enable assertions")
src=Path(sys.argv[1]);tmp=TemporaryDirectory();root=Path(tmp.name)
if src.is_dir():root=src
else:
    assert sha256(src.read_bytes()).hexdigest()=='b6e29c3057b477eff447d98a1a1ceff110e36ffd8f89f1b84c87fcff1029f636'
    with ZipFile(src) as z:
        for name in ['axis/score.py','axis/axis.json','search/certrows-7500.txt']:z.extract(name,root)
ref=runpy.run_path(str(root/'axis/score.py'))
external=len(sys.argv)>3
terms=Path(sys.argv[3]) if external else root/"search/certrows-7500.txt"
rows=[dict(zip(['STR','PDMG','TEN','DET','CRT','DHT','SKS'],map(int,l.split()[-7:]),strict=True),DLY=3360) for l in terms.read_text().splitlines()]
assert len(rows)==(18918 if external else 459)
w=defaultdict(Counter)
for r in ref['axis']['rows']:
    if not r['selected']:continue
    assert r['forceCrit']==r['forceDhit'] and r['critBonusPermille']==r['directBonusPermille']
    w[r['auto'],r['forceDhit'],r['critBonusPermille']][r['potency']]+=r['milliDamageMultiplier']
@lru_cache(None)
def packed(ap):
    return {k:(sum(p*m for p,m in v.items()),sum((p*ap//100)*m for p,m in v.items()),gcd(*v.values()),sum(m for p,m in v.items() if p<100)) for k,v in w.items()}
def upper(s,lev):
    ap=100+190*(s['STR']-440)//440
    t=200*(s['CRT']-420)//2780
    total=F()
    for (aa,h,a),(raw,rounded,step,low) in packed(ap).items():
        wd=s['PDMG']+46
        if aa:wd=wd*3360//3000
        det=1000+140*(s['DET']-440)//2780+(140*(s['DHT']-420)//2780 if h else 0)
        tn=1000+112*(s['TEN']-420)//2780
        sp=1000+130*(s['SKS']-420)//2780 if aa else 1000
        assert min(ap,wd)>=100 and min(det,tn,sp)>=1000
        val=F(raw*ap,100) if lev==0 else F(rounded)
        for f in [F(det,1000),F(tn,1000),F(wd,100),F(sp,1000)]:
            val*=f
            if lev==2:val=(val//step)*step
        c=(1400+t)*(1000+(400+t)*a//1000) if h else 1000000+min(1000,t+50+a)*(400+t)
        b=5*(1000+a//4) if h else 4000+min(1000,550*(s['DHT']-420)//2780+a)
        total+=(val+low)*c*b
    return total/(125*1000*1000000*4000)
def inversions(ub,exact):
    # Sort by the upper bound and then exact so equal upper bounds never count as inversions.
    rank={v:i+1 for i,v in enumerate(sorted(set(exact)))}
    bit=[0]*(len(rank)+1)
    cnt=0
    for n,(_,v) in enumerate(sorted(zip(ub,exact))):
        i=rank[v]
        cnt+=n
        while i>0:
            cnt-=bit[i]
            i-=i&-i
        i=rank[v]
        while i<len(bit):
            bit[i]+=1
            i+=i&-i
    return cnt
@lru_cache(None)
def lookup(key):
    s=dict(zip(('STR','PDMG','TEN','DET','CRT','DHT','SKS','DLY'),key))
    return ref['score'](s)/125
def score(s):return lookup(tuple(s.values()))
results=[];bounds=[]
for lev in range(3):
    ub=[upper(s,lev) for s in rows]
    bounds.append(ub)
    order=sorted(range(len(rows)),key=lambda i:-ub[i])
    checked=[];win=[];inc=-1
    for i in order:
        if ub[i]<inc:break
        checked.append(i)
        sc=score(rows[i])
        if sc>inc:win=[i];inc=sc
        elif sc==inc:win.append(i)
    results.append(dict(level=lev,upper_winner=order[0],checked=checked,checked_count=len(checked),winners=sorted(win),best=str(inc)))
# All exact scores below are offline checks, outside the three searches.
exact=[score(s) for s in rows]
for i,x in enumerate(exact):
    assert bounds[0][i]>=bounds[1][i]>=bounds[2][i]>=x
best_score=max(exact)
for rec,ub in zip(results,bounds,strict=True):
    assert rec['best']==str(max(exact)) and rec['winners']==[i for i,x in enumerate(exact) if x==best_score]
    diff=[y-x for y,x in zip(ub,exact,strict=True)]
    inv=inversions(ub,exact)
    rec.update(mean_gap_dps=float(sum(diff)/len(rows)),max_gap_dps=float(max(diff)),strict_pair_reversals=inv,top_gap_dps=float(max(exact)-exact[rec['upper_winner']]))
    print({k:v for k,v in rec.items() if k!='checked'})
result=dict(rows=len(rows),presets=1,scope='WAR 125s, 2.47s, stored 459 projection subset only, zero-based indices',groups=len(w),terms=sum(map(len,w.values())),ap_values=packed.cache_info().currsize,results=results)
if external:
    result.update(scope="WAR, 420 foods after certified price cuts, without terminal score cut, zero-based indices",distinctPanels=lookup.cache_info().currsize)
Path(sys.argv[2] if len(sys.argv)>2 else 'bound459.json').write_text(json.dumps(result,indent=2)+'\n')
tmp.cleanup()
