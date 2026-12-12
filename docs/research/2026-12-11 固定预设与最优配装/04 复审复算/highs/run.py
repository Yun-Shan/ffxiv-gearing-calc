"""Offline, pinned-input review. Run with -B and a new output folder."""
import os, sys, argparse, subprocess
from pathlib import Path
from hashlib import sha256
from zipfile import ZipFile

if not __debug__:
    raise RuntimeError('请开启 Python 断言，不能使用 -O 或 PYTHONOPTIMIZE。')
here=Path(__file__).resolve().parent
ap=argparse.ArgumentParser()
for key in ('repo','bounds','wide','out'):
    ap.add_argument('--'+key, type=Path, required=True)
args=ap.parse_args()
repo,bounds,wide,out=(p.resolve() for p in (args.repo,args.bounds,args.wide,args.out))
docs=repo/'docs'/'research'
roster=docs/'全职业同轴配装复核包.zip'
war=docs/'战士2.47完整装备池复核包.zip'
def pin(p,h,lf=False):
    b=p.read_bytes()
    if lf:b=b.replace(b'\r\n',b'\n')
    assert sha256(b).hexdigest()==h,(p,'输入版本不同')
pin(roster,'a6171e2585fff920d4b3acb501cb5ad0ab7ce071cf7d2345a379b1b1246e5629')
pin(war,'b6e29c3057b477eff447d98a1a1ceff110e36ffd8f89f1b84c87fcff1029f636')
pin(repo/'src/data/generated-data.bin','1207891e70a28006357c32cb21bc0672e95899d14e2777eae1a80e61e81952ec')
pin(wide,'51fd0688c96c7932b64fc5f00d1d706f589e6b811c37f3ca1a639d7b90d98025',True)
pin(bounds/'foods.mjs','a7c7fbf4da85e3b4dba5af20dd63627f5cf08eb32bd4b43813b51f83ec7502c7')
pin(bounds/'compress.py','0cd6f4826f51963803ec9f8cc7a2990017a89154d2eb3cdd0ba10404aba7b216')
out.mkdir(parents=True,exist_ok=False)
os.environ.update(TEMP=str(out),TMP=str(out),TMPDIR=str(out),PYTHONUTF8='1')
def run(*cmd):
    subprocess.run(cmd,cwd=out,check=True)
def py(name,*args):
    run(sys.executable,'-B',here/name,*args)
base='axis-universal/roster/'
with ZipFile(roster) as z:
    for name in ['review/review-replays.py','solver/multi_job.py','solver/direct_war.py',
                 'gear/sets.json','gear/replays.json','gear/slices.json',
                 'gear/shell-scored.json','gear/mnk-frozen.json']:
        z.extract(base+name,out)
with ZipFile(war) as z:
    for name in ['search/mip.py','search/cost.py','axis/axis.json','domain/domain.json',
                 'domain/fullpool-seed.json']:
        z.extract(name,out)
py('tables.py')
run('node',bounds/'foods.mjs',repo,out,out/'catalog.json')
py('solve.py')
py('solve420.py',wide)
# Load full candidate scores, archived solver results and the verifier only after both searches.
with ZipFile(roster) as z:
    for name in ['solver/multi-job-input.json','solver/multi-job-results.json','gear/exact-dps-oracle.json']:
        z.extract(base+name,out)
with ZipFile(war) as z:
    z.extract('axis/score.py',out)
run(sys.executable,'-B',bounds/'compress.py',out)
run('node',here/'fixed420.mjs',repo)
py('check.py')
print('OK',out/'summary.json')
