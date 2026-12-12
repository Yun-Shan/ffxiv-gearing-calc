"""Offline regression checks for the archived WAR fixture at 96201230.
No source checkout is modified. All imported code is from a SHA-256-pinned fixture.
"""
import argparse
from collections import Counter, defaultdict
from fractions import Fraction as Q
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
from zipfile import ZipFile

WAR = 'b6e29c3057b477eff447d98a1a1ceff110e36ffd8f89f1b84c87fcff1029f636'
LOG = '357492c29af5f77d7570bf521769185247e7f7e2b706fcc59c573aec4c747be6'
ROSTER = 'a6171e2585fff920d4b3acb501cb5ad0ab7ce071cf7d2345a379b1b1246e5629'
KEYS = 'STR PDMG TEN DET CRT DHT SKS'.split()
LEVELS = {'base':0,'tech_only':0,'clan4':-3}
EXPECTED = {
    'base': ('A',Q(173624136227551419,6250000000000),372),
    'tech_only': ('B',Q(1323647091777471273,50000000000000),120),
    'clan4': ('B',None,120)
}
def checkzip(path, digest):
    if hashlib.sha256(path.read_bytes()).hexdigest()!=digest:
        raise ValueError('Input digest mismatch for '+str(path))
    return ZipFile(path)
def read(p):
    return json.loads(p.read_bytes())
def save(p,obj):
    p.write_text(json.dumps(obj,ensure_ascii=False,indent=2)+'\n',encoding='utf-8')
def run(root,*args):
    r=subprocess.run(list(map(str,args)),cwd=root,encoding='utf-8',capture_output=True,
            env=dict(os.environ,OPENBLAS_NUM_THREADS='1',PYTHONUTF8='1',PYTHONOPTIMIZE=''))
    if r.returncode:
        raise RuntimeError(r.stdout+'\n'+r.stderr)
    return r.stdout+r.stderr
def py(root,*args):
    return run(root,sys.executable,'-B','-X','utf8',*args)
def scorer(root):
    spec=importlib.util.spec_from_file_location('score',root/'axis/score.py')
    mod=importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod

