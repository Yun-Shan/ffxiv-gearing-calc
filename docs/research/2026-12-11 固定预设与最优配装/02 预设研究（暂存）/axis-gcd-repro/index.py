"""Produce the sortable decision register. Read raw simulations only for short, human-readable witnesses."""
from collections import Counter,defaultdict
import json,csv
from pathlib import Path
def load(p):return json.loads(Path(p).read_bytes())
def gstr(g):return '%.2f'%(g/100)
def index_key(j,g,label):return (j,g,label)
def timing(s):
 return {'identical':'一致','constantDrift':'开战后等量偏移','variableDrift':'战斗内不等量偏移','sameStarts':'起手相同','order':'动作序列变化','openerOnly':'仅预读起手变化'}[s]
def opp(t):
 return ','.join({'timed':'时刻','start':'起手','gcd':'GCD起手数','landgcd':'GCD有效命中数','seq':'动作序列','hitseq':'命中序列','aa':'普攻数','pet':'召唤物','tick':'逐段跳数或快照','hitkey':'伤害参数或命中集合','coverage':'状态列表','expos':'DoT区间权重'}[v]for v in t)or '未见差异'
def short(s):return {'same':'一致','timing':'时序差异','split':'结构或计分差异','warning':'待核查','buffList':'状态列表差异'}[s]
def classif(c,fix):
 x=c['control']
 if x['kind']=='warning':return 'E 核查告警'
 if len(x['records'])==1:return 'A0 仅一细档'
 if x['kind']=='same':return 'A1 时序一致'
 if fix and not fix.get('skip') and not fix['tests'][0]['fail']:
    return 'B 固定慢档表可共用'
 if x['kind']=='timing':return 'C1 时刻变化待核'
 if x['kind']=='buffList':return 'C2 自身状态待核'
 if set(x['changes']).issubset({'gcd','seq','start','timed','expos'})and all('seq' not in r['changes'] or not r['example']['actions'][1] for r in x['records']):return 'C3 尾部多起手待核'
 return 'D 逐档检查'
def fixed(f):
 if not f:return ''
 if f.get('skip'):return '有告警，未测试'
 assert all(not any(t['from']==v['to'] for v in t['fail']) for t in f['tests'])
 assert not f['tests'][0]['fail']
 return '可共用' if not f['tests'][-1]['fail']else '不可共用'
witness={};top=[];totals={};byCase=defaultdict(list)
for t in [125,120,180]:
 suffix=str(t) if t!=125 else ''
 data=load(f'result{suffix}.json')
 domain=load(f'raw{suffix}.ndjson.input.json')['byJob']
 fixedRows=load(f'fixed{suffix}.json')
 cross={(x['jobId'],x['g']):x for x in fixedRows if x['pool']=='control'}
 assert len(data['cases'])==1063 and data['runs']==7437
 assert all(not c['cross'] for c in data['cases'])
 cats=Counter()
 for c in data['cases']:
    k=(c['job'],c['g'],c['label'])
    j,g,l=k
    rec=domain[j]
    x=c['control']
    qrange=[a for a in rec['record']if a['g']==g]
    assert [v['min']for v in qrange]==[r['speed']for r in x['records']]
    qstr=' / '.join(str(v['min'])+'–'+str(v['max']) for v in qrange)
    rstr=' / '.join(str(v['speed'])for v in c['real']['records'])
    fix=cross.get((j,g))
    decision=classif(c,fix)
    cats[decision]+=1
    vals=lambda i:' / '.join(str(r['counts'][i]) for r in x['records'])
    note=' | '.join(sorted({v for r in x['records']for v in r['warnings']}))
    top.append([t,j,gstr(g),l,decision,rec['sp'],qstr,timing(x['timing']),opp(x['changes']),*map(vals,range(6)),fixed(fix),rstr,short(c['real']['kind']) if len(c['real']['records'])>1 else '仅一面板',note])
    byCase[k].append(decision[:1])
 totals[t]=dict(sorted(cats.items()))
 print(t,totals[t])
 # Verify that removing the extra WHM tail really removes only hits beyond the window.
 examples=defaultdict(list)
 for r in map(json.loads,open('raw'+suffix+'.ndjson')):
    j,g,l=r['job'],r['g'],r['label']
    if j=='WHM'and t==125 and g==237 and l!='Redot at 18s'and not r['real']:
        tail=[e for e in r['rows']if e[2]=='gcd'and e[3]<125000000 and e[5]>=125000000]
        if len(tail):assert len(tail)==1 and tail[0][1]in ('Glare III','Glare IV')
    if r['real'] and (t,j,g)in [(125,'WHM',237),(125,'SAM',207),(125,'GNB',248),(180,'SAM',213),(180,'VPR',204)]and (r['main']or j=='SAM'):
        examples[j].append(r)
 witness[str(t)]=examples
with open('axis-gcd-presets.csv','w',encoding='utf-8-sig',newline='')as f:
 w=csv.writer(f)
 w.writerow(['时长秒','职业','实战GCD秒','预设标签','开发判定','主速度','速度范围（按细档排列）','原生时序','原生差异（同标签）','GCD起手数','有伤害的GCD落地数','直接伤害记录数含普攻','普攻命中数','召唤物命中数','持续伤害总跳数','最快档固定表覆盖全部细档','实物面板速度','实物对照','模拟告警'])
 w.writerows(sorted(top,key=lambda r:([125,120,180].index(r[0]),'DCBEA'.index(r[4][0]),r[1],-float(r[2]),r[3])))
p=Path('witness.json')
p.write_text(json.dumps(witness,ensure_ascii=False,indent=1))
totals['changed']=sum(len(set(x))>1 for x in byCase.values())
print('changed',totals['changed'])
Path('totals.json').write_text(json.dumps(totals,ensure_ascii=False,indent=2))
