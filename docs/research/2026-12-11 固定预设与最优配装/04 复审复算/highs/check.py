"""Post-search checks, never called by either optimization process."""
from pathlib import Path
from fractions import Fraction as F
from collections import Counter
from math import lcm
import json,sys
solver=Path('axis-universal/roster/solver')
sys.path.insert(0,str(solver))
sys.path.insert(0,'axis')
import multi_job as multi
import score

def read(p): return json.loads(Path(p).read_bytes())
def weights(rows):
    out=Counter()
    for r in rows:
        aa=r['attack']=='Auto-attack'
        dot=r['dot']
        scale=tuple(sorted(r['scale'])) if not dot else ()
        sks=aa or 'Add Skill Speed Multiplier' in scale or (dot and r['attack']=='Weaponskill')
        sp='SKS' if sks else ('SPS' if dot else '-')
        key=(F(r['p']),aa,not dot and r['h'],scale,sp,not dot and r['c'],F(r['alpha']),F(r['beta']))
        out[key]+=F(r['weight'])
    return out

summary={}
counts=read('counts.json')
hi={r['job']:r for r in read('highs.json')}
ref={r['job']:r for r in read('compression.json')}
assert len(hi)==len(ref)==len(counts)==21 and hi.keys()==ref.keys()==counts.keys()
cases={j:read(f'cases/{j}.json') for j in hi}
legacy=read(solver/'multi-job-input.json')
results=read(solver/'multi-job-results.json')
assert {r['job'] for r in legacy}==set(hi)-{'MNK'}
n=Counter()
for d,r in zip(legacy,results,strict=True):
    j=d['job']
    case=cases[j]
    assert j==r['job']
    assert {k:v for k,v in d.items() if k!='groups'}=={k:v for k,v in case.items() if k!='groups'}
    assert weights(d['groups'])==weights(case['groups'])
    assert r['winner']==hi[j]['winner'] and F(r['dps'])==F(hi[j]['dps'])
    n.update(dict(jobs=1,legacyGroups=len(d['groups'])),**counts[j])
assert n==dict(jobs=20,legacyGroups=541,events=1850,W=212,candidates=56)
summary['legacyComparison']=dict(n)
n=Counter()
values=[]
for j,c in cases.items():
    t=ref[j]
    assert c['seconds']==t['seconds'] and counts[j]['events']==t['events']
    assert len(c['groups'])==len(weights(c['groups']))==t['weights']==counts[j]['W']
    for k,w in weights(c['groups']).items():
        assert 2000%w.denominator==1000%k[-2].denominator==1000%k[-1].denominator==0
    axes,pairs,tables=multi.tables(c,None)
    total={a:F(v) for a,v in t['totals'].items()}
    assert len(total)==len(c['options'])==counts[j]['candidates']
    for name,delta in zip(c['options'],c['slot_deltas'][0],strict=True):
        crit,det,dh=(x+y for x,y in zip(c['origin'],delta,strict=True))
        i=axes[0].index(crit)
        k=pairs.index((det,dh))
        got=sum(F(a[i]*b[k],q) for a,b,q in tables)
        assert got==total[name]
        values.append(got)
    r=hi[j]
    assert F(r['dps'])*t['seconds']==max(total.values())==total[r['winner']]
    n.update(dict(jobs=1,blocks=len(r['stages'])),**counts[j])
assert len(values)==58 and n['W']==223 and n['events']==1998
summary['direct']=dict(n)
summary['totalDamageLCM']=lcm(*(v.denominator for v in values))
assert summary['totalDamageLCM']==8*10**12
summary['normalizedEventMultipliers']=read('normalized.json')
assert summary['normalizedEventMultipliers']==dict(DRG=50,NIN=20,RPR=21)

r=read('search/mip420-result.json')
widths=read('widths.json')
d=read('domain/domain.json')
s=Counter(d['baseStats'])
unique=[]
for slot in d['slots']:
    ix=r['selection'][slot['name']]
    c=slot['candidates'][ix]
    assert c['index']==ix
    s.update(c['stats'])
    if c['isUnique']: unique.append(c['itemId'])
assert len(unique)==len(set(unique))
meal=next(x for x in read('catalog.json')['catalog'] if x['id']==r['foodId'])
for k,b in meal['bonuses'].items():
    s[k]+=min(b['cap'],s[k]*b['numerator']//b['denominator'])
assert s==Counter(read('fixed420.json')['stats'])
events=[x for x in score.axis['rows'] if x['selected']]
assert len(events)==100
true=sum(score.event(t,s) for t in events)
num=0
for width,stage in zip(widths,r['stages'],strict=True):
    assert stage['status']==stage['gap']==0 and 0<=stage['block']<64**width
    assert abs(stage['primal']-stage['block'])<1e-6 and abs(stage['dual']-stage['block'])<1e-6
    num=num*64**width+stage['block']
assert F(r['total'])==true==F(num,4*10**12)+3472482
assert F(r['dps'])==true/125==F(173624136227551419,6250000000000)
summary['war420']=dict(variables=r['variables'],initialRows=r['constraints']-len(widths),
                       baseKeys=r['baseKeys'],critKeys=r['critKeys'],widths=widths,
                       blocks=[s['block'] for s in r['stages']],foodId=r['foodId'],dps=r['dps'])
Path('summary.json').write_text(json.dumps(summary,indent=2)+'\n',encoding='utf8')
print(summary)
