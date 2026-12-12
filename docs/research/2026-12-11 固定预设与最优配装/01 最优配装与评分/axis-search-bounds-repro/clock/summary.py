"""Aggregate fixed in-combat start times. All time deltas are in microseconds."""
from pathlib import Path
import json
jobs=json.loads(Path('anchored.json').read_bytes())['jobs']
def counts(pairs):
    same=[p for p in pairs if p['ok']]
    healers=[p for p in pairs if p.get('offsetTest') and p['observed']]
    adjusted=[q for p in healers if (q:=p['offsetTest'])['clean'] and q['startBoth'] and q['alignment']['locked'] and q['alignment']['opening']]
    return dict(n=len(pairs),clean=sum(p['observed'] for p in pairs),matched=len(same),
      directly_observed_inputs_and_outputs=sum(p['allRecorded'] for p in same),
      snapshots_or_land_changed=sum(bool(p['anchored']['changes'])for p in same),
      shifted_autos=sum(p['anchored']['autos']for p in same),
      groups_changed=sum(p['anchored']['group'] for p in same),
      before_hold_fixed_window=sum(p['raw']['fixedBuff'] for p in same),
      after_hold_fixed_window=sum(p['anchored']['fixedBuff'] for p in same),
      after_hold_any_window=sum(bool(p['anchored']['scan']) for p in same),
      offset_tests=len(healers),offset_matches=len(adjusted),
      offset_group_changes=sum(q['alignment']['group'] for q in adjusted),
      offset_window_changes=sum(q['alignment']['fixedBuff'] for q in adjusted),
      offset_scan_changes=sum(bool(q['alignment']['scan']) for q in adjusted))
out=dict(jobs={j['jobId']:counts(j['pairs']) for j in jobs},total=counts([p for j in jobs for p in j['pairs']]))
assert all(k['selfMatch'] for j in jobs for k in j['anchors'])
out['templates']=sum(len(j['anchors']) for j in jobs)
assert out['total']['matched']==193 and out['total']['offset_matches']==8
out['short']={j['jobId']:[r['shift']for r in j['rows']]for j in json.loads(Path('strict5.json').read_bytes())['jobs']}
Path('summary.json').write_text(json.dumps(out,ensure_ascii=False,indent=2))
print(out['total'],out['short'])