def materialize(domain, food_id, indices):
    assert len(indices)==11
    picked=[s['candidates'][idx] for s,idx in zip(domain['slots'],indices)]
    assert all(c['index']==i for i,c in zip(indices,picked))
    assert len([c for c in picked if c['isUnique']])==len(set(c['itemId'] for c in picked if c['isUnique']))
    food=next(f for f in domain['foods'] if f['id']==food_id)
    stats={}
    for k in KEYS+['DLY']:
        raw=domain['baseStats'].get(k,0)+sum(c['stats'].get(k,0) for c in picked)
        f=food['bonuses'].get(k)
        stats[k]=raw+(min(f['cap'],raw*f['numerator']//f['denominator']) if f else 0)
    assert 613<=stats['SKS']<=697 and stats['DLY']==3360
    return stats

def loadrow(d,line):
    row=list(map(int,line.split()))
    assert len(row)==19
    st=materialize(d,row[0],row[1:12])
    assert [st[k] for k in KEYS]==row[12:]
    return st

def adapt(root,case):
    dp=root/'domain/domain.json'
    ap=root/'axis/axis.json'
    d=read(dp)
    a=read(ap)
    assert len(d['foods'])==17 and sum(len(s['candidates']) for s in d['slots'])==3558
    assert all('STR' not in f['bonuses'] for f in d['foods'])
    if case=='clan4':
        for field in ['baseStats','rawMinimums','rawMaximums']:
            d[field]['STR']-=3
            d[field]['VIT']-=1
        d['config']['clanIndex']=d['clanIndex']=4
        save(dp,d)
    if case=='tech_only':
        assert sum(r['selected'] and r['critBonusPermille']==200 for r in a['rows'])==19
        a['contract']['externalBuffs']=['Technical Finish']
        groups=Counter()
        for r in a['rows']:
            r['critBonusPermille']=r['directBonusPermille']=0
            r['buffs']=[b for b in r['buffs'] if b['name']!='Devilment']
            if r['selected']:
                groups[tuple((k,r[k]) for k in a['groups'][0] if k!='count')]+=1
        a['groups']=[dict(k,count=v) for k,v in groups.items()]
        a['groupCount']=len(groups)
        save(ap,a)
    original=read(root/'search/mip-result.json')
    order=[s['name'] for s in d['slots']]
    picks=[original['selection'][k] for k in order]
    assert picks[order.index('head')]==346
    panels={'A':materialize(d,original['foodId'],picks)}
    picks[order.index('head')]=343
    panels['B']=materialize(d,original['foodId'],picks)
    sc=scorer(root)
    for key,stat in panels.items():
        assert stat['STR']==6471+LEVELS[case] and stat['CRT']==3605
        assert stat['DET']==(3042 if key=='A' else 2988)
        assert stat['DHT']==(1122 if key=='A' else 1176)
        assert sc.score(stat)==sum(sc.event(r,stat) for r in a['rows'] if r['selected'])
    return d,a,sc,panels

def sample(root,case,full):
    d,a,sc,panels=adapt(root,case)
    vs={k:sc.score(s)/125 for k,s in panels.items()}
    delta=vs['A']-vs['B']
    result={'panels':panels,'DPS_exact':{k:str(v) for k,v in vs.items()},
            'DPS_approx':{k:float(v) for k,v in vs.items()},'A_minus_B':str(delta),'A_minus_B_approx':float(delta)}
    win,value,number=EXPECTED[case]
    assert max(vs,key=vs.get)==win and (value is None or max(vs.values())==value)
    if case=='base':
        # The old signature sees only the displayed GCD. Both sets have food 49239.
        other_ids=[[265,255,265,258,265,343,347,337,358,363,400],
                   [265,258,265,257,268,343,343,336,358,363,400]]
        slow,fast=[materialize(d,49239,indices) for indices in other_ids]
        assert (slow['SKS'],fast['SKS'])==(624,684) and dict(slow,SKS=684)==fast
        hits=[r for r in a['rows'] if r['selected']]
        changed=[r for r in hits if sc.event(r,slow)!=sc.event(r,fast)]
        assert len(changed)==37 and all(r['auto'] for r in changed)
        gain=(sc.score(fast)-sc.score(slow))/125
        assert gain==Q(9718580077153,1250000000000)
        result['same_old_factors']={'food':49239,'slot_order':[s['name'] for s in d['slots']],
          'choices':other_ids,'panels':[slow,fast],'DPS_exact':[str(sc.score(s)/125) for s in [slow,fast]],
          'DPS_difference':float(gain),'changed_auto_hits':len(changed)}
        result['party_percent_A_minus_B']={str(p):float((sc.score(dict(panels['A'],STR=6471*(100+p)//100))
            -sc.score(dict(panels['B'],STR=6471*(100+p)//100)))/125) for p in range(6)}
        gs=[r['start'] for r in a['rows'] if r['type']=='gcd']
        ms=[round(y*1000)-round(x*1000) for x,y in zip(gs,gs[1:])]
        assert len(ms)==50 and set(ms)=={2470}
        result['timing']={'pair_count':len(ms),'naive_less_than_2.47':sum(y-x<2.47 for x,y in zip(gs,gs[1:])),
                   'interval_ms':sorted(set(ms))}
        q=130*(panels['A']['SKS']-420)//2780
        raw=2500*(1000-q)//1000
        result['timing'].update({'SKS622_q':q,'projected_ms':raw,'tooltip_ms':raw//10*10})
    if full:
        # Use the lower of two attainable scores so the second-place proof covers both.
        low=min(vs.values())
        save(root/'bounds/proposal-score.json',{'dps':str(low),'total':str(low*125)})
        py(root,'review/regions.py')
        py(root,'review/finish.py')
        py(root,'review/count_review.py')
        fin=read(root/'review/finished.json')
        counted=read(root/'review/counts-reviewed.json')
        assert Q(fin['lower'])==low and Q(fin['highestRejectedTerminalDps'])<low
        assert sorted(Q(e['exact']) for e in fin['shortlisted'])==sorted(vs.values())
        for x in fin['shortlisted']:
            assert x['food']==49240
            assert dict(x['panel'],DLY=3360)==panels[next(k for k in vs if vs[k]==Q(x['exact']))]
        assert counted['bestPanelGearWitnesses']['labeled']==number
        result['top2_bounds']=fin
        result['bestPanelGearWitnesses']=counted['bestPanelGearWitnesses']
        result['domain_count']=counted['whole']['labeled']['total']
        if case=='base':
            speed=counted['whole']['labeled']['finalSpeed']
            by_speed=Counter()
            for s in speed:
                q=130*(int(s)-420)//2780
                by_speed[2500*(1000-q)//1000]+=1
            result['timing']['reachable_speeds_by_projected_ms']=dict(sorted(by_speed.items()))
            py(root,'search/mip.py','--output','rerun.json')
            py(root,'review/check_solver.py','search/rerun.json')
            m=read(root/'search/rerun.json')
            result['HiGHS_archived_projection']={'dps':m['dps'],'blocks':[x['block'] for x in m['stages']]}
    return result

# Each weak seed points at a real food and eleven slot choices from the archived loose projection.
WEAK=[[49240,268,258,269,257,268,346,346,333,362,363,404],
      [49239,255,258,265,258,268,343,346,336,358,363,400],
      [49240,255,258,265,258,268,343,347,332,358,363,404]]
def stress(root,exe,case,weak=None):
    d,a,sc,panels=adapt(root,case)
    start=materialize(d,weak[0],weak[1:]) if weak else panels['A']
    v=sc.score(start)
    bound=int(v)
    save(root/'domain/fullpool-seed.json',{'config':d['config'],'panel':start,
        'exactAxisScore':{'damageNumerator':str(v.numerator),'damageDenominator':str(v.denominator)}})
    # The fixture uses a hard-coded bound in the cost proposal and its independent certification.
    for name in ['search/cost.py','review/cost_check.py','search/mip.py']:
        path=root/name
        body=path.read_text(encoding='utf-8')
        assert '3472482' in body
        if name=='search/mip.py':
            # Log each block width. Neither the model nor any optimization constraint changes.
            assert body.count('stages.append(dict(block=k,')==1
            body=body.replace('stages.append(dict(block=k,','stages.append(dict(block=k,width=len(block),')
        path.write_text(body.replace('3472482',str(bound)),encoding='utf-8')
    assert bound<=3472482
    for script in ['search/cost.py','review/cost_check.py','search/pack.py']:
        py(root,script)
    log=run(root,exe,'search/domain.txt','search/tight.txt',bound)
    rows=(root/'search/tight.txt').read_text().splitlines()
    scores=[sc.score(loadrow(d,line)) for line in rows]
    best=max(scores)
    assert best==sc.score(panels[EXPECTED[case][0]])
    diag={k:int(n) for k,n in re.findall(r'(transitions|terminal|shortlisted-projections|peak) (\d+)',log)}
    assert diag['shortlisted-projections']==len(rows)
    out=dict(seed=start,seedFloor=bound,seedLossPct=float(100*(best-v)/best),peakStates=diag['peak'],
            transitions=diag['transitions'],terminal=diag['terminal'],survivors=len(rows),maxDPS=str(best/125))
    if weak is None:
        py(root,'search/mip.py','--input','tight.txt','--output','tight-result.json')
        m=read(root/'search/tight-result.json')
        st=materialize(d,m['foodId'],[m['selection'][s['name']] for s in d['slots']])
        assert Q(m['total'])==sc.score(st)==best and all(x['gap']==0 and x['dual']==x['block']==x['primal'] for x in m['stages'])
        num=0
        for stage in m['stages']:
            assert 0<=stage['block']<64**stage['width']
            num=num*(64**stage['width'])+stage['block']
        assert Q(num,4*10**12)+bound==best
        out['HiGHS_tight']={'dps':m['dps'],'blocks':[x['block'] for x in m['stages']],
            'widths':[x['width'] for x in m['stages']], 'scaledResidual':str(num)}
        if case=='base':
            try:
                py(root,'review/check_solver.py','search/tight-result.json')
            except RuntimeError as err:
                assert "stages[-1]['block']>=64**2" in str(err) and 'AssertionError' in str(err)
                out['original_checker_rejects_short_block']=True
            else:
                raise AssertionError('the pinned fixture checker was expected to reject this two-digit last block')
    return out

def log_audit(path):
    with checkzip(path,LOG) as z:
        prefix='.tmp/ultimate-long/'
        data=json.loads(z.read(prefix+'review/eligibility-all-768.json'))
        for k,h in data['inputRawHashes'].items():
            assert hashlib.sha256(z.read(k)).hexdigest()==h
        for file in ['strict-gcd-food-audit','screen-strict-gcd-food-audit','screen-strict-gcd-donated']:
            res=json.loads(z.read(prefix+'compile/'+file+'.json'))
            assert not any(x['verdict']=='conditional-complete-WAR-recast-pass' for x in res['records'])
        assert "actor.jobId === 'WAR'" in z.read(prefix+'compile/strict-gcd.mjs').decode()
    people=defaultdict(list)
    for r in data['rows']:
        people[tuple(r['physicalPerson'])].append(r)
        if r['witness']:
            assert r['witness']['observedMs']<r['witness']['tooltipMinimumMs']
    totals=Counter()
    for group in people.values():
        assert len(set(r['status'] for r in group))==1
        status=group[0]['status']
        totals[status]+=1
        if group[0]['job']=='WAR':
            totals['WAR_'+status]+=1
        if any(r['openingLevelSkillSpellSpeed'] is not None for r in group):
            totals['panel_'+status]+=1
    assert len(people)==584 and totals['undetermined']==263 and totals['panel_undetermined']==0
    return {'views':len(data['rows']),'distinct':len(people),'counts':dict(totals),'panel_undetermined':totals['panel_undetermined']}

def main():
    if not __debug__: raise RuntimeError('Run without -O')
    ap=argparse.ArgumentParser(description=__doc__)
    ap.add_argument('war',type=Path)
    ap.add_argument('--logs',type=Path)
    ap.add_argument('--roster',type=Path)
    ap.add_argument('--full',action='store_true',help='Rebuild integer bounds and counts. Requires SciPy and NumPy.')
    ap.add_argument('--stress',action='store_true',help='Rebuild prices, compile the C++20 projection and test weaker seeds. Requires g++, SciPy, NumPy.')
    args=ap.parse_args()
    answer={}
    with TemporaryDirectory() as tmp,checkzip(args.war,WAR) as z:
        base=Path(tmp).resolve()
        for case in LEVELS:
            root=base/case
            z.extractall(root)
            print('Checking',case,file=sys.stderr,flush=True)
            answer[case]=sample(root,case,args.full)
        if args.stress:
            exe=base/('projection.exe' if os.name=='nt' else 'projection')
            run(base,shutil.which('g++') or 'g++','-O3','-std=c++20',base/'base/search/project.cpp','-o',exe)
            tests=list(LEVELS)+['weaker1','weaker2','weaker3']
            answer['stress']={}
            for j,label in enumerate(tests):
                root=base/('proj-'+label)
                z.extractall(root)
                print('Projecting',label,file=sys.stderr,flush=True)
                answer['stress'][label]=stress(root,exe,label if label in LEVELS else 'base',None if j<3 else WEAK[j-3])
    delta=Q(answer['base']['A_minus_B'])
    neg=Q(answer['tech_only']['A_minus_B'])
    answer['break_even_probability']=float(-neg/(delta-neg))
    if args.logs:
        answer['log_summary']=log_audit(args.logs)
    if args.roster:
        with checkzip(args.roster,ROSTER) as z:
            j=json.loads(z.read('axis-universal/roster/gear/replays.json'))
            answer['rotations']={r['jobId']:[r['candidates'][0]['axisCount'],r['axisLabel']] for r in j['job'] if r['status']=='ok'}
    print(json.dumps(answer,ensure_ascii=False,indent=2))

if __name__=='__main__':
    main()
