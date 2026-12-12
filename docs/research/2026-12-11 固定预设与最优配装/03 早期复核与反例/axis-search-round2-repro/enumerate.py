"""Bounded all-speed WAR experiment. Needs the archived domain & XIVGear vendor bundle."""
from pathlib import Path
import json,itertools,sys,subprocess,os,math,hashlib,time
from collections import Counter, defaultdict
from fractions import Fraction
from zipfile import ZipFile
from tempfile import TemporaryDirectory
import numpy as np
here=Path(__file__).resolve().parent
low=[265,255,265,258,265,343,347,337,358,363,400]
high=[265,258,265,257,268,343,343,336,358,363,400]
keys='CRT DET DHT TEN SKS'.split()
get=lambda o:tuple(o.get(k,0) for k in keys)
def add(a,b):return tuple(x+y for x,y in zip(a,b))
def speedq(s):return (s-420)*130//2780
def gcd(s):return (1000-speedq(s))//4
def build(d):
    states={get(d['baseStats']):(1,())}
    lengths=[]; choices=[]; used=set()
    for slot,i in zip(d['slots'],low):
        ref=slot['candidates'][i]
        assert ref['itemId'] not in used
        used.add(ref['itemId'])
        opts=[c for c in slot['candidates'] if c['itemId']==ref['itemId'] and (slot['name']!='weapon' or c['index']==i)]
        assert all([c['stats'].get(k) for k in ['PDMG','DLY','STR','VIT']]==[ref['stats'].get(k) for k in ['PDMG','DLY','STR','VIT']] for c in opts)
        if slot['name']!='weapon':
            assert all(len(c['melds'])==2 and all(m['grade']==12 for m in c['melds']) for c in opts)
        choices.append(len(opts))
        line={}
        for c in opts:
            spec=get(c['stats'])
            for st,(n,path) in states.items():
                y=add(st,spec)
                line[y]=(n+line.get(y,(0,))[0],path+(c['index'],))
        states=line;lengths.append(len(states)); print(slot['name'],len(states),flush=True)
    assert sum(n for n,p in states.values())==math.prod(choices)==10**10
    raw=np.array(list(states),dtype=np.int64)
    foods=[]
    for f in d['foods']:
        assert not (set(f['bonuses'])-set(keys)-{'VIT'})
        a=raw.copy()
        for j,k in enumerate(keys):
            b=f['bonuses'].get(k)
            if b:a[:,j]+=np.minimum(b['cap'],raw[:,j]*b['numerator']//b['denominator'])
        foods.append(a)
    p=np.vstack(foods)
    ss,ix=np.unique(p[:,4],return_index=True)
    def case(i):
        fi,idx=divmod(int(i),len(raw))
        path=states[tuple(raw[idx])][1]
        return [list(path),d['foods'][fi]['id'],0,True]
    return p,case,[[str(x),*case(i)] for x,i in zip(ss,ix)],dict(slotCounts=choices,distinctPrefixStats=lengths,foods=len(foods),combinations=math.prod(choices)*len(foods),panelFoodPairs=len(p),uniqueSpeeds=len(ss),qCount=len(set(speedq(x) for x in ss)),gcdCount=len(set(gcd(x) for x in ss)))

den=125*4*10**12//5
def grouped(rows,mode):
    groups=Counter()
    for r in rows:
        if not r['selected']:continue
        a,b=r['critBonusPermille'],r['directBonusPermille']
        assert a==b and a in (0,200) and r['forceCrit']==r['forceDhit']
        m=r['milliDamageMultiplier']
        if mode=='self':
            m=1100 if 'Surging Tempest' in r['buffs'] else 1000
            a=0
        assert m%5==0
        groups[r['potency'],r['auto'],r['forceCrit'],a]+=m//5
    return groups

def score(sub,groups):
    c,d,h,t,s=sub.T
    ap=100+190*(6471-440)//440
    qt=200*(c-420)//2780
    dh=550*(h-420)//2780
    ten=1000+112*(t-420)//2780
    det=1000+140*(d-440)//2780
    ss=1000+speedq(s)
    y=np.zeros(len(sub),dtype=np.int64)
    bound=0
    for (p,auto,f,a),m in groups.items():
        cc=(1400+qt)*(1000+(400+qt)*a//1000) if f else 10**6+np.minimum(1000,50+qt+a)*(400+qt)
        hd=5000+a*5//4 if f else 4000+np.minimum(1000,dh+a)
        base=(p*ap//100)*(det+f*(140*(h-420)//2780))//1000*ten//1000*(228 if auto else 204)//100
        if auto:base=base*ss//1000
        base=base+(p<100)
        bound+=int(base.max())*int(cc.max())*int(np.max(hd))*m
        assert bound<2**63 and np.min(base)>0
        y+=base*cc*hd*m
    return y
def test(repo,root):
    d=json.loads((root/'domain/domain.json').read_bytes())
    start=time.monotonic()
    p,case,cases,info=build(d)
    dt=[time.monotonic()-start]
    profile={}
    def sim(items):
        (root/'cases.json').write_text(json.dumps(items))
        run=subprocess.run(['node','--import',(here/'loader.mjs').as_uri(),here/'war.mjs',repo,root,root/'out.json'],env=dict(os.environ,PACKAGES=str(next((root/'up').glob('gear-planner-*/packages')))),capture_output=True,text=True)
        if run.returncode:raise RuntimeError(run.stderr[-2500:])
        warnings=[ln for ln in run.stderr.splitlines() if ln and not ln.split()[0] in [v[0] for v in items] and not ln.startswith(('(node:', '(Use '))]
        if warnings:print('warnings: ',len(warnings),warnings[:3])
        return json.loads((root/'out.json').read_bytes()),warnings
    output,warnings=sim(cases+[['L',low,49239,0,True],['H',high,49239,0,True]])
    dt.append(time.monotonic()-start-sum(dt))
    def record(item):
        st=item['stats']; rows=item['rows']
        g=gcd(st['SKS'])
        assert st['PDMG']==158 and st['STR']==6471 and st['DLY']==3360
        assert item['gcd']==g/100
        sig=[{k:v for k,v in r.items() if k!='direct'} for r in rows]
        if g not in profile:profile[g]=sig
        assert profile[g]==sig
        num=int(score(np.array([get(st)],dtype=np.int64),grouped(rows,'full'))[0])
        naive=sum(r['direct'] for r in rows if r['selected'])/125
        assert abs(num/den-naive)<1e-7
        return num,abs(num/den-naive)
    errors=[]
    for label,run in output.items():
        if label.isdecimal():assert int(label)==run['stats']['SKS']
        errors.append(record(run)[1])
    gvec=gcd(p[:,4])
    winners=[]
    check=[]
    for g,sig in sorted(profile.items(),reverse=True):
        ix=np.flatnonzero(gvec==g)
        entry=dict(gcd=g/100,rows=len(sig),hits=sum(r['selected'] for r in sig),panels=len(ix))
        for mode in ['full','self']:
            groups=grouped(sig,mode)
            y=score(p[ix],groups)
            i=int(ix[np.argmax(y)])
            v=int(y.max())
            label=str(g)+'_'+mode
            check.append([label,*case(i)])
            entry[mode]=dict(expected=float(v/den),exact=str(Fraction(v,den)),stats=dict(zip(keys,p[i].tolist())),food=case(i)[1],indices=case(i)[0],groups=len(groups))
        winners.append(entry)
    dt.append(time.monotonic()-start-sum(dt))
    finalist,extra=sim(check)
    for label,run in finalist.items():
        num,err=record(run)
        errors.append(err)
        g,mode=label.split('_')
        item=next(e[mode] for e in winners if e['gcd']==int(g)/100)
        assert get(run['stats'])==get(item['stats'])
        if mode=='full':assert Fraction(num,den)==Fraction(item['exact'])
    dt.append(time.monotonic()-start-sum(dt))
    x,z=output['L'],output['H']
    assert x['fixedDefaultPerSecond']==z['fixedDefaultPerSecond']
    assert len(x['rows'])==len(z['rows'])
    diff=Counter()
    for a,b in zip(x['rows'],z['rows']):
        if a['selected']:
            assert (a['direct']!=b['direct'])==a['auto']
            diff[(tuple(a['buffs']),a['direct'],b['direct'])]+=1
    aa=dict(before=x['stats'],after=z['stats'],old=x['fixedDefaultPerSecond'],low=record(x)[0]/den,high=record(z)[0]/den,events=[dict(buffs=k[0],before=k[1],after=k[2],count=n) for k,n in diff.items()])
    print(info,aa,dt)
    for w in winners:print(w['gcd'],w['panels'],w['full']['expected'],w['self']['expected'])
    print('winner',max(winners,key=lambda e:e['full']['expected']))
    return dict(domain=info,profilerRuns=len(cases),maxDpsFloatAbsError=max(errors),warnings=warnings+extra,aa=aa,byGcd=winners)
if __name__=='__main__':
    if not __debug__:raise RuntimeError('Disable -O')
    repo=Path(sys.argv[1]).resolve()
    path=Path(sys.argv[2]) if len(sys.argv)>2 else repo/'docs/research/战士2.47完整装备池复核包.zip'
    assert hashlib.sha256(path.read_bytes()).hexdigest()=='b6e29c3057b477eff447d98a1a1ceff110e36ffd8f89f1b84c87fcff1029f636'
    with TemporaryDirectory() as tmp:
        root=Path(tmp)
        with ZipFile(path) as z:z.extractall(root)
        with ZipFile(root/'axis/vendor/xivgear-3515071.zip') as z:z.extractall(root/'up')
        result=test(repo,root)
        Path('war-results.json').write_text(json.dumps(result,indent=2,ensure_ascii=False),encoding='utf8')
