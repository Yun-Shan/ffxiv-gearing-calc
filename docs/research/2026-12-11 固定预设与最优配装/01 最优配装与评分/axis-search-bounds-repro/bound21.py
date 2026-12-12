"""Fixed-axis certified upper bounds on 21 small archived domains.
python3 -B bound21.py /path/to/roster.zip [output.json]
Accepts the known archive or its extraction root. Only use a trusted extraction.
"""
from pathlib import Path
from fractions import Fraction as F
from math import gcd,lcm
from collections import defaultdict,Counter
from hashlib import sha256
from tempfile import TemporaryDirectory
from zipfile import ZipFile
import sys,json,runpy

if not __debug__: raise RuntimeError("Please enable assertions")
src=Path(sys.argv[1])
tmp=TemporaryDirectory()
wd=Path(tmp.name)
if src.is_dir(): wd=src
else:
    assert sha256(src.read_bytes()).hexdigest()=='a6171e2585fff920d4b3acb501cb5ad0ab7ce071cf7d2345a379b1b1246e5629'
    with ZipFile(src) as z:
        z.extractall(wd)
root=wd/'axis-universal/roster'
api=runpy.run_path(str(root/'review/review-replays.py'))
load=lambda f:api['load'](root/'gear'/(f+'.json'))
q=api['q']
jobs={j['jobId']:j for f in ['replays','slices','shell-scored'] for j in load(f)['job'] if j.get('candidates')}
jobs['MNK']=load('mnk-frozen')
assert len(jobs)==21

