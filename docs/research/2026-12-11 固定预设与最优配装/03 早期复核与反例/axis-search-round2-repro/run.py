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
    with ZipFile(zips[0]) as z:z.extractall(st)
    with ZipFile(st/'axis/vendor/xivgear-3515071.zip') as z:z.extractall(st/'up')
    pkg=str(next((st/'up').glob('gear-planner-*/packages')))
    for module,file,arg in [('food-test.mjs','food-results.json',[st]),('blm-exact.mjs','blm-exact.json',[])]:
        run('node','--no-warnings','--import',(here/'loader.mjs').as_uri(),here/module,repo,*arg,file,PACKAGES=pkg)
        check(file)
run(sys.executable,'-B',here/'enumerate.py',repo,zips[0])
check('war-results.json')
run(sys.executable,'-B',here/'nobuff.py',zips[0],'attribution-results.json')
check('attribution-results.json')
run(sys.executable,'-B',here/'compare.py',repo,*zips)
check('rotation-results.json')
check('meld-results.json')
