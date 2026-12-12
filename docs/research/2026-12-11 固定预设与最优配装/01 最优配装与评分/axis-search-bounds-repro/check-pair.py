"""Restricted two-set example for check-dot.py, using the same archived axis.
Run beside check-dot.py with python check-pair.py <全职业同轴配装复核包.zip>.
Both sets use food 49240, 22 grade XII melds without clipping, SPS 828, and GCD 2.45.
This script reconstructs panels from their fixed base and melds, does not validate gear rules.
Independent verification against the repository is possible with rotations.mjs using the two gear lists.
"""
from fractions import Fraction as Q
from pathlib import Path
from zipfile import ZipFile
import json,runpy,sys

api=runpy.run_path(str(Path(__file__).with_name('check-dot.py')))
src=Path(sys.argv[1])
case=api['read_case'](src)
with ZipFile(src) as z:
    sch=next(j for j in json.loads(z.read('axis-universal/roster/gear/sets.json'))['jobs'] if j['jobId']=='SCH')
assert sch['config']['foodId']==49240
ids=[g['id'] for g in sch['candidates'][0]['gears']]
assert ids==[49512,49551,49552,50880,49554,49555,49564,49569,49574,49579,51185]
base=dict(case['stats'],CRT=2686)
names={'C':'CRT','D':'DET','H':'DHT'}
melds=['DD DD DD CD DD CD DH DD CC CH CH','DD DD DD DD DD DH DH HH HH HH HH']

# Single-target healer expected damage in this archived model. No potion or AA.
def value(s,r,dot):
    assert not r['crit'] and not r['dhit'] and r['effect']['beta']==0 and r['effect']['m']==1
    p=r['dot']['potency'] if dot else r['potency']
    weapon=s['MDMG']+440*115//1000
    ap=100+237*(s['MND']-440)//440
    det=1000+140*(s['DET']-440)//2780
    damage=(p*weapon//100)*(ap*det//1000)//100
    if dot: damage=damage*(1000+130*(s['SPS']-420)//2780)//1000
    damage=damage*130//100+int(p<100)
    tier=200*(s['CRT']-420)//2780
    chance=Q(50+tier,1000)+r['effect']['alpha']
    dh=Q(550*(s['DHT']-420)//2780,1000)
    return damage*(1+chance*Q(400+tier,1000))*(1+dh/4)

def score(s,phase):
    direct,windows=api['project'](case,phase)
    return (sum(value(s,r,False) for r in direct)+sum(value(s,r,True)*len(ticks) for r,_,_,ticks in windows))/125

phases=[0,2200,2500]
for phase in phases:
    assert abs(score(case['stats'],phase)-Q(str(api['report'](case,phase)['dps'])))<Q(1,10**7)

sets=[]
for text in melds:
    s=base.copy()
    gears=[]
    for id,pair in zip(ids,text.split(),strict=True):
        gears.append(dict(id=id,materias=[[names[k],12] for k in pair]))
        for k in pair:s[names[k]]+=54
    vals=[score(s,phase) for phase in phases]
    sets.append(dict(stats=s,gears=gears,dps=[float(x) for x in vals],exact=[str(x) for x in vals]))
delta=[Q(a)-Q(b) for a,b in zip(sets[0]['exact'],sets[1]['exact'])]
assert min(delta[0],delta[1])>0>delta[2]
print(json.dumps(dict(job='SCH',seconds=125,label=case['axisLabel'],base_with_food=base,food_id=49240,
                      phases_ms=phases,delta_a_minus_b=[float(x) for x in delta],sets=sets),indent=2))
