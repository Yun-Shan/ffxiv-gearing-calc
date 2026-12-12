"""Run archived multi_job solver on W tables. No before/after reference score in this process."""
from pathlib import Path
import json,sys,scipy
sys.path.insert(0,'axis-universal/roster/solver')
import multi_job as multi, direct_war as war
orig=war.Model.solve
def checked(model,obj,sec):
  r=orig(model,obj,sec)
  assert r.status==0 and r.mip_gap==0,(r.status,r.message)
  k=sum(round(r.x[v])*coef for v,coef in obj.items())
  assert abs(k+r.fun)<1e-6 and abs(k+r.mip_dual_bound)<1e-6
  stages.append([len(obj),k,float(-r.fun),float(-r.mip_dual_bound)])
  return r
war.Model.solve=checked
out=[]
for path in sorted(Path('cases').glob('*.json')):
  stages=[]
  r=multi.run(json.loads(path.read_bytes()))
  r.update(stages=stages)
  out.append(r)
print('scipy',scipy.__version__,'jobs',len(out),'blocks',sum(len(r['stages']) for r in out))
Path('highs.json').write_text(json.dumps(out,indent=2))
