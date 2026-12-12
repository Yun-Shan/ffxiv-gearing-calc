from pathlib import Path
import sys,subprocess,json,hashlib,tempfile,runpy,collections,os,re
from fractions import Fraction as F
from zipfile import ZipFile
H=Path(__file__).resolve().parent
repo,war=map(lambda p:Path(p).resolve(),sys.argv[1:3])
assert __debug__
assert hashlib.sha256(war.read_bytes()).hexdigest()=='b6e29c3057b477eff447d98a1a1ceff110e36ffd8f89f1b84c87fcff1029f636'
assert hashlib.sha256((repo/'src/data/generated-data.bin').read_bytes()).hexdigest()=='1207891e70a28006357c32cb21bc0672e95899d14e2777eae1a80e61e81952ec'
tmp=tempfile.TemporaryDirectory()
R=Path(tmp.name)
with ZipFile(war) as z:z.extractall(R)
def run(*cmd):
 r=subprocess.run(cmd,cwd=R,capture_output=True,text=True)
 if r.returncode:print(r.stdout,r.stderr);r.check_returncode()
 return r.stderr
def read(s):return json.loads((R/s).read_bytes())
def write(s,obj):(R/s).write_text(json.dumps(obj,ensure_ascii=False),encoding='utf8')
run('node',H/'foods.mjs',repo,R,R/'catalog.json')
D=read('domain/domain.json'); seed=read('domain/fullpool-seed.json')
raw=read('catalog.json')
allf={x['id']:x for x in raw['catalog']}
names='STR PDMG TEN DET CRT DHT SKS'.split()
offense=['CRT','DET','DHT','TEN','VIT']
orig=D['foods']
assert len(orig)==17 and all(f['bonuses']==allf[f['id']]['bonuses'] for f in orig)
cap=lambda f,k:allf[f]['bonuses'].get(k,{}).get('cap',0)
def gain(f,k,x):
 b=allf[f]['bonuses'].get(k)
 return min(x*b['numerator']//b['denominator'],b['cap']) if b else 0
def actual(food,ids):
 st=collections.Counter(D['baseStats']);items=[]
 for slot,i in zip(D['slots'],ids,strict=True):
    opt=slot['candidates'][i];assert opt['index']==i
    st.update(opt['stats'])
    if opt['isUnique']:items.append(opt['itemId'])
 assert len(items)==len(set(items))
 return {k:x+gain(food,k,x) for k,x in st.items()}
def front(group):
 groups=collections.defaultdict(list);surv={}
 for f in allf:groups[group(f)].append(f)
 def gt(a,b):
    return all(cap(a,k)>=cap(b,k) for k in offense) and (a<b or any(cap(a,k)>cap(b,k) for k in offense))
 for chunk in groups.values():
    best=[b for b in chunk if not any(gt(a,b) for a in chunk)]
    for b in chunk:surv[b]=next(a for a in best if a==b or gt(a,b))
 return sorted(set(surv.values())),surv
def speedkey(f,lo,hi):
 return tuple(v if lo<=(v:=x+gain(f,'SKS',x))<=hi else None for x in range(420,hi+1))
f66,cover66=front(lambda f:cap(f,'SKS'))
f52,cover52=front(lambda f:speedkey(f,613,697))
assert len(f66)==66 and len(f52)==52 and cover52[46002]==49239
for f in allf:
    s=actual(f,[seed['selection'][sl['name']] for sl in D['slots']])
    assert all(allf[f]['adjusted'].get(k,0)==v for k,v in s.items())
    for g in [cover52[f],cover66[f]]:
        assert speedkey(f,613,697)==speedkey(g,613,697)
        assert all(cap(g,k)>=cap(f,k) for k in offense)
        for k in offense:
            if cap(f,k):
                rate=lambda u:F(allf[u]['bonuses'][k]['numerator'],allf[u]['bonuses'][k]['denominator'])
                assert rate(g)>=rate(f)
    del allf[f]['adjusted']
ref=runpy.run_path(str(R/'axis/score.py'))
score=ref['score']; exact=score(seed['panel'])
assert int(exact)==3472482 and seed['foodId']==49240
assert exact==F(173624136227551419,50000000000)
assert all(not any(x['stats'].get(k,0)<0 for k in names) for sl in D['slots'] for x in sl['candidates'])
ring=lambda name:[{k:v for k,v in t.items()if k!='ringSlotIndex'}for x in D['slots'] if x['name']==name for t in x['candidates']]
assert ring('ring')==ring('ring2')
run('g++','-O3','-std=c++17','search/project.cpp','-o','proof')
source=(R/'bounds/check_cost_integer.py').read_text()
source=source.replace("ROOT=Path('.tmp/fullpool')","ROOT=Path(__file__).resolve().parents[1]").replace("len(D['foods'])==17","len(D['foods'])==420").replace('17 foods','420 foods')
(R/'bounds/expanded.py').write_text(source)
report={'seedFood':49240,'seedDamage':str(exact),'foldedFoodIds':f52,'frontIds':f66,'frontCoverage':cover66,'foldedCoverage':cover52,'domains':{}}
def test(label,foods):
 D['foods']=[dict(allf[f],index=i) for i,f in enumerate(foods)]
 write('domain/domain.json',D)
 assert seed['foodId'] in foods
 assert all(max(cap(f,k) for f in foods)<=max(cap(f['id'],k) for f in orig)for k in names)
 if label=='all':
    run(sys.executable,'-B','bounds/expanded.py')
    audit=read('bounds/costs-integer-reviewed.json')
    assert not audit['failures'] and audit['checked']==277635
    report['checked']=audit['checked']
 run(sys.executable,'-B','search/pack.py')
 run(sys.executable,'-B','review/check_projection.py','--certified')
 projection=read('review/projection-reviewed.json')
 assert projection['packedPricesAtMostCertified']
 if label=='all':
    run(R/'proof','search/domain.txt','complete.txt','0')
    todo=(R/'complete.txt').read_text().splitlines()
    for ln in todo:
        vals=list(map(int,ln.split()))
        assert vals[0] in foods
        st=actual(vals[0],vals[1:12])
        assert [st[k]for k in names]==vals[12:] and 613<=st['SKS']<=697
    assert len(todo)==18918
    Path('complete.txt').write_text('\n'.join(sorted(todo))+'\n')
 trials=[]
 for gap in (7500,0):
    s=run(R/'proof','search/domain.txt','remaining.txt',str(int(exact)-gap))
    out=(R/'remaining.txt').read_text().splitlines()
    m=re.search(r'finished bands (\d+) transitions (\d+) terminal (\d+) shortlisted-projections (\d+) peak (\d+)',s)
    metrics=dict(zip(['bands','transitions','terminals','survivors','peak'],map(int,m.groups())))
    assert len(out)==metrics['survivors']
    panels=[];found=[]
    for ln in out:
        vals=list(map(int,ln.split()))
        food=vals[0];ids=vals[1:12]
        st=actual(food,ids)
        assert food in foods and [st[k]for k in names]==vals[12:] and 613<=st['SKS']<=697
        value=score(st);panels.append(value)
        if value>=exact:found.append(dict(food=food,ids=ids,panel=st,dps=str(value/125)))
    assert found and max(panels)==exact
    assert len(set((r['food'],*tuple(r['panel'][k] for k in names)) for r in found))==1
    tr=dict(gap=gap,**metrics,winningProjections=found,foodCounts=dict(sorted(collections.Counter(int(l.split()[0]) for l in out).items())))
    trials.append(tr);print(label,len(foods),gap,metrics,len(found),flush=True)
    if label=='all'and gap==7500:
        assert len(todo)==metrics['terminals']
        Path('wide.txt').write_text('\n'.join(sorted(out))+'\n')
    else:
        if gap==7500:
            tr['sameAsWide']=sorted(out)==Path('wide.txt').read_text().splitlines()
 report['domains'][label]=dict(foodCount=len(foods),trials=trials)
for label,foods in [('all',list(allf)),('auto',raw['auto']),('front',f66),('sameSpeedInTier',f52)]:test(label,foods)
Path('recert.json').write_text(json.dumps(report,indent=2))
