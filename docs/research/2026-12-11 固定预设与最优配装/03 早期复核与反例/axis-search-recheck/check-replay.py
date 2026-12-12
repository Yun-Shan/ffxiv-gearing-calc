"""Run the pinned XIVGear WAR sim offline and check a 900-second extension on the same 750–795 pool."""
from pathlib import Path
import hashlib,sys,json,subprocess,os,shutil,tempfile,math,re,time
from collections import Counter
from fractions import Fraction as Q
from zipfile import ZipFile
from recheck import checkzip, WAR, read, save, run, py, scorer, loadrow, materialize
HERE=Path(__file__).resolve().parent

def solve(root,events):
    a=read(root/'axis/axis.json')
    recs=events['long_A']['rows']
    a['rows']=[{k:v for k,v in r.items() if k!='direct'} for r in recs]
    a['contract'].update(durationSeconds=900,landingWindow='[0,900)')
    a['rowCount']=len(recs)
    a['scoredCount']=sum(r['selected'] for r in recs)
    groups=Counter(tuple((k,r[k]) for k in a['groups'][0] if k!='count') for r in recs if r['selected'])
    a['groups']=[dict(k,count=n) for k,n in groups.items()]
    a['groupCount']=len(groups)
    save(root/'axis/axis.json',a)
    sc=scorer(root)
    d=read(root/'domain/domain.json')
    A=events['long_A']['stats']
    B=events['long_B']['stats']
    va,vb=sc.score(A)/900,sc.score(B)/900
    assert va>vb and math.isclose(float(va),27403.692944881266,rel_tol=1e-12)
    save(root/'bounds/proposal-score.json',{'dps':str(vb),'total':str(vb*900)})
    def replace(file,old,new):
        p=root/file
        body=p.read_text(encoding='utf8')
        assert old in body
        p.write_text(body.replace(old,new),encoding='utf8')
    replace('review/finish.py','den=125*','den=900*')
    replace('review/polybound.py','* 1000 * 125','* 1000 * 900')
    py(root,'review/regions.py')
    py(root,'review/finish.py')
    py(root,'review/count_review.py')
    fin=read(root/'review/finished.json')
    counted=read(root/'review/counts-reviewed.json')
    assert Q(fin['lower'])==vb and Q(fin['highestRejectedTerminalDps'])<vb
    assert sorted(Q(x['exact']) for x in fin['shortlisted'] if Q(x['exact'])>=vb)==[vb,va]
    assert counted['bestPanelGearWitnesses']['labeled']==372
    result={'duration':900,'minItemLevel':750,'maxItemLevel':795,'top2_bounds':fin,
            'bestPanelGearWitnesses':counted['bestPanelGearWitnesses']}
    # Use real A as the seed, not as proof. The separate bound above used the lower B threshold.
    v=va*900
    bound=int(v)
    save(root/'domain/fullpool-seed.json',{'config':d['config'],'panel':A,
        'exactAxisScore':{'damageNumerator':str(v.numerator),'damageDenominator':str(v.denominator)}})
    for name in ['search/cost.py','review/cost_check.py','search/mip.py','search/project.cpp']:
        replace(name,'3472482',str(bound))
    replace('search/mip.py','4000000000000*125','4000000000000*900')
    replace('search/mip.py','stages.append(dict(block=k,','stages.append(dict(block=k,width=len(block),')
    # Keep aggregate coefficients inside the 32-bit C++ sum. Use UBSan for the projection.
    assert sum(g['potency']*g['milliDamageMultiplier']*g['count'] for g in a['groups'])<2**31
    exe=root/('projection.exe' if os.name=='nt' else 'projection')
    opts=['-fsanitize=undefined','-fno-sanitize-recover=undefined'] if sys.platform.startswith('linux') else []
    run(root,shutil.which('g++') or 'g++','-std=c++20','-O3',*opts,'search/project.cpp','-o',exe)
    start=time.monotonic()
    for script in ['search/cost.py','review/cost_check.py','search/pack.py']:
        py(root,script)
    log=run(root,exe,'search/domain.txt','search/tight.txt',bound)
    py(root,'search/mip.py','--input','tight.txt','--output','tight-result.json')
    m=read(root/'search/tight-result.json')
    st=materialize(d,m['foodId'],[m['selection'][s['name']] for s in d['slots']])
    assert Q(m['total'])==sc.score(st)==v and Q(m['dps'])==va
    assert all(x['gap']==0 and x['dual']==x['block']==x['primal'] for x in m['stages'])
    num=0
    for x in m['stages']:
        num=num*64**x['width']+x['block']
    assert Q(num,4*10**12)+bound==v
    result['seconds_prices_through_reconstruction']=time.monotonic()-start
    result['projection']={k:int(n) for k,n in re.findall(r'(transitions|terminal|shortlisted-projections|peak) (\d+)',log)}
    result['HiGHS']=m
    scores=[sc.score(loadrow(d,line)) for line in (root/'search/tight.txt').read_text().splitlines()]
    assert max(scores)==v
    return result

