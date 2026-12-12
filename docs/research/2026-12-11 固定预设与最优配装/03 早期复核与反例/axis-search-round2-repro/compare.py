"""Exhaustive gear meld x template search over two fixed sets, two tick-phase models.
Runs the 20-set regression as a separate check using check-rotations.py.
"""
from importlib import import_module
base=import_module('check-rotations')
from pathlib import Path
from tempfile import TemporaryDirectory
from fractions import Fraction as Q
from collections import Counter,defaultdict
from math import floor,prod
import os,subprocess,json,sys
here=Path(__file__).resolve().parent
K='CRT DET DHT SPS'.split()
def state(s):return tuple(s[k] for k in K)
def expand(d):
    states={state(d['base']):()}
    for slot in d['slots']:
        nxt={}
        for opt in slot:
            for y,path in states.items():
                st=tuple(x+z for x,z in zip(y,opt['delta']))
                nxt[st]=(*path,opt['gear'])
        states=nxt
    bys=defaultdict(dict)
    for s,gear in states.items():bys[s[-1]][s]=gear
    return bys
us=lambda x:floor(x*10**6+Q(1,2))
PER=3000000
def project(rows,sec,mean):
    w=Counter()
    def add(r,dot,n):
        a,b,m=int(r['alpha']*1000),int(r['beta']*1000),int(r['m']*1000)
        assert (a,b,m)==tuple(r[k]*1000 for k in ('alpha','beta','m'))
        w[dot,r['dot']['p'] if dot else r['p'],a,b]+=m*n
    streams=defaultdict(list)
    for r in rows:
        if r['p'] and 0<=us(r['land'])<sec*10**6:add(r,False,PER)
        if r['dot']:streams[r['dot']['id']].append(r)
    for arr in streams.values():
        arr.sort(key=lambda r:(r['land'],r['i']))
        for i,a in enumerate(arr):
            begin=max(0,us(a['land']))
            end=min(sec*10**6,us(a['land']+a['dot']['dur']))
            if i+1<len(arr):end=min(end,us(arr[i+1]['land']))
            if end>begin:add(a,True,end-begin if mean else ((-begin)//PER-(-end)//PER)*PER)
    return +w
def units(s,keys):
    w=s['MDMG']+50
    ap=100+237*(s['MND']-440)//440
    det=1000+140*(s['DET']-440)//2780
    t=200*(s['CRT']-420)//2780
    h=550*(s['DHT']-420)//2780
    vals={}
    for k in keys:
        dot,p,a,b=k
        x=(p*w//100)*(ap*det//1000)//100
        if dot:x=x*(1000+130*(s['SPS']-420)//2780)//1000
        assert t+50+a<=1000 and h+b<=1000
        vals[k]=(x*130//100+int(p<100))*(10**6+(50+t+a)*(400+t))*(4000+h+b)
    return vals

def solve(d,pool,by,j,sec,mean):
    den=sec*4*10**12*PER
    candidates=[]; ally_candidates=[];windows={}
    choices={}
    cuts=Counter(); checks=[]
    for r in pool:
        v=r['s']['SPS'];assert state(r['s']) in by[v]
        rots={rt['label']:project(rt['rows'],sec,mean) for rt in r['rotations']}
        assert len(rots)==len(r['rotations'])
        union=set().union(*rots.values())
        f={tuple(sorted(vv.items())):k for k,vv in rots.items()}
        unique=list(f.values())
        remaining=[k for k in unique if not any(rots[k]<rots[k2] for k2 in unique)]
        cuts.update(original=len(rots),distinct=len(unique),undominated=len(remaining),kernels=len(union))
        flag=not r['warnings']
        # Synthetic ally scenario. In this pinned level 100 SCH sim both
        # default buff application delay and animation lock are 0.6 seconds.
        # 70k base, crit 1.6, non-guaranteed hit, 0 DH, no other external buffs.
        # Extra expected credit with 10 percentage points of crit = 4200.
        ally=(j=='SCH' and not mean)
        if ally:
            windows[v]={rt['label']:[us(ev['land']) for ev in rt['rows'] if ev['name']=='Chain Strategem'] for rt in r['rotations']}
            shift={k:int(any(a<=25450000<a+20000000 for a in stamps))*4200*(den//sec) for k,stamps in windows[v].items()}

        # Verify the compressed evaluation against every native template's ungrouped rows.
        if not mean:
            u=units(r['s'],union)
            for rt in r['rotations']:
                y=sum(u[k]*m for k,m in rots[rt['label']].items())
                ref=sum(base.hit(r['s'],a,dot) for a,dot in base.project(rt['rows'],sec,True))
                assert Q(y,den)==ref/sec
        def calc(st):
            panel=d['base']|dict(zip(K,st))
            z=units(panel,union)
            val={label:sum(z[k]*m for k,m in rots[label].items()) for label in rots}
            assert max(val[k] for k in remaining)==max(val.values())
            return val
        for st in by[v]:
            res=calc(st)
            choices[st]=res
            for k,n in res.items():
                candidates.append((n,st,k,flag))
                if ally:ally_candidates.append((n+shift[k],st,k,flag))
    assert len({c['s']['SPS'] for c in pool})==len(by)==len(pool)
    seed=next(c['native'] for c in pool if c['s']['SPS']==828)
    def report(best):
        n,st,k,flag=best
        return dict(template=k,stats=dict(zip(K,st)),warningFreeSpeed=flag,exact=str(Q(n,den)),dps=n/den,
             bestForSameStats=sorted(kk for kk,score in choices[st].items() if score==max(choices[st].values())))
    overall=max(candidates)
    clean=max(x for x in candidates if x[-1])
    locked=max(x for x in candidates if x[2]==seed)
    fixed=[]
    for label in choices[overall[1]]:
        best=max(x for x in candidates if x[2]==label)
        if best[0]<overall[0] and best[0]==max(choices[best[1]].values()) and best[3]:fixed.append(report(best))
    sumry=dict(job=j,seconds=sec,ticks='uniform' if mean else 'phase0',physical=prod(map(len,d['slots'])),panels=len(choices),
        speeds=len(pool),templates=len(pool[0]['rotations']),pairs=len(candidates),cleanSpeeds=sum(not r['warnings'] for r in pool),
        profiles=cuts,seed=seed,locked=report(locked),best=report(overall),bestOnWarningFreeSpeeds=report(clean),
        suboptimalFixedPoints=fixed,winnerGear=by[overall[1][-1]][overall[1]])
    if ally_candidates:
        z=max(ally_candidates)
        assert z[-1] and z[1][-1]==828 and overall[1][-1]==1260
        def describe(pair):
            val,stat,label,free=pair
            ts=windows[stat[-1]][label]
            extra=4200 if any(a<=25450000<a+20000000 for a in ts) else 0
            return dict(stats=dict(zip(K,stat)),strategy=label,noWarning=free,personal=choices[stat][label]/den,
                        chain_us=ts,credited=extra/sec,rdps=(choices[stat][label]+extra*(den//sec))/den)
        sumry['synthetic_ally']={'snapshot_us':25450000,'base':70000,'critBuff':0.10,'critMultiplier':1.6,
            'DPS_pick':describe(overall),'rDPS_pick':describe(z),'winnerGear':by[z[1][-1]][z[1]]}
    print(j,sec,mean,cuts,seed,report(locked),report(overall),report(clean),len(fixed),flush=True)
    return sumry
if __name__=='__main__':
    assert __debug__
    repo=Path(sys.argv[1]).resolve()
    with TemporaryDirectory() as tmp:
        root=Path(tmp)
        from contextlib import redirect_stdout
        original=base.extract(repo,root)
        res=base.evaluate(original)
        Path('rotation-results.json').write_text(json.dumps(res,indent=2,ensure_ascii=False)+'\n',encoding='utf-8')
        subprocess.run(['node',here/'melds.mjs',repo,root,root/'slots.json'],check=True)
        data=json.loads((root/'slots.json').read_bytes())
        expanded={j:expand(d) for j,d in data.items() if j in ('SCH','SGE')}
        def run(samples):
            (root/'add.json').write_text(json.dumps(samples))
            subprocess.run(['node','--import',(here/'loader.mjs').as_uri(),here/'rotations.mjs',repo,root,root/'ext.json',root/'add.json'],
                env=dict(os.environ,PACKAGES=str(next(root.glob('gear-planner-*/packages')))),stdout=subprocess.DEVNULL,check=True)
            return json.loads((root/'ext.json').read_bytes(),parse_float=Q)
        scenarios=[('SCH',125),('SGE',125),('SGE',135)]
        args={j+'-'+str(t):[next(iter(bucket.values())) for sps,bucket in expanded[j].items()] for j,t in scenarios}
        rows=run(args)
        results=[]
        for j,t in scenarios:
            pool=[r for r in rows if r['jobId']==j and r['seconds']==t]
            for mean in [False,True]:results.append(solve(data[j],pool,expanded[j],j,t,mean))
        checks=run({j+'-'+str(t):[r['winnerGear'] for r in results if r['job']==j and r['seconds']==t] for j,t in scenarios})
        for r,test in zip(results,checks,strict=True):
            assert r['job']==test['jobId'] and r['seconds']==test['seconds'] and state(r['best']['stats'])==state(test['s'])
            t=r['seconds']
            k=r['best']['template']
            rt=next(rr for rr in test['rotations'] if rr['label']==k)
            w=project(rt['rows'],t,r['ticks']=='uniform')
            u=units(test['s'],w)
            assert Q(sum(u[key]*v for key,v in w.items()),t*4*10**12*PER)==Q(r['best']['exact'])
            for a,dot in base.project(rt['rows'],t,True):assert abs(base.hit(test['s'],a,dot)-(a['dot']['unit'] if dot else a['direct']))<Q(1,10**7)
        extra=results[0]['synthetic_ally']
        r=run({'SCH-125':[extra['winnerGear']]})[0]
        ref=extra['rDPS_pick']
        rt=next(rt for rt in r['rotations'] if rt['label']==ref['strategy'])
        assert ref['chain_us']==[us(ev['land']) for ev in rt['rows'] if ev['name']=='Chain Strategem']
        assert ref['personal']==float(sum(base.hit(r['s'],a,dot) for a,dot in base.project(rt['rows'],125,True))/125)
        Path('meld-results.json').write_text(json.dumps(results,ensure_ascii=False,indent=2)+'\n',encoding='utf-8')
