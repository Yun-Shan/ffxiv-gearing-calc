import runpy, sys
from hashlib import sha256
from collections import Counter
from fractions import Fraction as F
from pathlib import Path

src, roster, war, panels = [Path(x).resolve() for x in sys.argv[1:]]
if not __debug__:
    raise RuntimeError("Enable assertions")
normalized = panels.read_bytes().replace(b'\r\n', b'\n')
assert sha256(normalized).hexdigest() == '1131eaa89a9f3013ae7e2e02cec832c54933d19ef17e6b3f8031d337d9e00cf6'
sys.argv=[str(src),str(roster)]
api=runpy.run_path(str(src))
ref=api['ref']
q=api['q']
for j,obj in sorted(api['jobs'].items()):
    T=obj.get('seconds',125)
    c=obj['candidates'][0]
    events=ref['parse_events'](c['rows']) if T==125 else [(r,'direct',None) for r in c['rows'] if r['potency'] and 0<=r['land']<T]
    rates=sum(r['effect']['alpha']!=r['effect']['beta'] for r,ch,t in events)
    forced=sum(ch!='dot' and bool(r['crit'])!=bool(r['dhit']) for r,ch,t in events)
    sub=Counter(str(q(r['effect']['m'])) for r,ch,t in events if q(r['effect']['m'])*1000%1)
    if rates or forced or sub:print('asym',j,rates,forced,dict(sub))
scores=[(a['job'],k,F(v)) for a in api['res'] for k,v in a['totals'].items()]
unsafe=[j for j,k,v in scores if v.numerator>2**53-1]
print('unsafe',len(unsafe),len(set(unsafe)))
print('scale remainder',[(j,k,str(v*4*10**12)) for j,k,v in scores if (v*4*10**12)%1])
old=runpy.run_path(str(war/'axis/score.py'))
rows=[]
for r in old['axis']['rows']:
    e=dict(m=F(r['milliDamageMultiplier'],1000), alpha=F(r['critBonusPermille'],1000),beta=F(r['directBonusPermille'],1000))
    rows.append(dict(r,effect=e,crit=r['forceCrit'],dhit=r['forceDhit'],dot=None,scalings=[]))
candidates=[]
for i,line in enumerate(panels.read_text().splitlines()):
    p=dict(zip(('STR','PDMG','TEN','DET','CRT','DHT','SKS'), map(int,line.split()[-7:]),strict=True),DLY=3360,MDMG=0)
    candidates.append(dict(attr=str(i),mainGcd=2.47,stats=p,rows=rows))
api['jobs']['WAR']=dict(seconds=125,candidates=candidates)
ret=api['compile_one']('WAR')
print('mapped',*[ret[k] for k in ('events','weights','bases','outer','autos')],flush=True)
vals={int(k):F(v) for k,v in ret['totals'].items()}
assert len(vals)==len(candidates) and ret['events']==100 and ret['weights']==21
for i,c in enumerate(candidates):
    assert vals[i]==old['score'](c['stats']),i
best = max(vals.values())
print('exact',len(vals),'unique panels',len({tuple(c['stats'].values()) for c in candidates}),'best',best/125,'winner ids',[i for i,v in vals.items() if v==best])
