"""Usage: python check-dot.py <path to 全职业同轴配装复核包.zip>
Reproduce one fixed SCH replay, changing only the target's periodic clock.
Uses the archive's expected per-event values as decimal rationals, not live game logs.
"""
from collections import defaultdict
from fractions import Fraction as Q
from pathlib import Path
from zipfile import ZipFile
import hashlib, json, math, sys

def read_case(src):
    digest = hashlib.sha256(src.read_bytes()).hexdigest()
    assert digest == 'a6171e2585fff920d4b3acb501cb5ad0ab7ce071cf7d2345a379b1b1246e5629'
    with ZipFile(src) as z:
        raw = json.loads(z.read('axis-universal/roster/gear/replays.json'), parse_float=Q)
    sch = next(j for j in raw['job'] if j['jobId']=='SCH')
    c = sch['candidates'][0]
    assert raw['seconds']==125 and c['axisLabel']=='Delay dot to 6s' and c['mainGcd']==Q('2.45')
    return c

def us(x):
    return math.floor(x*1_000_000 + Q(1,2))

def project(c, phase_ms):
    # Agrees with replay-sims.ts lines 69–82 at phase zero.
    direct = [r for r in c['rows'] if (r['potency'] or 0)>0 and 0<=r['land']<125]
    streams = defaultdict(list)
    for row in c['rows']:
        if row['dot']:
            streams[(row['source'],row['dot']['id'])].append(row)
    windows = []
    for apps in streams.values():
        apps.sort(key=lambda a:(a['land'],a['i']))
        for i, a in enumerate(apps):
            start = us(a['land'])
            end = min(us(125),us(a['land']+a['dot']['duration']))
            if i+1<len(apps):
                end = min(end,us(apps[i+1]['land']))
            if start>=end:
                continue
            ticks = [t/1e6 for t in range(phase_ms*1000,us(125),us(3)) if start<=t<end]
            windows.append((a,start,end,ticks))
    return direct,windows

def report(c,phase_ms):
    direct,windows = project(c,phase_ms)
    total = sum(r['direct'] for r in direct)
    result = []
    counts = defaultdict(list)
    for a,start,end,ticks in windows:
        counts[a['name']].append(len(ticks))
        result.append(dict(dot=a['name'],start=start/1e6,end_exclusive=end/1e6,
                           crit_bonus=float(a['effect']['alpha']),unit=float(a['dot']['perTick']),ticks=ticks))
        total += len(ticks)*a['dot']['perTick']
    if not phase_ms:
        assert abs(total/125-c['axisDps'])<Q('0.0000001')
    return dict(phase_ms=phase_ms,direct_count=len(direct),counts=counts,dps=float(total/125),windows=result)

if __name__ == '__main__':
    case = read_case(Path(sys.argv[1]))
    results = [report(case,p) for p in [0,2200,2500]]
    assert [r['counts']['Biolysis'] for r in results]==[[10,10,10,9],[10,9,10,9],[9,10,10,9]]
    assert all(r['counts']['Baneful Impaction']==[5] for r in results)
    out = dict(job='SCH',seconds=125,gcd=float(case['mainGcd']),label=case['axisLabel'],stats=case['stats'],
               archive_dps=float(case['axisDps']),results=results)
    print(json.dumps(out,ensure_ascii=False,indent=2))
