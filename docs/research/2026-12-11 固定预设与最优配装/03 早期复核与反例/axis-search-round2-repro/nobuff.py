"""Recompute two WAR 125 s research objectives on the archived equipment domain.

Requirements: Python 3.10+, NumPy and g++ with C++17. No API calls.
Run: python3 nobuff.py path/to/战士2.47完整装备池复核包.zip [results.json]
The two models are experimental. Neither is validated against live FF Logs.
The hash pins this script to the reviewed archive. Code from it is executed.
"""
import hashlib
import io
import json
import re
import subprocess
import sys
import tempfile
import textwrap
import zipfile
from collections import defaultdict
from fractions import Fraction as F
from pathlib import Path

HASH = "b6e29c3057b477eff447d98a1a1ceff110e36ffd8f89f1b84c87fcff1029f636"
blob = Path(sys.argv[1]).read_bytes()
if hashlib.sha256(blob).hexdigest() != HASH:
    raise ValueError("Wrong archive revision. Use the original repository ZIP.")
if not __debug__:
    raise RuntimeError("Verification requires Python assertions enabled.")
archive = zipfile.ZipFile(io.BytesIO(blob))
def read(path):
    return archive.read(path).decode()
def js(path):
    return json.loads(read(path))

domain = js("domain/domain.json")
axis = js("axis/axis.json")
events = [r for r in js("axis/champion-events.json")["rows"] if r["selected"]]
A = js("axis/champion-panel.json")
B = dict(A, DET=2988, DHT=1176)
names = "STR PDMG TEN DET CRT DHT SKS".split()
scale = 125 * 1000 * 1000000 * 4000
external = [r for r in events if "Devilment" in r["buffNames"]]
forced = [r for r in external if r["forceCrit"]]
assert (len(events),len(external),len(forced)) == (100,19,7)
for r in events:
    assert r["forceCrit"] == r["forceDhit"]
    has_tech = "Technical Finish" in r["buffNames"]
    assert has_tech == ("Devilment" in r["buffNames"])
    assert r["critBonusPermille"] == r["directBonusPermille"] == 200 * has_tech
    expected = 1100 if "Surging Tempest" in r["buffNames"] else 1000
    assert r["milliDamageMultiplier"] == expected * (105 if has_tech else 100) // 100
assert {(r["milliDamageMultiplier"],r["critBonusPermille"]) for r in axis["groups"]} == {(1000,0),(1100,0),(1155,200)}
groups = [dict(r, milliDamageMultiplier=min(1100,r["milliDamageMultiplier"]),
               critBonusPermille=0, directBonusPermille=0) for r in axis["groups"]]
def signature(r):
    return tuple(r[k] for k in ("potency","auto","forceCrit","forceDhit","milliDamageMultiplier"))
def grouped(seq):
    counts=defaultdict(int)
    for r in seq:
        counts[signature(r)]+=r.get("count",1)
    return counts
assert grouped(groups)==grouped([dict(r,milliDamageMultiplier=min(1100,r["milliDamageMultiplier"])) for r in events])

