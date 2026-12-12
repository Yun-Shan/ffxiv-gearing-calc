"""Isolated expanded WAR HiGHS model. All 420 foods. Keep 7,500 slack on terminal projection only."""
from pathlib import Path
import sys, json, hashlib, scipy
sys.path.insert(0,'search')
import mip
cat=json.loads(Path('catalog.json').read_bytes())['catalog']
assert len(cat)==len(set(f['id']for f in cat))==420
for f in cat:f.pop('adjusted',None)
mip.dom['foods']=cat
inputfile=Path(sys.argv[1]).resolve()
assert len(inputfile.read_bytes().splitlines())==542
assert hashlib.sha256(inputfile.read_bytes().replace(b'\r\n',b'\n')).hexdigest()=='51fd0688c96c7932b64fc5f00d1d706f589e6b811c37f3ca1a639d7b90d98025'
mip.group=json.loads(Path('W420.json').read_bytes())
orig=mip.Model.solve
widths=[]
def checked(model,obj,secs):
 widths.append(len(obj))
 return orig(model,obj,secs)
mip.Model.solve=checked
sys.argv=['mip.py','--input',str(inputfile),'--output','mip420-result.json']
mip.main()
print('scipy',scipy.__version__,len(cat),widths)
Path('widths.json').write_text(json.dumps(widths))
