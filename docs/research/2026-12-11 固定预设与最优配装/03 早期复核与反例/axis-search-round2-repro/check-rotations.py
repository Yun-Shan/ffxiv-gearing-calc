"""Rebuild the healer template cross product on 20 explicit, fully melded level-100 sets.
Usage: python -B check-rotations.py <repo> [<WAR.zip> <roster.zip>]
Needs loader.mjs and rotations.mjs in the same directory as this file.
"""
from collections import Counter, defaultdict
from fractions import Fraction as Q
from pathlib import Path
from tempfile import TemporaryDirectory
from zipfile import ZipFile
from io import BytesIO
import os, sys, json, subprocess, hashlib, math

HERE=Path(__file__).resolve().parent

def extract(repo,root):
    zips=[Path(p) for p in sys.argv[2:]] or [repo/'docs/research'/name for name in
                    ['战士2.47完整装备池复核包.zip','全职业同轴配装复核包.zip']]
    for p,digest in zip(zips,['b6e29c3057b477eff447d98a1a1ceff110e36ffd8f89f1b84c87fcff1029f636',
                            'a6171e2585fff920d4b3acb501cb5ad0ab7ce071cf7d2345a379b1b1246e5629'],strict=True):
        if hashlib.sha256(p.read_bytes()).hexdigest()!=digest: raise ValueError(p)
    with ZipFile(zips[0]) as z,ZipFile(BytesIO(z.read('axis/vendor/xivgear-3515071.zip'))) as game:
        game.extractall(root)
    with ZipFile(zips[1]) as z:
        (root/'sets.json').write_bytes(z.read('axis-universal/roster/gear/sets.json'))
    packages=root/'gear-planner-3515071d29985aae7e8fbd9ae795d546d72a2ef5/packages'
    subprocess.run(['node','--import',(HERE/'loader.mjs').as_uri(),str(HERE/'rotations.mjs'),str(repo),str(root),str(root/'rows.json')],
                    env=dict(os.environ,PACKAGES=str(packages)),stdout=subprocess.PIPE,check=True)
    return json.loads((root/'rows.json').read_text(),parse_float=Q)

