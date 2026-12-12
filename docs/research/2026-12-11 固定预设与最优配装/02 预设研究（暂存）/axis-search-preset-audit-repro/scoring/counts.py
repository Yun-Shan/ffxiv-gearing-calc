import json,collections
from pathlib import Path
a=json.loads(Path('job-clocks.json').read_bytes())['jobs']
def summarize(p):
    return dict(n=len(p),starts_or_snapshots=sum('ActionTimes'in x['changed'] or 'Snapshots'in x['changed'] for x in p),
        different_sequence=sum('Actions' in x['changed'] for x in p),
        different_weights=sum(x['signatureChanged'] for x in p),
        diff_7_0_or_7_2=sum(x['windowChanged'] for x in p),
        any_diff_0_12=sum(bool(x['sensitiveAtDeciseconds']) for x in p))
def table(p):return dict(all=summarize(p),both_clean=summarize([x for x in p if not any(x['warnings'])]))
jobs={x['jobId']:table(x['allFullMeldPairs']) for x in a}
total=table(sum([j['allFullMeldPairs'] for j in a],[]))
# Increasing n=1000-q by 2000 increases centiseconds by exactly 5*m.
# Enumerate two full periods, so every interior fiber occurs at least once.
limits={m:max(collections.Counter(n*2500//1000*m//1000 for n in range(4000)).values()) for m in [100,87,85,80]}
assert total['all']['n']==483
assert total['both_clean']['different_weights']==0
print(total,limits)
Path('counts.json').write_text(json.dumps(dict(jobs=jobs,total=total,maxQCount=limits),indent=2))
