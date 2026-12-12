"""Run in .tmp or any secure staging directory with Python 3.11+ and Node 24.24.0."""
from pathlib import Path
import json, sys, re, hashlib, os, subprocess, csv, tempfile, shutil
from collections import Counter, defaultdict
from zipfile import ZipFile
here = Path(__file__).resolve().parent
if not __debug__:
    raise RuntimeError('Do not use python -O.')
repo, pack = (Path(p).resolve() for p in sys.argv[1:3])
node = shutil.which(sys.argv[3] if len(sys.argv) >= 4 else 'node')
if not node:
    raise RuntimeError('Node 24.24.0 executable was not found.')
work = repo / '.tmp/dec12-preset63'
work.mkdir(parents=True,exist_ok=True)
out = Path(tempfile.mkdtemp(prefix='preset-evidence-',dir=work))
print(out,flush=True)
env = dict(os.environ, TMP=str(out), TEMP=str(out), TMPDIR=str(out), PYTHONUTF8='1')
war = repo/'docs/research/战士2.47完整装备池复核包.zip'
jobs = repo/'docs/research/全职业同轴配装复核包.zip'
for file,h in zip([war,jobs,repo/'src/data/generated-data.bin'],[
'b6e29c3057b477eff447d98a1a1ceff110e36ffd8f89f1b84c87fcff1029f636',
'a6171e2585fff920d4b3acb501cb5ad0ab7ce071cf7d2345a379b1b1246e5629',
'1207891e70a28006357c32cb21bc0672e95899d14e2777eae1a80e61e81952ec'],strict=True):
    assert hashlib.sha256(file.read_bytes()).hexdigest()==h,file
if pack.is_dir():
    digest = hashlib.sha256()
    for name in sorted(p.relative_to(pack).as_posix() for p in pack.rglob('*') if p.is_file()):
        digest.update(name.encode() + b'\0' + hashlib.sha256((pack/name).read_bytes()).digest())
    assert digest.hexdigest() == '1678e9a5104ae9d6ee07c57eabf72c38c498b88c5458de2d6489a0ade7c69279', pack
    shutil.copytree(pack, out/'gcd')
else:
    assert hashlib.sha256(pack.read_bytes()).hexdigest() == '96e8b0a817e908cdcf2cc828dbfe98e0787bfc450ade7a83ae37508ba2dded31', pack
    with ZipFile(pack) as z:
        z.extractall(out/'gcd')
with ZipFile(war) as z:
    z.extract('axis/vendor/xivgear-3515071.zip',out)
with ZipFile(jobs) as z:
    z.extract('axis-universal/roster/gear/sets.json',out)
with ZipFile(out/'axis/vendor/xivgear-3515071.zip') as z:
    z.extractall(out/'up')
env['PACKAGES'] = str(next((out/'up').glob('gear-planner-*/packages')))
loader = out/'gcd/loader.mjs'
if os.name=='nt':
    loader.write_text(loader.read_text(encoding='utf-8').replace("startsWith(pkgs+'/')","startsWith(pkgs+String.fromCharCode(92))"),encoding='utf-8')
def read(p):
    return json.loads((out/p).read_bytes())
def counts():
    with (out/'gcd/axis-gcd-presets.csv').open(encoding='utf-8-sig') as f:
        cats={(int(x['时长秒']),x['职业'],round(100*float(x['实战GCD秒'])),x['预设标签']): x['开发判定'].split()[0] for x in csv.DictReader(f)}
    assert len(cats)==3189
    ans={}
    for t in (120,125,180):
        rows=read('gcd/expected/result'+('' if t==125 else str(t))+'.json')['cases']
        pairs=defaultdict(list)
        late_ast=[]
        n=Counter()
        for r in rows:
            j,g,l=r['job'],r['g'],r['label']
            cat=cats[t,j,g,l]
            pairs[j,g].append(cat)
            a,b=r['real']['records'],r['control']['records']
            n['labels']+=1
            n['one_panel']+=len(a)==1
            n['one_real_q']+=len({v['q']for v in a})==1
            n['all_q_seen']+={v['q']for v in a}=={v['q']for v in b}
            if cat=='D':
                n['D_'+r['real']['kind']]+=1
            if cat=='E':
                n['E']+=1
                n['E_missing_pull']+=any(v['pull'] is None for v in a+b)
                if t==125 and j in ('AST','SCH'):
                    times=[]
                    for v in a+b:
                        w,=v['warnings']
                        m=re.search(r'\[(\d+):(\d+\.\d+)\]',w)
                        times.append(int(m[1])*60+float(m[2]))
                    assert min(times)>=t or max(times)<t
                    if j=='AST' and min(times)>=t:
                        late_ast.extend(round(x*1e6) for x in times)
                    k=j+('_after' if min(times)>=t else '_before')
                    n[k+'_labels']+=1
                    n[k+'_runs']+=len(times)
        n['job_gcd']=len(pairs)
        n['job_gcd_all_E']=sum(set(v)=={'E'} for v in pairs.values())
        if late_ast:
            n['AST_after_min_us']=min(late_ast)
            n['AST_after_max_us']=max(late_ast)
        ans[str(t)]=dict(n)
    return ans
