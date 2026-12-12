"""Re-run archived fixtures in temporary workspaces. Never write in the repo."""
import sys,os,subprocess,tempfile,json,hashlib
from pathlib import Path
from zipfile import ZipFile
here=Path(__file__).resolve().parent
repo=Path(sys.argv[1]).resolve()
zips=[Path(p).resolve() for p in sys.argv[2:]] or [repo/'docs/research'/f for f in
    ('战士2.47完整装备池复核包.zip','全职业同轴配装复核包.zip')]
if not __debug__: raise RuntimeError('Please run without -O')
for file,h in zip([*zips,repo/'src/data/generated-data.bin'],['b6e29c3057b477eff447d98a1a1ceff110e36ffd8f89f1b84c87fcff1029f636',
    'a6171e2585fff920d4b3acb501cb5ad0ab7ce071cf7d2345a379b1b1246e5629',
    '1207891e70a28006357c32cb21bc0672e95899d14e2777eae1a80e61e81952ec'],strict=True):
    if hashlib.sha256(file.read_bytes()).hexdigest()!=h: raise ValueError('Wrong revision: '+str(file))
out=Path(tempfile.mkdtemp(prefix='axis-repro-',dir=Path.cwd()))
print('Results:',out,flush=True)
def run(*cmd,**env):
    with open(out/'run.log','ab') as logfile:
        sub=subprocess.run(cmd,cwd=out,stdout=logfile,stderr=subprocess.STDOUT,
              env=dict(os.environ,PYTHONUTF8='1',PYTHONOPTIMIZE='',**env))
        sub.check_returncode()
def check(f):
    obj=json.loads((out/f).read_bytes())
    ref=json.loads((here/'expected'/f).read_bytes())
    assert obj==ref, f+' differs. Compare the exact fields before checking float diagnostics.'
    print('OK',f,flush=True)
def export(script,f,*args):
    with (out/f).open('wb') as handle, (out/'run.log').open('ab') as log:
        subprocess.run([sys.executable,'-B',here/script,*args],cwd=out,stdout=handle,stderr=log,
                      env=dict(os.environ,PYTHONUTF8='1',PYTHONOPTIMIZE=''),check=True)
    check(f)
with tempfile.TemporaryDirectory() as temp:
    st=Path(temp)
    for zname in zips:
        with ZipFile(zname) as z:z.extractall(st)
    with ZipFile(st/'axis/vendor/xivgear-3515071.zip') as z:z.extractall(st/'up')
    pkg=str(next((st/'up').glob('gear-planner-*/packages')))
    def node(module,*args):
        run('node','--no-warnings','--import',(here/'loader.mjs').as_uri(),here/module,*args,PACKAGES=pkg)
    py=lambda module,*args:run(sys.executable,'-B',here/module,*args)
    node('jobs.mjs',repo)
    check('jobs.json')
    py('compress.py',st)
    check('compression.json')
    node('bench.mjs',st)
    benchmark=json.loads((out/'bench.json').read_bytes())
    fixed=['speed','rows','events','groups','bases','outer','batch','checksum']
    assert all(benchmark[k]==json.loads((here/'expected/bench.json').read_bytes())[k] for k in fixed)
    print('OK bench.json. Microseconds per panel',benchmark['medianUs'],flush=True)
    py('aa.py',st)
    check('war.json')
    node('war-check.mjs',repo,st,'aa-n.json')
    check('aa-n.json')
    node('food-test.mjs',repo,st,'food240.json')
    check('food240.json')
    py('phase.py',zips[1])
    check('phase.json')
    export('check-pair-node.py','pair-node.json',repo,*zips)
    py('bound21.py',zips[1])
    check('bound21.json')
    py('bound459.py',zips[0])
    check('bound459.json')
    py('clock/run.py',repo,*zips)
    print('OK clock tests',flush=True)
    py('war-recert.py',repo,zips[0])
    check('recert.json')
    assert json.loads((out/'jobs.json').read_bytes())['jobs']['WAR']['samples'][0]['ids']==json.loads((out/'recert.json').read_bytes())['foldedFoodIds']
    py('bound459.py',zips[0],'bound-full.json','complete.txt')
    check('bound-full.json')
