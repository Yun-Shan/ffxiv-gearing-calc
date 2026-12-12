/** Run one fixed preset per job; use fresh sim for each call (no cross-stat cache). */
import {readFileSync,writeFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {createHash} from 'node:crypto'
import assert from 'node:assert/strict'
import {finalizeStats} from '@xivgear/xivmath/xivstats'
import {RawStats} from '@xivgear/xivmath/geartypes'
import {getLevelStats,getClassJobStats,RACE_STATS} from '@xivgear/xivmath/xivconstants'
import {BuffSettingsManager} from '@xivgear/sims/common/party_comp_settings'
const [repo,sets,out]=process.argv.slice(2)
const data=JSON.parse(readFileSync(sets))
const bin=readFileSync(resolve(repo,'src/data/generated-data.bin'))
globalThis.__FFXIV_GENERATED_DATA_BINARY__=bin
const hash=x=>createHash('sha256').update(x).digest('hex')
assert.equal(hash(bin),data.sha256)
const imp=path=>import(pathToFileURL(resolve(repo,'src/domain/'+path+'.ts')).href)
const [{calculateFixedGearset},{gcdCentisecondsForSpeed,combatGcdModifier}]=await Promise.all([imp('fixed-gearset'),imp('gcd')])
const catalog={
 PLD:['tank/pld/pld_sheet_sim','pldSpec'],WAR:['tank/war/war_sheet_sim','warSpec'],DRK:['tank/drk/drk_sheet_sim','drkSpec'],GNB:['tank/gnb/gnb_sheet_sim','gnbSpec'],
 MNK:['melee/mnk/mnk_sim','mnkSpec','solar lunar'],DRG:['melee/drg/drg_sim','drgSpec'],NIN:['melee/nin/nin_lv100_sim','ninSpec'],SAM:['melee/sam/sam_lv100_sim','samSpec','2.14 GCD Rotation'],RPR:['melee/rpr/rpr_sheet_sim','rprSheetSpec'],VPR:['melee/vpr/vpr_sheet_sim','vprSheetSpec'],
 MCH:['ranged/mch/mch_sheet_sim','mchSheetSpec'],
 WHM:['healer/whm_new_sheet_sim','whmNewSheetSpec','Normal DoT'],SCH:['healer/sch_sheet_sim','schNewSheetSpec','Normal DoT'],AST:['healer/ast_sheet_sim','astNewSheetSpec','Normal DoT'],SGE:['healer/sge_sheet_sim_mk2','sgeNewSheetSpec','Normal DoT'],BLM:['caster/blm/blm_sheet_sim','blmSpec']
}
const us=s=>Math.round(s*1e6)
const eq=(a,b)=>JSON.stringify(a)===JSON.stringify(b)
const q=x=>Math.floor(130*(x-420)/2780)
const nonAA=r=>r.filter(a=>!a.auto&&a.l>=0&&a.l<125e6)
const tracked=['Actions','ActionTimes','Snapshots','AutoTime','DoTland','Seq','Time','Snap','Cast','Land','DoT','Auto','Buffs','Selected','AAamount','Tick']
const features={
 Actions:r=>nonAA(r).map(a=>a.id),ActionTimes:r=>nonAA(r).map(a=>a.t),Snapshots:r=>nonAA(r).map(a=>a.s),AutoTime:r=>r.filter(a=>a.auto&&a.land).map(a=>a.l),DoTland:r=>nonAA(r).filter(a=>a.dot).map(a=>[a.id,a.l]),
 Seq:r=>r.map(a=>a.id),Time:r=>r.map(a=>a.t),Snap:r=>r.map(a=>a.s),Cast:r=>r.map(a=>a.s-a.t),Land:r=>r.map(a=>a.l),
 DoT:r=>r.filter(a=>a.dot).map(a=>[a.id,a.l]),Auto:r=>r.filter(a=>a.auto).map(a=>a.l),
 Buffs:r=>r.map(a=>a.buffs),Selected:r=>r.filter(a=>a.land).map(a=>a.id),
 AAamount:r=>r.filter(a=>a.auto&&a.land).map(a=>a.value),
 Tick:r=>r.filter(a=>a.dot).map(a=>a.dot)
}
function diff(x,y){
 const a=x.rows,b=y.rows,changed=tracked.filter(k=>!eq(features[k](a),features[k](b)))
 const ids=['id','t','s','l','buffs','land']
 const first=idx=>idx<0?undefined:{index0:idx,lo:a[idx],hi:b[idx]}
 const m=Math.max(a.length,b.length)
 const firstWhen=f=>first(Array.from({length:m},(_,i)=>i).findIndex(i=>!a[i]||!b[i]||f(a[i],b[i])))
 const actionDiff=()=>{
   const l=nonAA(a),h=nonAA(b)
   for(let i=0;i<Math.max(l.length,h.length);i++){
     if(!l[i]||!h[i]||ids.some(k=>!eq(l[i][k],h[i][k])))return {index0:i,lo:l[i],hi:h[i]}
   }
 }
 const minorDiff=()=>{
   const l=nonAA(a),h=nonAA(b)
   for(let i=0;i<Math.min(l.length,h.length);i++){
     if(l[i].id!==h[i].id)return
     if(l[i].s-l[i].t!==h[i].s-h[i].t)return {index0:i,lo:l[i],hi:h[i]}
   }
 }
 const rowDiff=firstWhen((l,h)=>ids.some(k=>!eq(l[k],h[k])))
 const idDiff=firstWhen((l,h)=>l.id!==h.id)
 const aaDiff=firstWhen((l,h)=>l.auto&&h.auto&&l.value!==h.value)
 const dotDiff=firstWhen((l,h)=>l.dot&&h.dot&&l.dot!==h.dot)
 return {lo:x.speed,hi:y.speed,crt:[x.crt,y.crt],changed,actionDiff:actionDiff(),minorDiff:minorDiff(),rowDiff,idDiff,aaDiff,dotDiff}
}
// Fingerprint of archived hit functions, phase zero. Diagnostics only, no proof of feasibility.
function digest(rows) {
   const groups=new Map(), byDot=new Map(), contact=[]
   const add=(r,dot)=>{
     const v=r.f,sc=dot?[]:v.scale
     const sk=r.auto||sc.includes('Add Skill Speed Multiplier')||(dot&&v.type==='Weaponskill')
     const response=[dot?v.dot.p:v.p,r.auto,!dot&&v.crit,!dot&&v.dhit,sc,sk?'SKS':dot?'SPS':'-',v.a,v.b,v.mult]
     const key=JSON.stringify(response)
     contact.push([key,r.s]);groups.set(key,(groups.get(key)??0)+1)
   }
   for(const r of rows){
     if(r.land)add(r,false)
     const dot=r.f.dot
     if(!dot)continue
     const key=JSON.stringify([r.f.src,dot.id])
     if(!byDot.has(key))byDot.set(key,[])
     byDot.get(key).push(r)
   }
   const ticks={}
   for(const list of byDot.values())for(const [i,r] of list.entries()){
     const last=Math.min(125e6,r.l+r.f.dot.duration*1e6,list[i+1]?.l??Infinity)
     for(let t=Math.max(0,Math.ceil(r.l/3e6)*3e6);t<last;t+=3e6){
       add(r,true)
       ticks[r.name]=(ticks[r.name]??0)+1
     }
   }
   const keyed=rows=>hash(JSON.stringify(rows.sort()))
   const windows=[7e6,7.2e6]
   const inWindow=(time,width)=>contact.filter(([k,s])=>s>=time&&s<time+width).map(([k])=>k)
   const incoming=windows.map(x=>keyed(inWindow(x,20e6)))
   const starts=Array.from({length:121},(_,i)=>i*100000)
   return {signature:keyed([...groups.entries()]),ticks,incoming,scan:starts.map(t=>keyed(inWindow(t,20e6)))}
}
const result={version:'XIVGear 3515071d29985aae7e8fbd9ae795d546d72a2ef5',time:125,level:100,partyBonus:0,potion:false,external:[],cutoff:'lax-gcd, landing [0,125), integer us',jobs:[]}
const debug=console.error
console.debug=console.log=()=>{}
for(const j of data.jobs.filter(j=>catalog[j.jobId])){
 const {jobId,jobSchema:sch,candidates}=j,[path,field,label='Unnamed #1']=catalog[jobId]
 const spec=(await import('@xivgear/sims/'+path))[field]
 const m=sch.statModifiers
 const job={...getClassJobStats(jobId),jobStatMultipliers:{strength:m.STR,dexterity:m.DEX,intelligence:m.INT,mind:m.MND,vitality:m.VIT,piety:m.PIE,hp:m.hp}}
 const sp=sch.stats.includes('SKS')?'SKS':'SPS',mod=combatGcdModifier(jobId,100,sch.gcdModifier)
 const gcd=x=>gcdCentisecondsForSpeed(x,{sub:420,div:2780},mod)
 const fixed=gears=>calculateFixedGearset({jobId,jobLevel:100,foodId:49240,gears})
 const base=fixed(candidates[0].gears)
 assert.deepEqual(base.stats,candidates[0].stats)
 async function run(s){
   const raw=new RawStats({strength:s.STR??0,dexterity:s.DEX??0,intelligence:s.INT??0,mind:s.MND??0,vitality:s.VIT,crit:s.CRT,determination:s.DET,dhit:s.DHT,tenacity:s.TEN??420,skillspeed:s.SKS??420,spellspeed:s.SPS??420,piety:s.PIE??0,wdPhys:s.PDMG??0,wdMag:s.MDMG??0,weaponDelay:s.DLY/1000})
   const stat=finalizeStats(raw,{},100,getLevelStats(100),jobId,job,0,RACE_STATS.Midlander)
   const sim=spec.makeNewSimInstance()
   sim.settings.usePotion=false
   for(const key of ['fightTime','killTime'])if(key in sim.settings)sim.settings[key]=125
   Object.assign(sim.cycleSettings,{totalTime:125,which:'totalTime',cutoffMode:'lax-gcd'})
   sim.buffManager=BuffSettingsManager.fromSaved({jobs:[],buffs:[]})
   const get=sim.getRotationsToSimulate.bind(sim)
   sim.getRotationsToSimulate=set=>{
     const list=get(set),chosen=list.filter((r,i)=>(r.name??'Unnamed #'+(i+1))===label)
     assert.equal(chosen.length,1,jobId+' '+label+' '+list.map(r=>r.name))
     return chosen
   }
   const warn=[]
   console.error=console.warn=(...a)=>warn.push(a.join(' '))
   const r=await sim.simulate({computedStats:stat,results:{computedStats:stat},getItemInSlot:()=>({}),medicine:undefined})
   console.error=debug
   assert.equal(r.all.length,1)
   assert.equal(r.all[0].label,label)
   const rows=r.all[0].abilitiesUsed.map(ev=>{
     const o=ev.original??ev,a=ev.ability??o.ability,start=ev.usedAt??o.usedAt
     const t=us(start),s=us(start+(o.snapshotTimeFromStart??0)),l=us(start+(o.appDelayFromStart??0))
     const e=r.combinedEffects??o.combinedEffects??{}
     const scale=a.alternativeScalings??[]
     const f={p:a.potency,type:a.attackType,crit:!!a.autoCrit||!!e.forceCrit,dhit:!!a.autoDh||!!e.forceDhit,scale,
       src:scale.some(x=>/queen|pet|shadow/i.test(x))?'pet':'player',a:e.critChanceIncrease??0,b:e.dhitChanceIncrease??0,mult:e.dmgMod??1,
       dot:o.dot?{id:a.dot.id,p:a.dot.tickPotency,duration:a.dot.duration==='indefinite'?1e4:a.dot.duration}:undefined}
     return {f,id:a.id,name:a.name,auto:a.attackType==='Auto-attack',t,s,l,land:!!a.potency&&l>=0&&l<125e6,buffs:(o.buffs??[]).map(b=>b.name).sort(),value:o.directDamage?.expected??0,dot:o.dot?.damagePerTick.expected}
   })
   const summary={...digest(rows),speed:s[sp],crt:s.CRT,q:q(s[sp]),gcd:gcd(s[sp])/100,count:rows.length,selected:features.Selected(rows).length,aa:rows.filter(a=>a.auto&&a.land).length,apps:rows.filter(a=>a.dot&&a.l>=0&&a.l<125e6).length,warnings:[...new Set(warn)],dotUnit:Object.fromEntries(rows.filter(r=>r.dot!==undefined).map(r=>[r.name,r.dot])),hash:hash(JSON.stringify(rows))}
   return {...summary,rows}
 }
 const choicesByGcd=new Map()
 const filled=base.gear.map(g=>({id:g.id,materias:Array.from({length:g.materiaSlots},()=>['DHT',12])}))
 function store(){
   const v=fixed(filled)
   assert.equal(v.effects.gcd,gcd(v.stats[sp])/100)
   const list=choicesByGcd.get(v.effects.gcd)??[]
   list.push({stats:v.stats,gears:structuredClone(filled)})
   choicesByGcd.set(v.effects.gcd,list)
 }
 store()
 for(const gear of filled)for(const meld of gear.materias){
   const before=fixed(filled).stats
   meld[0]=sp
   const after=fixed(filled).stats
   if(after[sp]-before[sp]!==54||after.DHT!==before.DHT-54){meld[0]='DHT';continue}
   store()
 }
 // Also test capped speed stones where a second meld increases speed by less than 54.
 const zero=base.gear.map(g=>({id:g.id,materias:Array.from({length:g.materiaSlots},()=>['DHT',12])}))
 const blank=fixed(zero).stats,states=new Map([[0,zero]])
 for(const [i,g] of zero.entries()){
   const old=[...states.entries()]
   for(let n=1;n<=g.materias.length;n++){
     const before=structuredClone(zero)
     for(let m=0;m<n;m++)before[i].materias[m][0]=sp
     const extra=fixed(before).stats[sp]-blank[sp]
     if(extra<=(n-1)*54)continue
     for(const [prev,gear] of old){
       const y=structuredClone(gear)
       y[i]=before[i]
       if(!states.has(prev+extra))states.set(prev+extra,y)
     }
   }
 }
 for(const [inc,gear] of states){
   const v=fixed(gear)
   assert.equal(v.stats[sp],inc+blank[sp])
   assert.equal(v.effects.gcd,gcd(v.stats[sp])/100)
   const list=choicesByGcd.get(v.effects.gcd)??[]
   if(!list.some(x=>x.stats[sp]===v.stats[sp]))list.push({stats:v.stats,gears:gear})
   choicesByGcd.set(v.effects.gcd,list)
 }
 for(const list of choicesByGcd.values())list.sort((a,b)=>a.stats[sp]-b.stats[sp])
 const pairs=[...choicesByGcd].filter(([g,choices])=>choices.length>=2&&(jobId!=='SAM'||g>=2.11))
 const slice=({rows,...s})=>s
 const actual=[]
 for(const [g,list] of pairs){
    const rs=[]
    for(const v of list)rs.push(await run(v.stats))
    for(let i=0;i<rs.length;i++)for(let k=i+1;k<rs.length;k++){
     const a=list[i],b=list[k],lo=rs[i],hi=rs[k]
     const holes=a.gears.flatMap((x,z)=>x.materias.filter((m,h)=>m[0]!==b.gears[z].materias[h][0])).length
     actual.push({gcd:g,holes,sets:[a,b],runs:[slice(lo),slice(hi)],diff:diff(lo,hi)})
    }
 }
 const sortKey=v=>['Actions','Snapshots','ActionTimes','DoTland','AutoTime','Seq','Cast','Snap','Time'].reduce((p,k)=>p*2+Number(v.diff.changed.includes(k)),0)+(v.runs.every(x=>!x.warnings.length)?1000:0)+(v.holes===1?4:0)+(v.diff.minorDiff?20:0)
 actual.sort((a,b)=>sortKey(b)-sortKey(a))
 const witness=actual[0]
 const display=witness?.gcd??gcd(base.stats[sp]+108)/100
 const points=new Map()
 for(let i=420;i<3200;i++)if(gcd(i)/100===display&&!points.has(q(i)))points.set(q(i),i)
 const xs=[...points.values()]
 if(xs.length>4)xs.splice(2,xs.length-4)
 const test=[]
 for(const speed of xs)test.push(await run({...base.stats,[sp]:speed}))
 const diffs=test.slice(1).map(r=>diff(test[0],r))
 const onlySpeed=await run({...witness.sets[0].stats,[sp]:witness.sets[1].stats[sp]})
 const sample=await run(witness.sets[0].stats)
 const speedProbe=diff(sample,onlySpeed)
 speedProbe.dotUnits=[sample.dotUnit,onlySpeed.dotUnit]
 assert.deepEqual(witness.diff.changed.filter(k=>!['AAamount','Tick'].includes(k)),speedProbe.changed.filter(k=>!['AAamount','Tick'].includes(k)))
 const labels=tracked.filter(k=>diffs.some(d=>d.changed.includes(k)))
 let crtCase
 if(jobId==='MNK'){
   const items=[]
   for(const c of candidates)items.push(await run(c.stats))
   crtCase={probe:diff(items[0],await run({...candidates[0].stats,CRT:candidates[1].stats.CRT})),cases:candidates.map(c=>({gears:c.gears,stats:c.stats})),diffs:items.slice(1).map(r=>diff(items[0],r))}
 }
 let windowExample
 const flagged=actual.find(w=>w.runs.every(x=>x.warnings.length===0)&&!eq(w.runs[0].incoming,w.runs[1].incoming))
 if(flagged){
   const [lo,hi]=flagged.sets
   const l=await run(lo.stats),h=await run({...lo.stats,[sp]:hi.stats[sp]})
   const hits=r=>r.rows.filter(t=>t.land||t.dot!==undefined)
   const a=hits(l),b=hits(h)
   const inside=t=>t.s>=7000000&&t.s<27000000
   const changes=[]
   if(eq(a.map(x=>x.id),b.map(x=>x.id)))for(let i=0;i<a.length;i++)if(inside(a[i])!==inside(b[i]))changes.push([a[i],b[i]])
   windowExample={gcd:flagged.gcd,sets:flagged.sets,changes,onlySpeedChanged:!eq(l.incoming,h.incoming)}
 }
 const entry={windowExample,jobId,label,sp,mod,display,baseline:base.stats,runs:test.map(slice),changed:labels,diffs,fullMeldWitness:witness,speedProbe,
   allFullMeldPairs:actual.map(({gcd,runs,diff:d,holes})=>({gcd,holes,speeds:runs.map(r=>r.speed),warnings:runs.map(r=>r.warnings.length),changed:d.changed,signatureChanged:runs[0].signature!==runs[1].signature,windowChanged:!eq(runs[0].incoming,runs[1].incoming),sensitiveAtDeciseconds:runs[0].scan.flatMap((s,i)=>s!==runs[1].scan[i]?[i]:[]),tickCountsChanged:!eq(runs[0].ticks,runs[1].ticks)})),crtCase}
 for(const r of [...entry.runs,...entry.fullMeldWitness.runs])delete r.scan
 result.jobs.push(entry)
 debug(jobId,label,display,xs.join('/'),labels.join(' '),'real',witness?.runs.map(r=>r.speed).join('/'),witness?.diff.changed.join(' '),'alerts',test.map(r=>r.warnings.length).join(','),witness?.runs.map(r=>r.warnings.length).join(','))
 writeFileSync(out,JSON.stringify(result,null,2)+'\n')
}
