import json,sys,hashlib,collections,math
from pathlib import Path
from collections import Counter,defaultdict
src=Path(sys.argv[1])
inputs=json.loads(Path(str(src)+'.input.json').read_bytes())
T=inputs['duration']*10**6
def pack(v):
 return json.dumps(v,ensure_ascii=False,separators=(',',':'))
def detail(r):
 a=r['rows']
 # Compare only the fixed landing window. Record in-window starts even if the final hit misses.
 player=[e for e in a if e[2]in('gcd','other')and e[3]<T]
 hit=[e for e in a if e[6] and 0<=e[5]<T]
 hitseq=[[e[0],e[1],e[2]] for e in hit if e[2]!='aa' and e[2]!='pet']
 seq=[[e[0],e[1],e[2]]for e in player]
 start=[e[3] for e in player]
 pull=next((e for e in a if e[6] and e[5]==0),None)
 opened=[e[3]for e in player if e[3]<0]
 tick=[];expos=[];streams=defaultdict(list)
 def key(e,dot=False):
    return [e[0],e[1],e[2],e[7],e[14][1] if dot else e[6],e[8] if not dot else False,e[9] if not dot else False,e[10],e[11],e[12],e[13],dot,e[16]]
 for e in a:
    if e[14] and e[5]<T:streams[(e[2],e[14][0])].append(e)
 for stream in streams.values():
    stream.sort(key=lambda e:e[5])
    for i,e in enumerate(stream):
        last=min(T,e[5]+round(e[14][2]*1e6),stream[i+1][5] if i+1<len(stream)else T)
        dur=max(0,last-max(0,e[5]))
        first=max(0,(e[5]+2999999)//3000000*3000000)
        n=len(range(first,last,3000000))
        tick.append([key(e,True),n])
        expos.append([key(e,True),dur])
 # Key includes full per-action attribution. Count periodic ticks by application, don't let gains and losses cancel.
 hitkey=sorted(pack(key(e))for e in hit)
 pet=sorted([e[0],e[1]]for e in hit if e[2]=='pet')
 coverage=sorted(pack([key(e),e[15]]) for e in hit)
 timed=[[e[0],e[1],e[2],e[3],e[4],e[5]]for e in a if e[3]<T]
 return dict(seq=seq,hitseq=hitseq,hitkey=hitkey,pet=pet,aa=sum(e[2]=='aa' for e in hit),tick=tick,expos=expos,coverage=coverage,timed=timed,start=start,pull=pull[3]if pull else None,opened=opened,pullseen=bool(pull),gcd=sum(x[2]=='gcd'for x in player),direct=len(hit),landgcd=sum(e[2]=='gcd'for e in hit))
def counts(x):return [x[k]for k in ['gcd','landgcd','direct','aa']]+[len(x['pet']),sum(n for a,n in x['tick'])]
def reason(x,y):
 tags=[]
 for n in ['gcd','landgcd','seq','hitseq','aa','pet','tick','hitkey','coverage','expos','start','timed']:
    if x[n]!=y[n]:tags.append(n)
 return tags
def compare(x,y):
 z=reason(x,y)
 cut=max(len(x['opened']),len(y['opened']))
 rest=[b-a for a,b in zip(x['start'][cut:],y['start'][cut:])]
 first=next((i for i,(a,b)in enumerate(zip(x['seq'],y['seq']))if a!=b),min(len(x['seq']),len(y['seq'])))
 dx=lambda seq:next(([i,a,b]for i,(a,b) in enumerate(zip(x[seq],y[seq])) if a!=b),[min(len(x[seq]),len(y[seq])),x[seq][len(y[seq]):len(y[seq])+1],y[seq][len(x[seq]):len(x[seq])+1]])
 ex={}
 if 'seq'in z:ex['actions']=dx('seq')
 if 'hitseq' in z:ex['hits']=dx('hitseq')
 if 'tick'in z:ex['ticks']=dx('tick')
 if 'timed'in z:ex['firstTime']=dx('timed')
 if 'expos'in z:ex['dotDurationUs']=[sum(t[1]for t in i['expos'])for i in (x,y)]
 if not 'seq'in z:ex['laterDriftUs']=[min(rest,default=0),max(rest,default=0)]
 return dict(changes=z,example=ex)
def classify(tags,warnings):
 if warnings:return 'warning'
 if any(z in tags for z in ['gcd','landgcd','seq','hitseq','aa','pet','tick','hitkey']):return 'split'
 if 'coverage'in tags:return 'buffList'
 if 'timed' not in tags:return 'same'
 return 'timing'
def aggregate(entries):
 sample=[]
 for r,x in entries:
    dif=compare(entries[0][1],x)
    sample.append(dict(q=r['q'],speed=r['s'],warnings=r['warnings'],counts=counts(x),pull=x['pull'],**dif))
 tags=sorted(set(t for rec in sample for t in rec['changes']))
 candidates=any(rec['warnings'] for rec in sample) or any(not x['pullseen']for r,x in entries)
 kind=classify(tags,candidates)
 timing='identical'
 if 'timed'in tags:
    if 'seq'in tags:timing='order'
    elif 'start' not in tags:timing='sameStarts'
    elif all(v['example']['laterDriftUs']==[0,0]for v in sample):timing='openerOnly'
    elif all(v['example']['laterDriftUs'][0]==v['example']['laterDriftUs'][1] for v in sample):timing='constantDrift'
    else:timing='variableDrift'
 return dict(kind=kind,timing=timing,changes=tags,records=sample)
groups=defaultdict(list)
previous={}
n=0
for r in map(json.loads,src.open()):
 k=r['job'],r['g'],r['label']
 groups[k].append((r,detail(r)));n+=1
cases=[]
for (j,g,label),data in sorted(groups.items()):
 control=sorted([(r,d)for r,d in data if not r['real']],key=lambda pair:pair[0]['q'])
 real=sorted([(r,d)for r,d in data if r['real']],key=lambda pair:pair[0]['s'])
 assert len(control)==len([e for e in inputs['byJob'][j]['record']if e['g']==g]),(j,g,label)
 assert real
 cross=[]
 for r,x in real:
    a,b=next((r1,y) for r1,y in control if r1['q']==r['q'])
    tags=reason(b,x)
    if tags or a['warnings']!=r['warnings']:cross.append([r['s'],tags, a['warnings']!=r['warnings']])
 cases.append(dict(job=j,g=g,label=label,main=control[0][0]['main'],control=aggregate(control),real=aggregate(real),cross=cross))
out=dict(duration=inputs['duration'],runs=n,cases=cases)
Path(sys.argv[2]).write_text(json.dumps(out,indent=1,ensure_ascii=False))
for scope,subset in [('all',cases),('main',[r for r in cases if r['main']]),('multiReal',[r for r in cases if len(r['real']['records'])>1])]:
 print(scope,len(subset),sum(len(c['control']['records']) for c in subset),sum(len(c['real']['records']) for c in subset))
 for group in ['control','real']:
    print(group,Counter(c[group]['kind']for c in subset),Counter(c[group]['timing'] for c in subset if c[group]['kind']=='timing'),Counter(n for c in subset if c[group]['kind']not in ('warning','same') for n in c[group]['changes']))
 print('cross',sum(bool(c['cross'])for c in subset))
for j in inputs['byJob']:
 cs=[c['control'] for c in cases if c['job']==j]
 print(j,len(cs),dict(Counter(c['kind']for c in cs)),dict(Counter(c['timing']for c in cs if c['kind']=='timing')))
