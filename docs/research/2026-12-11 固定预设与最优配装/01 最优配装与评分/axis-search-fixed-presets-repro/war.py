import json,sys,runpy,collections,itertools
from pathlib import Path
from fractions import Fraction as Q
root=Path(sys.argv[1]).resolve()
ref=runpy.run_path(str(root/'axis/score.py'))
score=ref['score']
raw=[r for r in ref['axis']['rows'] if r['selected']]
D=json.loads((root/'domain/domain.json').read_text())
slots=[s['candidates'] for s in D['slots']]
ids=[264,258,265,255,268,346,346,336,358,363,403]
food=next(f for f in D['foods'] if f['id']==49240)
def reconstruct(path):
    s=collections.Counter(D['baseStats'])
    for i,ix in enumerate(path):
        c=slots[i][ix]
        assert c['index']==ix and c['itemId']==slots[i][ids[i]]['itemId']
        assert i==9 or (len(c['melds'])==2 and all(k['grade']==12 for k in c['melds']))
        s.update(c['stats'])
    for k,b in food['bonuses'].items():s[k]+=min(b['cap'],s[k]*b['numerator']//b['denominator'])
    return dict(s)
B=ids[:];B[5]=343
def pair(a,b):
    sa,sb=map(reconstruct,[a,b])
    assert sa['DET']==sb['DET']+54 and sa['DHT']==sb['DHT']-54
    assert all(sa[k]==sb[k] for k in sa if k not in ('DET','DHT'))
    return [dict(slots=k,stats=s,exactDPS=str(score(s)/125),dps=float(score(s)/125)) for k,s in [(a,sa),(b,sb)]]
base=pair(ids,B)
assert len(set(slots[i][ix]['itemId'] for i,ix in enumerate(ids)))==11
a,b=ids[:],B[:];a[2]=b[2]=260
pairs=[pair(a[:],b[:])]
a[1]=b[1]=253;pairs.append(pair(a,b))
assert (Q(pairs[0][0]['exactDPS'])-Q(pairs[0][1]['exactDPS']))*(Q(pairs[1][0]['exactDPS'])-Q(pairs[1][1]['exactDPS']))<0
coeff=collections.Counter()
for r in raw:
    f=r['forceCrit'];a=r['critBonusPermille']
    assert r['forceDhit']==f and a==r['directBonusPermille'] and a in (0,200)
    coeff[((r['potency'],r['auto'],f),(f,a))]+=r['milliDamageMultiplier']
def int_score(s):
    ap=100+190*(s['STR']-440)//440
    t=200*(s['CRT']-420)//2780
    base={}
    factors=collections.Counter()
    for (k,o),m in coeff.items():
        p,aa,f=k
        if k not in base:
            wd=s['PDMG']+46
            if aa:wd=wd*s['DLY']//3000
            det=1000+140*(s['DET']-440)//2780+(140*(s['DHT']-420)//2780 if f else 0)
            tn=1000+112*(s['TEN']-420)//2780
            x=p*ap//100*det//1000*tn//1000*wd//100
            if aa:x=x*(1000+130*(s['SKS']-420)//2780)//1000
            base[k]=max(1,x+int(p<100))
        factors[o]+=base[k]*m
    ans=0
    for (f,a),x in factors.items():
        c=(1400+t)*(1000+(400+t)*a//1000) if f else 1000000+min(1000,t+50+a)*(400+t)
        h=5*(1000+a//4) if f else 4000+min(1000,550*(s['DHT']-420)//2780+a)
        ans+=x*c*h
    return ans
rows=[dict(zip(['STR','PDMG','TEN','DET','CRT','DHT','SKS'],map(int,l.split()[-7:]),strict=True),DLY=3360) for l in (root/'search/certrows-7500.txt').read_text().splitlines()]
den=1000*1000000*4000
for s in rows+[z['stats'] for x in pairs for z in x]:
    u=int_score(s)
    assert Q(u,den)==score(s)==sum(ref['event'](r,s) for r in raw)
print(len(raw),len(coeff),len(rows))
result=dict(food=49240,pairs=pairs,hitCount=len(raw),bases=len({r[0] for r in coeff}),outer=len({r[1] for r in coeff}),weights=[[k,o,v] for (k,o),v in coeff.items()],verifiedRows=len(rows),damageDenominator=den)
Path('war.json').write_text(json.dumps(result,ensure_ascii=False,indent=2))