# Single target, party bonus 0, no AA, no auto-crit or auto-DH, healer caster hits only.
def hit(s,row,dot):
    p=row['dot']['p'] if dot else row['p']
    assert isinstance(p,int) and p>0
    weapon=s['MDMG']+440*115//1000
    ap=100+237*(s['MND']-440)//440
    det=1000+140*(s['DET']-440)//2780
    damage=(p*weapon//100)*(ap*det//1000)//100
    if dot: damage=damage*(1000+130*(s['SPS']-420)//2780)//1000
    damage=damage*130//100+int(p<100)
    tier=200*(s['CRT']-420)//2780
    chance=Q(50+tier,1000)+row['alpha']
    dh=Q(550*(s['DHT']-420)//2780,1000)+row['beta']
    assert 0<=chance<=1 and 0<=dh<=1
    return damage*row['m']*(1+chance*Q(400+tier,1000))*(1+dh/4)

def project(rows,t,round_direct):
    us=lambda x:math.floor(x*1000000+Q(1,2))
    streams=defaultdict(list)
    for r in rows:
        if r['p']>0 and (0<=us(r['land'])<t*1000000 if round_direct else 0<=r['land']<t):yield r,False
        if r['dot']:streams[r['dot']['id']].append(r)
    for apps in streams.values():
        apps.sort(key=lambda r:(r['land'],r['i']))
        for i,a in enumerate(apps):
            start=us(a['land'])
            end=min(t*1000000,us(a['land']+a['dot']['dur']))
            if i+1<len(apps):end=min(end,us(apps[i+1]['land']))
            for _ in range(max(0,-(-start//3000000)*3000000),end,3000000):yield a,True

def evaluate(cases):
    summary=[]
    for job,t in [('WHM',125),('SCH',125),('AST',125),('SGE',125),('SGE',135)]:
        pool=[c for c in cases if c['jobId']==job and c['seconds']==t]
        assert len(pool)==20
        table={}; details={}; checks=0;delta=0; changed=[]
        for c in pool:
            n=c['n']; s=c['s']; table[n]={}
            for r in c['rotations']:
                total=Q();count=Counter()
                events=list(project(r['rows'],t,False))
                if events!=list(project(r['rows'],t,True)):changed.append([n,r['label']])
                for a,dot in events:
                    q=hit(s,a,dot)
                    delta=max(delta,abs(q-(a['dot']['unit'] if dot else a['direct'])))
                    checks+=1
                    total+=q
                    count[f"{a['name']} {'dot' if dot else 'direct'} crit+{a['alpha']}"]+=1
                k=r['label']
                table[n][k]=total/t
                if (job,t,n,k) in [(j,d,b,a) for j,d,bs,ls in [
                  ('SCH',125,[0,8],['Delay dot to 6s','Delay dot to 8s','Redot at 28s']),
                  ('SGE',125,[1,9],['DoT clip 2s','Normal DoT']),
                  ('SGE',135,[0],['DoT clip 8s','Normal DoT'])] for b in bs for a in ls]:
                    assert not c['warnings'] and [n,k] not in changed
                    details.setdefault(n,dict(stats=s,gears=c['gears'],gcd=float(c['gcd']),rotations={}))['rotations'][k]=dict(
                        source_time=float(r['sourceTime']),source_dps=float(r['sourceDps']),
                        exact=str(total/t),dps=float(total/t),counts=count,
                        last_direct_land=float(max(a['land'] for a in r['rows'] if a['p']>0)))
        assert delta<Q(1,10**7)
        best=lambda n:max(table[n].values())
        best_labels=lambda n:sorted(k for k,v in table[n].items() if v==best(n))
        seed=pool[0]['native']
        choose=lambda allowed,label=None:max(allowed,key=lambda n:table[n][label] if label else best(n))
        clean=[c['n'] for c in pool if not c['warnings']]
        fixed={l:[i for i in table if table[i][l]==max(res[l] for res in table.values())] for l in best_labels(0)}
        if job=='SCH':
            assert fixed=={'Delay dot to 6s':[0],'Delay dot to 8s':[0]}
            assert choose(table)==choose(clean)==8 and best_labels(8)==['Redot at 28s']
            assert sum(best(n)==best(8) for n in table)==1
        if job=='SGE' and t==125: assert choose(table,seed)==9 and choose(table)==1
        if job=='SGE' and t==135: assert seed not in best_labels(0)
        summary.append(dict(job=job,seconds=t,note='n counts DHT XII replaced by SPS XII, SPS=828+54n, DHT=1608-54n',
              samples=len(table),templates=len(table[0]),pairs=sum(map(len,table.values())),hits=checks,max_hit_error=float(delta),
              microsecond_rounding_changes=changed,native_seed=seed,native_suboptimal_n=[c['n'] for c in pool if c['native'] not in best_labels(c['n'])],
              n_best_for_each_best_seed_template=fixed,n_winner_locked=choose(table,seed),n_winner_joint=choose(table),
              n_winner_joint_warning_free=choose(clean) if clean else None,warning_free_n=clean,
              warnings={c['n']:c['warnings'] for c in pool if c['warnings']},witness=details,
              by_set=[dict(n=n,native=pool[n]['native'],best_templates=best_labels(n),locked_dps=float(row[seed]),
                      native_rescored=float(row[pool[n]['native']]),joint_dps=float(best(n))) for n,row in table.items()]))
    return summary

if __name__=='__main__':
    if not __debug__:raise RuntimeError('Run without -O')
    repo=Path(sys.argv[1] if len(sys.argv)>1 else '.').resolve()
    with TemporaryDirectory() as d:
        print(json.dumps(evaluate(extract(repo,Path(d))),indent=2,ensure_ascii=False))
