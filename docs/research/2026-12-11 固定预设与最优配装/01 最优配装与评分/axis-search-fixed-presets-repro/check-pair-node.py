"""Optional test. Usage: python -B check-pair-node.py <repo> [<war.zip> <roster.zip>]
Needs Node 24 with loader.mjs, rotations.mjs and both check scripts in this directory.
Read only from a trusted checkout. Writes only in a temporary directory.
"""
import json, runpy, sys, hashlib, io, os, contextlib, subprocess, tempfile
from fractions import Fraction as Q
from pathlib import Path
from zipfile import ZipFile
here = Path(__file__).resolve().parent
repo = Path(sys.argv[1]).resolve()
war,roster = (map(Path,sys.argv[2:]) if len(sys.argv)>2 else
              [repo/'docs/research'/name for name in ['战士2.47完整装备池复核包.zip','全职业同轴配装复核包.zip']])
assert hashlib.sha256(war.read_bytes()).hexdigest()=='b6e29c3057b477eff447d98a1a1ceff110e36ffd8f89f1b84c87fcff1029f636'
sys.argv=['check-pair.py',str(roster)]
with contextlib.redirect_stdout(io.StringIO()):
    model=runpy.run_path(str(here/'check-pair.py'))
case=model['case']
with tempfile.TemporaryDirectory() as temp:
    root=Path(temp)
    with ZipFile(war) as z, ZipFile(io.BytesIO(z.read('axis/vendor/xivgear-3515071.zip'))) as pkg:
        pkg.extractall(root)
    with ZipFile(roster) as z:
        (root/'sets.json').write_bytes(z.read('axis-universal/roster/gear/sets.json'))
    (root/'pair-input.json').write_text(json.dumps({'SCH-125':[r['gears'] for r in model['sets']]}))
    packages=root/'gear-planner-3515071d29985aae7e8fbd9ae795d546d72a2ef5/packages'
    subprocess.run(['node','--import',(here/'loader.mjs').as_uri(),str(here/'rotations.mjs'),str(repo),
                    str(root),str(root/'rows.json'),str(root/'pair-input.json')],
                   env=dict(os.environ,PACKAGES=str(packages)),stdout=subprocess.PIPE,check=True)
    candidates=json.loads((root/'rows.json').read_text(),parse_float=Q)

results=[]
for cand,record in zip(candidates,model['sets'],strict=True):
    assert cand['s']==record['stats'] and cand['gcd']==Q('2.45') and not cand['warnings']
    rows=next(r for r in cand['rotations'] if r['label']==case['axisLabel'])['rows']
    mx=0
    for a,b in zip(case['rows'],rows,strict=True):
        assert a['name']==b['name'] and a['land']==b['land'] and a['effect']['alpha']==b['alpha']
        if a['potency']:
            assert a['potency']==b['p']
            mx=max(mx,abs(model['value'](cand['s'],a,False)-b['direct']))
        if a['dot']:
            assert a['dot']['potency']==b['dot']['p'] and a['dot']['id']==b['dot']['id']
            mx=max(mx,abs(model['value'](cand['s'],a,True)-b['dot']['unit']))
    assert mx<Q(1,10**7)
    results.append(dict(stats=cand['s'], gcd=float(cand['gcd']), warnings=cand['warnings'],
                        selected=cand['native'], checked_rows=len(rows), max_abs_error=float(mx)))
print(json.dumps(results,indent=2))
