"""Exact relative scores for the archived response functions, with one predetermined template per job."""
from collections import Counter, defaultdict
import runpy, json, sys, math
from fractions import Fraction as F
from pathlib import Path
wd=Path(sys.argv[1])/'axis-universal/roster'
ref=runpy.run_path(str(wd/'review/review-replays.py'))
load=lambda f:ref['load'](wd/'gear'/(f+'.json'))
q=ref['q']
jobs={j['jobId']:j for f in ['replays','slices','shell-scored'] for j in load(f)['job'] if j.get('candidates')}
jobs['MNK']=load('mnk-frozen')
assert len(jobs)==21
def compile_one(j):
    obj=jobs[j]; c=obj['candidates'][0]
    T=obj.get('seconds',125)
    events=ref['parse_events'](c['rows']) if T==125 else [(r,'direct',None) for r in c['rows'] if r['potency'] and 0<=r['land']<T]
    schema=ref['gear'][j]['jobSchema']
    w=Counter()
    for r,ch,time in events:
        dot=ch=='dot'
        aa=r['attackType']=='Auto-attack'
        scale=tuple(sorted(r.get('scalings',[]))) if not dot else ()
        sp='SKS' if aa or 'Add Skill Speed Multiplier' in scale or (dot and r['attackType']=='Weaponskill') else ('SPS' if dot else '-')
        p=q(r['dot']['potency'] if dot else r['potency'])
        e=r['effect']
        h=bool(r['dhit'] and not dot)
        base=(p,aa,h,scale,sp)
        outer=(bool(r['crit'] and not dot),h,q(e['alpha']),q(e['beta']))
        w[base,outer]+=q(e['m'])
    bases={k for k,o in w}
    outer={o for k,o in w}
    # Independently implement the integer base and marginal multipliers.
    def bval(k,s):
        p,aa,h,scale,sp=k
        caster=schema['role'] in ('int','healer')
        main='STR' if aa and caster else schema['mainStat']
        attr=s[main];mod=schema['statModifiers'][main]
        jobap=190 if schema['role']=='tank' else 237
        if any(z in scale for z in ['Automaton Queen Dexterity Scaling','Living Shadow Strength Scaling']):
            attr=attr-440*mod//100-ref['RACE'][main]+440+2*int('Living Shadow Strength Scaling' in scale)
            jobap=237
        assert set(scale)<=ref['ALT']
        ap=100+jobap*(attr-440)//440
        wd=(100 if 'Pet Action Weapon Damage' in scale else mod)*440//1000
        wd+=s['PDMG'] if aa else max(s['PDMG'],s['MDMG'])
        if aa:wd=wd*s['DLY']//3000
        ten=1000+112*(s.get('TEN',420)-420)//2780
        det=1000+140*(s['DET']-440)//2780+h*(140*(s['DHT']-420)//2780)
        if caster and not aa:y=(ap*det//1000)*(p*wd//100)//100*ten//1000
        else:y=p*ap//100*det//1000*ten//1000*wd//100
        y=y*(1000+130*(s.get(sp,420)-420)//2780)//1000
        return max(1, y*q(1 if aa else schema.get('traitDamageMultiplier',1))//1+int(p<100))
    def mult(o,s):
        C,H,a,b=o
        t=200*(s['CRT']-420)//2780
        c=F(1400+t,1000)
        dh=550*(s['DHT']-420)//2780
        cf=c*F(1000+((400+t)*a//1),1000) if C else 1+(c-1)*min(1,max(0,F(t+50,1000)+a))
        hf=F(1000+(250*b//1),800) if H else 1+F(1,4)*min(1,max(0,F(dh,1000)+b))
        return cf*hf
    def score(s):
        b={k:bval(k,s) for k in bases}
        z=Counter()
        for (k,o),weight in w.items():z[o]+=weight*b[k]
        return sum(v*mult(o,s) for o,v in z.items())
    values={c['attr']:score(c['stats']) for c in obj['candidates']}
    return dict(job=j,seconds=T,gcd=float(c['mainGcd']) if 'mainGcd' in c else None,events=len(events),ticks=sum(ch=='dot' for r,ch,t in events),autos=sum(r['attackType']=='Auto-attack' for r,ch,t in events),bases=len(bases),weights=len(w),outer=len(outer),totals={k:str(v) for k,v in values.items()})
res=[compile_one(j) for j in sorted(jobs)]
oracle={r['job']:r for r in load('exact-dps-oracle')['jobs']}
for row in res:
    recorded=oracle[row['job']]
    v={k:F(x) for k,x in row['totals'].items()}
    assert {k:x/row['seconds'] for k,x in v.items()}=={k:F(x) for k,x in recorded['scores'].items()},row
    assert set(recorded['winners'])=={k for k,x in v.items() if x==max(v.values())}
    print(*list(row.values())[:-1],len(v))
print('Totals',sum(len(r['totals']) for r in res),*[sum(r[k] for r in res) for k in ('events','bases','weights','outer')])
Path('compression.json').write_text(json.dumps(res,indent=2))