def verify():
    def cases(k):return read('check-'+k+'.json')['ds']
    def fixed(q):return q['fixed']['rows']
    sam = cases('SAM213')
    assert [v['p']['stats']['SKS']for v in sam]==[788,842,867]
    assert [v['fixed']['counts'] for v in sam]==[[118,186,74,{'Higanbana':54}]]+[[118,187,75,{'Higanbana':54}]]*2
    assert [max(r['l']for r in fixed(v)if r['auto'])for v in sam]==[180076000,179936000,179936000]
    sam = cases('SAM207')
    assert [v['p']['stats']['SKS']for v in sam]==[1378,1382,1407,1432,1436,1461]
    assert all(v['fixed']['counts']==[83,130,52,{'Higanbana':37}] for v in sam)
    assert [[(r['s'],r['f']['mult']) for r in fixed(v) if r['auto']and 120e6<r['s']<121e6]for v in sam]==[[(120708000,1.13)]]*2+[[(120618000,1)]]*4
    assert all(any(r['name']=='Jinpu'and r['l']==120700000 for r in fixed(v))for v in sam)
    for key,name,land,counts in [('VPR208','Twinblood Bite',[180230000,179980000],[227,228]),('VPR204','Uncoiled Fury',[180290000,179960000],[230,231])]:
        x=cases(key)
        assert [max(r['l']for r in v['raw']['rows']if r['name']==name)for v in x]==land
        assert [v['raw']['counts'][1]for v in x]==counts
        assert all(v['fixed']['counts'][1]==counts[0] and v['fixed']['match'][3] for v in x)
    sge = cases('SGE236')
    assert [v['p']['stats']['SPS']for v in sge]==[1572,1629]
    assert [v['raw']['counts'] for v in sge]==[[56,51,0,{'Eukrasian Dosis III':n}]for n in (38,39)]
    assert [[r['l'] for r in v['raw']['rows']if r['name']=='Eukrasian Dosis III'][2]for v in sge]==[57000000,57010000]
    assert sge[-1]['fixed']['match'][0] is False
    assert [next(r['t'] for r in v['raw']['rows'] if r['t']>=0)for v in sge]==[840000,850000]
    assert sge[0]['p']['gears']==sge[1]['p']['gears']
    assert [v['p']['foodId']for v in sge]==[27873,49244]
def summary():
    ans=[]
    for path in sorted(out.glob('check-*.json')):
        d=read(path)
        name=f"{d['id']}{d['G']}"
        x=dict(job=d['id'],gcd_cs=d['G'],seconds=d['T'],label=d['label'],cases=[])
        def details(a):
            r=a['rows']
            result=dict(total_nonauto_starts=a['counts'][0],in_combat_starts=len(a['trace']),
                        landed_direct_incl_auto=a['counts'][1],landed_auto=a['counts'][2],ticks=a['counts'][3],
                        same_starts=a['match'][0],same_order=a['match'][1],input_output_match=a['match'][2],
                        same_signature=a['match'][3],warnings=a['warnings'])
            if name=='SAM207':
                hit=next(v for v in r if v['auto']and 120e6<v['s']<121e6)
                result.update(auto_snapshot_us=hit['s'],multiplier=hit['f']['mult'],buffs=hit['buffs'],
                              jinpu_land_us=max(v['l']for v in r if v['name']=='Jinpu'))
            if name=='SAM213':
                result.update(last_auto_land_us=max(v['l']for v in r if v['auto']))
            if name.startswith('VPR'):
                skill='Twinblood Bite' if name=='VPR208' else 'Uncoiled Fury'
                result.update(skill=skill,land_us=max(v['l']for v in r if v['name']==skill))
                if name=='VPR204':
                    action=max((v for v in r if v['name']=='Uncoiled Twinfang'),key=lambda v:v['t'])
                    result.update(uncoiled_twinfang_start_us=action['t'],uncoiled_twinfang_land_us=action['l'])
            if name=='SGE236':
                result.update(first_start_us=r[0]['t'],second_start_us=r[1]['t'],
                              dot_land_us=[v['l'] for v in r if v['name']=='Eukrasian Dosis III'])
            return result
        for o in d['ds']:
            stats=o['p']['stats']
            x['cases'].append(dict(speed=stats.get('SKS',stats.get('SPS')),food=o['p']['foodId'],
                                    raw=details(o['raw']),fixed=details(o['fixed'])))
        ans.append(x)
    return ans
subprocess.run([node,'--no-warnings','--import',loader.as_uri(),here/'replay.mjs',repo,out/'axis-universal/roster/gear/sets.json'],cwd=out,env=env,check=True)
verify()
data=counts()
print(json.dumps(data,ensure_ascii=False,indent=2))
result=summary()
(out/'examples.json').write_text(json.dumps(result,ensure_ascii=False,indent=2), encoding='utf-8')
(out/'counts.json').write_text(json.dumps(data,ensure_ascii=False,indent=2),encoding='utf-8')

for name, current in [('counts',data),('examples',result)]:
    assert current==json.loads((here/f'expected-{name}.json').read_bytes()), f'Unexpected {name}. See {out}.'
print('Matched the 5 replay cases and the counts from 3,189 archived labels.')