def solve(j):
    obj=jobs[j]
    T=obj.get('seconds',125)
    rows=obj['candidates'][0]['rows']
    events=api['parse_events'](rows) if T==125 else [(r,'direct',None) for r in rows if r['potency'] and 0<=r['land']<T]
    schema=api['gear'][j]['jobSchema']
    cand={c['attr']:c['stats'] for c in obj['candidates']}
    caster=schema['role'] in ('int','healer')
    groups=defaultdict(Counter)
    for r,ch,time in events:
        aa=r['attackType']=='Auto-attack'
        dot=ch=='dot'
        scale=tuple(sorted(r.get('scalings',[]))) if not dot else ()
        assert set(scale)<=api['ALT']
        sp='SKS' if aa or 'Add Skill Speed Multiplier' in scale or (dot and r['attackType']=='Weaponskill') else ('SPS' if dot else '-')
        p=q(r['dot']['potency'] if dot else r['potency'])
        e=r['effect']
        k=(aa,scale,sp,bool(r['crit'] and not dot),bool(r['dhit'] and not dot),q(e['alpha']),q(e['beta']))
        assert p>0 and q(e['m'])>0
        groups[k][p]+=q(e['m'])
    def fields(k,s):
        aa,scale,sp,C,H,a,b=k
        main='STR' if aa and caster else schema['mainStat']
        mod=schema['statModifiers'][main]
        stat=s[main]
        jobap=190 if schema['role']=='tank' else 237
        if any(z in scale for z in ['Automaton Queen Dexterity Scaling','Living Shadow Strength Scaling']):
            stat=stat-440*mod//100-api['RACE'][main]+440+2*int('Living Shadow Strength Scaling' in scale)
            jobap=237
        ap=100+jobap*(stat-440)//440
        wd=(100 if 'Pet Action Weapon Damage' in scale else mod)*440//1000
        wd+=s['PDMG'] if aa else max(s['PDMG'],s['MDMG'])
        if aa: wd=wd*s['DLY']//3000
        ten=F(1000+112*(s.get('TEN',420)-420)//2780,1000)
        det=F(1000+140*(s['DET']-440)//2780+H*(140*(s['DHT']-420)//2780),1000)
        speed=F(1000+130*(s.get(sp,420)-420)//2780,1000)
        trait=q(1 if aa else schema.get('traitDamageMultiplier',1))
        if caster and not aa:
            first=F(wd,100)
            factors=[F(ap*det//1,100),ten,speed,trait]
        else:
            first=F(ap,100)
            factors=[det,ten,F(wd,100),speed,trait]
        assert all(x>=1 for x in [first,*factors])
        return first,factors
    def critdh(k,s):
        aa,scale,sp,C,H,a,b=k
        t=200*(s['CRT']-420)//2780
        c=F(1400+t,1000);dh=550*(s['DHT']-420)//2780
        cf=c*F(1000+((400+t)*a//1),1000) if C else 1+(c-1)*min(1,max(0,F(t+50,1000)+a))
        hf=F(1000+(250*b//1),800) if H else 1+F(1,4)*min(1,max(0,F(dh,1000)+b))
        assert cf>=0 and hf>=0
        return cf*hf
    # For this finite test every panel has the same main stat, WD and DLY.
    # The first floor can therefore be precomputed exactly in the template.
    packed={}
    for k,line in groups.items():
        firsts={fields(k,s)[0] for s in cand.values()}
        assert len(firsts)==1
        f=next(iter(firsts))
        den=lcm(*(w.denominator for w in line.values()))
        step=F(gcd(*(int(w*den) for w in line.values())),den)
        low=sum(w for p,w in line.items() if p<100)
        raw=sum(w*p for p,w in line.items())
        rounded=sum(w*(p*f//1) for p,w in line.items())
        packed[k]=raw,rounded,step,low
    def upper(s,level):
        ans=F()
        for k,(raw,rounded,step,low) in packed.items():
            first,factors=fields(k,s)
            val=raw*first if level==0 else rounded
            for factor in factors:
                val*=factor
                if level==2: val=(val//step)*step
            ans+=(val+low)*critdh(k,s)
        return ans/T
    def exact(s):
        return sum(api['damage'](j,schema,s,r,ch) for r,ch,_ in events)/T
    traces=[]
    bounds=[{name:upper(s,lev) for name,s in cand.items()} for lev in range(3)]
    for lev,ub in enumerate(bounds):
        ordered=sorted(cand,key=lambda k:(-ub[k],k))
        inc=F(-1); inspected={}; winners=[]
        for key in ordered:
            if ub[key]<inc: break # retain all ties
            val=inspected[key]=exact(cand[key])
            if val>inc: inc,winners=val,[key]
            elif val==inc:winners.append(key)
        traces.append(dict(order=ordered,inspected=list(inspected),winners=sorted(winners),best=str(inc)))
    # The following exhaustive checks are offline validation only.
    allscores={name:exact(s) for name,s in cand.items()}
    for name,value in allscores.items():
        assert bounds[0][name]>=bounds[1][name]>=bounds[2][name]>=value>0
    return dict(job=j,seconds=T,events=len(events),exact_terms=sum(map(len,groups.values())),combined_terms=len(packed),
        searches=traces,scores={n:str(v) for n,v in allscores.items()},
        upper=[{n:str(v) for n,v in line.items()} for line in bounds])

results=[solve(j) for j in sorted(jobs)]
oracle={j['job']:j for j in load('exact-dps-oracle')['jobs']}
for r in results:
    o=oracle[r['job']]
    assert r['scores']==o['scores']
    assert all(s['winners']==sorted(o['winners']) and F(s['best'])==max(map(F,o['scores'].values())) for s in r['searches'])
    print(r['job'],r['exact_terms'],r['combined_terms'],*[len(t['inspected']) for t in r['searches']])
def summarize(rs):
    out=dict(jobs=len(rs),n=sum(len(r['scores']) for r in rs),events=sum(r['events'] for r in rs),exact_terms=sum(r['exact_terms'] for r in rs),combined_terms=sum(r['combined_terms'] for r in rs),levels=[])
    for lev in range(3):
        errors=[(F(r['upper'][lev][k])-F(v),F(v),r['job'],k) for r in rs for k,v in r['scores'].items()]
        calls={r['job']:len(r['searches'][lev]['inspected']) for r in rs}
        total=sum(calls.values())
        out['levels'].append(dict(inspected=total,pruned=out['n']-total,maximum=max(calls.values()),more_than_one={j:n for j,n in calls.items() if n>1},first_wrong=[r['job'] for r in rs if r['searches'][lev]['order'][0] not in r['searches'][lev]['winners']],
           avg_gap_dps=float(sum(x[0] for x in errors)/len(errors)),max_gap_dps=float(max(errors)[0]),worst=max(errors)[2:],mean_gap_ppm=float(sum(x[0]/x[1] for x in errors)*10**6/len(errors)),max_gap_ppm=float(max(x[0]/x[1] for x in errors)*10**6)))
    return out
report=dict(all=summarize(results),long=summarize([r for r in results if r['seconds']==125]),short=summarize([r for r in results if r['seconds']==8]),per_job=results)
print(json.dumps(report['all'],indent=2))
Path(sys.argv[2] if len(sys.argv)>2 else 'bound21.json').write_text(json.dumps(report,indent=2)+'\n')
tmp.cleanup()
