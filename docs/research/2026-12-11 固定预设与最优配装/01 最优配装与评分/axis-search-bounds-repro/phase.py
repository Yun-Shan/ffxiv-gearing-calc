"""Closed form and independent integration for two SCH layouts."""
import json,runpy,io,contextlib
from fractions import Fraction as F
from pathlib import Path
with contextlib.redirect_stdout(io.StringIO()):
    m=runpy.run_path(str(Path(__file__).with_name('check-pair.py')))
direct,windows=m['api']['project'](m['case'],0)
T=3000000
bounds=sorted({0,T}|{x%T for _,a,b,_ in windows for x in (a,b)})
sets=[s['stats']for s in m['sets']]
def score(s,weights):
    damage=m['value']
    return (sum(damage(s,r,False)for r in direct)+sum(damage(s,r,True)*w for (r,*_),w in zip(windows,weights,strict=True)))/125
def delta(w):return score(sets[0],w)-score(sets[1],w)
weights=[F(b-a,T)for _,a,b,_ in windows]
mean=delta(weights)
table=[];check=0;win=0
for a,b in zip(bounds,bounds[1:]):
    ticks=[sum(2*lo<=t<2*hi for t in range(a+b,250000000,2*T))for _,lo,hi,_ in windows]
    d=delta(ticks)
    table.append(dict(lo=a,hi=b,counts=ticks,difference=str(d),gapDPS=float(d)))
    check+=F(b-a,T)*d
    win+=F(b-a,T)*(d>0)
assert mean==check and 0<win<1
result=dict(phaseUnit='us',period=T,contract='uniform phase, all dots on one clock, fixed casts and snapshots',dots=[r['name']for r,*_ in windows],means=[str(w)for w in weights],expected=[str(score(s,weights))for s in sets],expectedDifference=str(mean),meanDPSGap=float(mean),shareAPreferred=str(win),intervals=table,source=m['sets'])
print(float(mean),win,[(r['lo'],r['hi'],r['gapDPS'])for r in table])
Path('phase.json').write_text(json.dumps(result,indent=2)+'\n')