def damage(r,s,tech=False,dev=False):
    """Independent integer implementation of the archive's hit formula."""
    m=r["milliDamageMultiplier"]
    if not tech and "Technical Finish" in r["buffNames"]:
        m=m*100//105
    n=r["potency"]
    u=r["critBonusPermille"] if dev else 0
    v=r["directBonusPermille"] if dev else 0
    t=200*(s["CRT"]-420)//2780
    x=n*(100+190*(s["STR"]-440)//440)//100
    x=x*(1000+140*(s["DET"]-440)//2780+r["forceDhit"]*(140*(s["DHT"]-420)//2780))//1000
    x=x*(1000+112*(s["TEN"]-420)//2780)//1000
    w=s["PDMG"]+46
    if r["auto"]: w=w*s["DLY"]//3000
    x=x*w//100
    if r["auto"]: x=x*(1000+130*(s["SKS"]-420)//2780)//1000
    x=max(1,x+int(n<100))
    C=(1400+t)*(1000+(400+t)*u//1000) if r["forceCrit"] else 1000000+min(1000,t+50+u)*(400+t)
    H=5*(1000+v//4) if r["forceDhit"] else 4000+min(1000,550*(s["DHT"]-420)//2780+v)
    return x*C*H*m

def score(s,tech=False,dev=False):
    return F(sum(damage(r,s,tech,dev) for r in events),scale)

def mismatch(s):
    """Only on the 7 forced hits, divide by an unrounded crit-rate bonus.
    Apply the printed 6.2 ratio without rounding to the rounded simulator damage.
    Since floor-to-thousandths <= exact, no-external score is an upper bound.
    """
    k=(s["CRT"]-420)*200//2780
    rounded=F(1000+(400+k)*200//1000,1000)
    exact=1+F((400+k)*200,1000000)
    return F(sum(damage(r,s) for r in forced),scale)*(rounded/exact-1)

slots=domain["slots"]
rings=[sl["candidates"] for sl in slots if sl["name"] in ("ring","ring2")]
def ring_signature(pool):
    return [(r["stats"],r["itemId"],r["isUnique"]) for r in pool]
assert ring_signature(rings[0])==ring_signature(rings[1])
assert sum(len(s["candidates"]) for s in slots)==3558 and len(domain["foods"])==17
def panel(line):
    vals=list(map(int,line.split()))
    assert len(vals)==19
    food=next(f for f in domain["foods"] if f["id"]==vals[0])
    picks=[sl["candidates"][idx] for sl,idx in zip(slots,vals[1:12])]
    rr=[pk for sl,pk in zip(slots,picks) if sl["name"] in ("ring","ring2")]
    assert rr[0]["itemId"]!=rr[1]["itemId"] or not any(pk["isUnique"] for pk in rr)
    coords={}
    for name in names+["DLY"]:
        raw=domain["baseStats"].get(name,0)+sum(pk["stats"].get(name,0) for pk in picks)
        bonus=food["bonuses"].get(name,{})
        coords[name]=raw+min(bonus.get("cap",0),raw*bonus.get("numerator",0)//bonus.get("denominator",1))
    assert [coords[k] for k in names]==vals[-7:] and coords["DLY"]==3360 and 613<=coords["SKS"]<=697
    return coords
def same(s,q):
    return all(s[n]==q[n] for n in names+["DLY"])

def rational(v):
    return dict(exact=str(v),dps=float(v))
def pair(f):
    a,b=f(A),f(B)
    return dict(A=rational(a),B=rational(b),delta_A_minus_B=rational(a-b))
# Explicit split of all observed hit types for WAR's Technique/Devilment fixture.
# Pure % gains divide out of the total kept by the actor, so no log rounding.
# No external gains given by a WAR. No self-rate buff or rate cap in this fixture.
def directly_allocated(s):
    k=(s['CRT']-420)*200//2780
    c,d=F(1400+k,1000),F(5,4)
    p0,q0=F(50+k,1000),F((s['DHT']-420)*550//2780,1000)
    p,q=p0+F(1,5),q0+F(1,5)
    assert p<=1 and q<=1
    M=F(105,100)
    ex=F(0)
    for crit in (0,1):
        for direct in (0,1):
            prob=(p if crit else 1-p)*(q if direct else 1-q)
            # Fraction of the realized hit actor keeps after redistributing all external gains
            # from external percent, crit rate and DH rate groups in each component.
            keep=(p0/p+(1-p0/p)/c if crit else 1)*(q0/q+(1-q0/q)/d if direct else 1)/M
            ex+=prob*c**crit*d**direct*keep
    factor=M*(1+p*(c-1))*(1+q*(d-1))
    assert ex*M==(1+p0*(c-1))*(1+q0*(d-1))
    forced_multiplier=M*(1+(c-1)*(p-p0))*(1+(d-1)*(q-q0))
    total=F(0)
    for r in events:
        raw=damage(r,s,True,True)
        if 'Devilment' not in r['buffNames']:total+=raw
        elif r['forceCrit']:total+=raw/forced_multiplier
        else:total+=raw*M*ex/factor
    return total/scale

def sensitivity():
    old=[panel(l) for l in read("search/certrows-7500.txt").splitlines()]
    assert len(set(tuple(s[n] for n in names) for s in old))==len(old)==459
    assert all(any(same(p,q) for p in old) for q in (A,B))
    assert all(directly_allocated(s)==score(s)+mismatch(s) for s in old)
    ranked=sorted([(score(s),i,mismatch(s)) for i,s in enumerate(old)],reverse=True)
    flips=[(i,j) for n,(a,i,c) in enumerate(ranked) for b,j,d in ranked[n+1:] if a>b and a+c<b+d]
    def case(i):
        p=old[i]
        return dict(row_1_based=i+1,stats=p,no_external=rational(score(p)),
                    denominator_mismatch=rational(score(p)+mismatch(p)))
    return dict(old_projections=len(old),unordered_pairs=len(old)*(len(old)-1)//2,
                strict_reversals=len(flips),example=[case(i) for i in flips[0]])

# Reuse the archived weight proposal, integer AM-GM certifier, packing and
# C++ convolution. Only their archive IO, original seed and original buffs change.
def propose(lb):
    src=read("search/cost.py")
    env=dict(seed=[A[k] for k in names],group=groups,LB=lb)
    exec(src[src.index("import math"):src.index("R=Path")]+
         src[src.index("# Integer stat weights"):src.index("def projections()")],env)
    result=[]
    for lo in range(420,3740,200):
        hi=min(3739,lo+199)
        at=list(env["seed"])
        at[4]=(lo+hi)/2
        w=env["weights"](at)
        price=env["cost_floor"](w,[lo,420,613],[hi,2641,697])
        result.append(dict(low=lo,high=hi,weights=w,threshold=price))
    return result
def verify(prices,lb):
    src=read("review/cost_check.py")
    env={}
    exec(src[src.index("import json"):src.index("from polybound")]+
         "def verify(d,ax,prices,L):\n"+src[src.index("    keys=defaultdict"):src.index("    L=3472482")]+
         src[src.index("    lim=lambda"):src.index("    result=dict")]+"    return fixed,count\n",env)
    return env["verify"](domain,dict(groups=groups),prices,lb)
def pack(bands):
    src=read("search/pack.py")
    out=io.StringIO()
    env=dict(dom=domain,names=names,bands=bands,group=groups,out=out)
    exec(textwrap.dedent(src[src.index("        def line("):src.index("if __name__")]),env)
    return out.getvalue()
def experiment(work,use_mismatch):
    objective=lambda s:score(s)+(mismatch(s) if use_mismatch else 0)
    lb=int(125*objective(A))
    prices=propose(lb)
    bands,count=verify(prices,lb)
    assert count==277635
    (work/"input").write_text(pack(bands),encoding="ascii")
    p=subprocess.run([str(work/"project"),str(work/"input"),str(work/"output"),str(lb)],
                     capture_output=True,text=True,check=True)
    metrics={k:int(v) for k,v in re.findall(r"(bands|transitions|terminal|shortlisted-projections|peak) (\d+)",p.stderr)}
    left=[]
    for line in (work/"output").read_text().splitlines():
        s=panel(line)
        assert directly_allocated(s)==score(s)+mismatch(s)
        left.append(dict(stats=s,food_and_11_indices=list(map(int,line.split()[:12])),value=rational(objective(s))))
    left.sort(key=lambda z:F(z["value"]["exact"]),reverse=True)
    assert same(left[0]["stats"],B) and same(left[1]["stats"],A)
    assert objective(B)>objective(A)>F(lb,125)
    return dict(lower_total_floor=lb,source="A",cells=count,certified_bands=bands,metrics=metrics,
                remaining_projections=left,proof="B first, A second by distinct score. Other ranks are not certified.")
result=dict(archive_sha256=HASH,scope="WAR 2.47, 125 s, 750-795, no party stat bonus. Both objectives are models, not FF Logs parity.",
            slot_order=[sl["name"] for sl in slots],selected=len(events),external=len(external),forced_external=len(forced),
            published_ratio_on_simulator_damage=pair(directly_allocated),both=pair(lambda s:score(s,True,True)),technical_only=pair(lambda s:score(s,True,False)),
            no_external=pair(score),denominator_mismatch=pair(lambda s:score(s)+mismatch(s)),sensitivity=sensitivity())
with tempfile.TemporaryDirectory() as folder:
    work=Path(folder)
    (work/"project.cpp").write_bytes(archive.read("search/project.cpp"))
    subprocess.run(["g++","-std=c++17","-O3",str(work/"project.cpp"),"-o",str(work/"project")],check=True)
    result["full_no_external"]=experiment(work,False)
    result["full_denominator_mismatch"]=experiment(work,True)
out_path=Path(sys.argv[2]) if len(sys.argv)>2 else Path(__file__).with_name("results.json")
out_path.write_text(json.dumps(result,indent=2,ensure_ascii=False)+"\n",encoding="utf8")
print(out_path)
