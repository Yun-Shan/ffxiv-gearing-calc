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
with tempfile.TemporaryDirectory() as temp:
    st=Path(temp)
    for zname in zips:
        with ZipFile(zname) as z:z.extractall(st)
    with ZipFile(st/'axis/vendor/xivgear-3515071.zip') as z:z.extractall(st/'up')
    pkg=str(next((st/'up').glob('gear-planner-*/packages')))
    def node(module,*args):
        run('node','--no-warnings','--import',(here/'loader.mjs').as_uri(),here/module,*args,PACKAGES=pkg)

    d=st/'axis-universal/roster/gear'
    sets=d/'sets.json'
    def py(name,*args):
        run(sys.executable,'-B',here/name,*args)
    node('secondary-speed.mjs',repo)
    check('secondary-speed.json')
    node('strict5.mjs',repo,d,'short.json')
    check('short.json')
    for duration in [120,125,180]:
        suffix=str(duration) if duration!=125 else ''
        raw='raw'+suffix+'.ndjson'
        node('sweep.mjs',repo,sets,raw,str(duration))
        check(raw+'.input.json')
        if duration==120:
            node('endpoint.mjs',repo,raw,sets,'endpoint.json')
            check('endpoint.json')
        node('fixed.mjs',raw,sets,'fixed'+suffix+'.json')
        check('fixed'+suffix+'.json')
        py('audit.py',raw,'result'+suffix+'.json')
        check('result'+suffix+'.json')
    py('index.py')
    for name in ('witness.json','totals.json'):check(name)
    assert (out/'axis-gcd-presets.csv').read_bytes()==(here/'axis-gcd-presets.csv').read_bytes()
    print('OK 3189 CSV rows')
