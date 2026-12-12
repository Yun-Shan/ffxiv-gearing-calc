"""Two legal WAR gearsets differing in their SKS only."""
import collections,runpy,json,sys
from pathlib import Path
from fractions import Fraction as F
R=Path(sys.argv[1])
D=json.loads((R/'domain/domain.json').read_bytes())
seed=json.loads((R/'domain/fullpool-seed.json').read_bytes())
ref=runpy.run_path(str(R/'axis/score.py'))
f=next(f for f in D['foods'] if f['id']==49240)
def gear(b,r):
  selection=dict(seed['selection'],bracelet=b,ring=r)
  ids=[selection[s['name']]for s in D['slots']]
  st=collections.Counter(D['baseStats']); choices={}
  for sl,i in zip(D['slots'],ids):
    c=sl['candidates'][i]
    assert c['itemId']==sl['candidates'][seed['selection'][sl['name']]]['itemId']
    if sl['name'] in ('bracelet','ring'):
       assert all(m['grade']==12 for m in c['melds'])
       choices[sl['name']]={k:c[k] for k in ('itemId','name','stats','melds')}
    st.update(c['stats'])
  for k,x in f['bonuses'].items(): st[k]+=min(x['cap'],st[k]*x['numerator']//x['denominator'])
  val=ref['score'](st)/125
  return dict(slots=ids,stats=dict(st),choices=choices,dps=float(val),exactDPS=str(val))
a,b=gear(262,255),gear(265,252)
assert [k for k in a['stats']if a['stats'][k]!=b['stats'][k]]==['SKS']
assert [t['stats']['SKS']for t in (a,b)]==[632,676]
rows=[r for r in ref['axis']['rows'] if r['selected']]
diffs=[ref['event'](r,b['stats'])-ref['event'](r,a['stats'])for r in rows]
assert all(v>=0 and (r['auto'] or v==0)for v,r in zip(diffs,rows))
diff=sum(diffs)/125
assert diff==F(b['exactDPS'])-F(a['exactDPS'])>0
out=dict(food=49240,pairs=[[a,b]],scored=len(rows),autos=sum(r['auto']for r in rows),changed=sum(v!=0 for v in diffs),gap=float(diff),exactGap=str(diff))
print(out['autos'],out['changed'],out['gap'],a['dps'],b['dps'])
Path('war.json').write_text(json.dumps(out,indent=2,ensure_ascii=False)+'\n')
