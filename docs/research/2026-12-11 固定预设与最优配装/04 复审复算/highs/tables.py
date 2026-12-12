"""Convert each frozen first trajectory to one sparse weight table. No candidate scores are serialized."""
from pathlib import Path
from collections import Counter
import json, runpy
root=Path('axis-universal/roster')
ref=runpy.run_path(root/'review/review-replays.py')
q=ref['q']
load=lambda f:ref['load'](root/'gear'/(f+'.json'))
jobs={j['jobId']:j for f in ['replays','slices','shell-scored'] for j in load(f)['job'] if j.get('candidates')}
jobs['MNK']=load('mnk-frozen')
assert len(jobs)==21
totals=Counter(); per_job={}; changed=Counter()
for j,obj in sorted(jobs.items()):
  data=ref['gear'][j]; pool=data['candidates']
  assert all((c['attr'],c['stats'])==(u['attr'],u['stats']) for c,u in zip(pool,obj['candidates'],strict=True))
  s0=pool[0]['stats']; keys=['CRT','DET','DHT']; static=lambda s:{k:v for k,v in s.items() if k not in keys}
  assert all(static(c['stats'])==static(s0)for c in pool)
  T=obj.get('seconds',125)
  rows=obj['candidates'][0]['rows']
  E=ref['parse_events'](rows) if T==125 else [(r,'direct',None) for r in rows if r['potency'] and 0<=r['land']<T]
  W=Counter(); desc={}
  for r,ch,_ in E:
    dot=ch=='dot'; aa=r['attackType']=='Auto-attack'
    scale=tuple(sorted(r.get('scalings',[]))) if not dot else ()
    sp='SKS' if aa or 'Add Skill Speed Multiplier' in scale or dot and r['attackType']=='Weaponskill' else 'SPS' if dot else '-'
    p=q(r['dot']['potency'] if dot else r['potency'])
    e=r['effect']
    if e['m']!=q(e['m']):
      changed[j]+=1
    c=bool(r['crit'] and not dot)
    h=bool(r['dhit'] and not dot)
    a=q(e['alpha'])
    b=q(e['beta'])
    key=(p,aa,h,scale,sp,c,a,b)
    assert p>0 and q(e['m'])>0
    W[key]+=q(e['m'])
    # Retain one scoring-equivalent attack/channel label for the archived solver.
    desc[key]=dict(p=str(p),dot=dot,attack=r['attackType'],c=c,h=h,scale=list(scale),alpha=str(a),beta=str(b))
  terms=[{**desc[k],'weight':str(w)} for k,w in W.items()]
  case=dict(job=j,seconds=T,schema=json.loads(json.dumps(data['jobSchema'],default=float)),static_stats=static(s0),origin=[s0[k]for k in keys],
    slot_deltas=[[[c['stats'][k]-s0[k]for k in keys]for c in pool]],options=[c['attr']for c in pool],groups=terms)
  Path('cases').mkdir(exist_ok=True)
  Path(f'cases/{j}.json').write_text(json.dumps(case,sort_keys=True,indent=2,default=str),encoding='utf8')
  totals.update(dict(jobs=1,candidates=len(pool),events=len(E),W=len(W)))
  per_job[j]=dict(events=len(E),W=len(W),candidates=len(pool))
print(totals)
Path('counts.json').write_text(json.dumps(per_job,indent=2))
Path('normalized.json').write_text(json.dumps(changed,indent=2))


W=Counter()
hits=0
for r in json.loads(Path('axis/axis.json').read_bytes())['rows']:
 if r['selected']:
  hits+=1
  assert r['forceCrit']==r['forceDhit'] and r['critBonusPermille']==r['directBonusPermille'] and r['critBonusPermille'] in (0,200)
  W[r['potency'],r['auto'],r['forceDhit'],r['directBonusPermille']]+=r['milliDamageMultiplier']
assert hits==100 and len(W)==21
group=[dict(count=1,potency=p,auto=a,forceDhit=h,forceCrit=h,directBonusPermille=b,critBonusPermille=b,milliDamageMultiplier=w)for (p,a,h,b),w in W.items()]
Path('W420.json').write_text(json.dumps(group,indent=2))