def check(root,repo,with_solver):
    with ZipFile(root/'axis/vendor/xivgear-3515071.zip') as z:
        z.extractall(root/'up')
    packages=next((root/'up').glob('gear-planner-*/packages'))
    r=subprocess.run(['node','--import',(HERE/'loader.mjs').as_uri(),str(HERE/'replay.mjs'),str(repo),str(root),str(root/'events.json')],
            env=dict(os.environ,PACKAGES=str(packages)),stdout=subprocess.PIPE,text=True)
    r.check_returncode()
    events=read(root/'events.json')
    original=read(root/'axis/axis.json')
    sc=scorer(root)
    output={}
    for label,case in events.items():
        rows=case['rows']
        short=case['duration']==125
        ref=original['rows'] if short else events['long_A']['rows']
        assert len(rows)==len(ref)
        for x,y in zip(rows,ref):
            assert all(x[k]==y[k] for k in ['i','id','name','potency','type','attackType','auto','forceCrit','forceDhit',
                                    'start','snapshot','land','milliDamageMultiplier','selected'])
            for k in ('critBonusPermille','directBonusPermille'):
                assert x[k]==(0 if label.startswith('tech') else y[k])
            buffs=sorted(b['name'] for b in y['buffs'] if not label.startswith('tech') or b['name']!='Devilment') if short else y['buffs']
            assert x['buffs']==buffs
        selected=[x for x in rows if x['selected']]
        values=[sc.event(x,case['stats']) for x in selected]
        err=max(abs(float(v)-x['direct']) for x,v in zip(selected,values))
        assert err<1e-7
        vs=sum(values)/case['duration']
        keys=set(tuple(x[k] for k in ['potency','auto','forceCrit','forceDhit','critBonusPermille','directBonusPermille','milliDamageMultiplier']) for x in selected)
        output[label]={'duration':case['duration'],'rows':len(rows),'scored':len(values),'groups':len(keys),
            'weighted_keys':len({k[:-1] for k in keys}),'max_hit_error':err,'dps':str(vs),'approx':float(vs),
            'stats':case['stats'],'fixedDefaultSTR':case['fixedDefaultSTR'],'fixedDefaultPerSecond':case['fixedDefaultPerSecond']}
    short=events['base_A']['rows']
    long=events['long_A']['rows']
    diff=next(i for i,(x,y) in enumerate(zip(short,long)) if x['id']!=y['id'] or x['start']!=y['start'])
    output['first_divergence']={'row_zero_based':diff,'short':[short[diff]['name'],short[diff]['start']],
             'long':[long[diff]['name'],long[diff]['start']]}
    prefix=sum(sc.event(x,events['long_A']['stats']) for x in long if x['selected'] and x['land']<125)/125
    output['first_125_of_900']={'exact':str(prefix),'approx':float(prefix),'difference_from_125':float(prefix-Q(output['base_A']['dps']))}
    if with_solver:
        output['long_search']=solve(root,events)
    return output

if __name__=='__main__':
    if not __debug__: raise RuntimeError('Run without -O')
    paths=[x for x in sys.argv[1:] if x!='--solve']
    repo=Path(paths[0] if paths else '.').resolve()
    zpath=Path(paths[1]) if len(paths)>1 else repo/'docs/research/战士2.47完整装备池复核包.zip'
    assert hashlib.sha256((repo/'src/data/generated-data.bin').read_bytes()).hexdigest()=='1207891e70a28006357c32cb21bc0672e95899d14e2777eae1a80e61e81952ec'
    with tempfile.TemporaryDirectory() as tmp,checkzip(zpath,WAR) as z:
        root=Path(tmp).resolve()
        z.extractall(root)
        print(json.dumps(check(root,repo,'--solve' in sys.argv),ensure_ascii=False,indent=2))
