"""Run the unmodified WAR screen on synthetic traces against a 96201230 checkout."""
from pathlib import Path
import hashlib, json, sys, subprocess, tempfile, shutil
from zipfile import ZipFile
from recheck import checkzip, LOG, WAR, read, save, materialize

def make(sks,gap,expired):
    rows=[dict(type='combatantinfo',timestamp=0,sourceID=1,level=100,skillSpeed=sks,spellSpeed=420,
               auras=[{'ability':1000048}] if expired else [])]
    if expired:
        rows.append(dict(type='removebuff',targetID=1,sourceID=1,abilityGameID=1000048,timestamp=1000))
    for t,i in [(2000,31),(2000+gap,37)]:
        rows.append(dict(type='cast',abilityGameID=i,timestamp=t,sourceID=1,targetID=2))
    return dict(report=dict(code='CaseWar1234',startTime=0,revision=1,
        fight=dict(id=1,encounterID=1085,startTime=0,endTime=6000,friendlyPlayers=[1]),
        masterData=dict(actors=[dict(type='Player',subType='Warrior',id=1)])),events=rows)

def run(repo,war,logs):
    if not __debug__: raise RuntimeError('Run without -O')
    data=repo/'src/data/generated-data.bin'
    assert hashlib.sha256(data.read_bytes()).hexdigest()=='1207891e70a28006357c32cb21bc0672e95899d14e2777eae1a80e61e81952ec'
    # Validate the food example against a real WAR stat vector. The log itself is synthetic.
    with checkzip(war,WAR) as zw:
        dom=json.loads(zw.read('domain/domain.json'))
        selection=[265,255,255,255,265,343,343,333,358,360,399]
        before=dom['baseStats']['SKS']+sum(s['candidates'][i]['stats'].get('SKS',0) for s,i in zip(dom['slots'],selection))
        after=materialize(dom,49239,selection)['SKS']
        assert (before,after)==(582,640)
    def ms(value):
        q=130*(value-420)//2780
        return 2500*(1000-q)//1000
    output={'example':dict(food=49239,slot_indices=selection,unfed=before,fed=after,
             unfed_ms=ms(before),fed_ms=ms(after),unfed_min_ms=(ms(before)//10)*10),'tests':[]}
    parent=repo/'.tmp'
    parent.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=parent) as folder,checkzip(logs,LOG) as z:
        wd=Path(folder)
        script=wd/'compile/strict-gcd.mjs'
        script.parent.mkdir()
        script.write_bytes(z.read('.tmp/ultimate-long/compile/strict-gcd.mjs'))
        for p in ['.tmp/ultimate-long/compile/strict-lumina-actions.json','.tmp/ultimate-long/logs/coverage.json']:
            (wd/p).parent.mkdir(exist_ok=True,parents=True)
            (wd/p).write_bytes(z.read(p))
        (wd/'src/fflogs').mkdir(parents=True)
        shutil.copy2(repo/'src/fflogs/gcd-actions.generated.ts',wd/'src/fflogs')
        for sks,gap,lost,expected in [(622,2469,False,'rejected'),(622,2470,False,'unknown'),
                 (622,2477,False,'conditional-complete-WAR-recast-pass'),
                 (640,2476,True,'conditional-complete-WAR-recast-pass'),(582,2476,False,'rejected')]:
            save(wd/'test.json',make(sks,gap,lost))
            subprocess.run(['node',str(script),'test.json','--output=answer.json'],cwd=wd,
                           stdout=subprocess.DEVNULL,check=True)
            r,=read(wd/'answer.json')['records']
            assert r['verdict']==expected
            output['tests'].append(dict(opening_sks=sks,gap_ms=gap,meal_removed=lost,verdict=r['verdict'],
                lower_ms=r['argmin']['tooltipMinimumMs'],projected_ms=r['argmin']['projectedMs']))
    return output
if __name__=='__main__':
    repo=Path(sys.argv[1] if len(sys.argv)>1 else '.').resolve()
    war=Path(sys.argv[2]) if len(sys.argv)>2 else repo/'docs/research/战士2.47完整装备池复核包.zip'
    logs=Path(sys.argv[3]) if len(sys.argv)>3 else repo/'docs/research/FFLogs绝境长轴筛选复核包.zip'
    print(json.dumps(run(repo,war,logs),indent=2))
