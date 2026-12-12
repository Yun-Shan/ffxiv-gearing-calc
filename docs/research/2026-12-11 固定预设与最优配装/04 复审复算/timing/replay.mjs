// Adapted for 5 fixed tests from 02 / fixed-starts/anchors.mjs (2026-12-11).
// Abort on a cooldown violation, align only requested starts with the same action,
// then verify actual starts/identities against outputs. Time fields use microseconds.
// A successful alignment is a fact about these fixtures only.
import {readFileSync,writeFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {createHash} from 'node:crypto'
import assert from 'node:assert/strict'
import {finalizeStats} from '@xivgear/xivmath/xivstats'
import {RawStats} from '@xivgear/xivmath/geartypes'
import {getLevelStats,getClassJobStats,RACE_STATS} from '@xivgear/xivmath/xivconstants'
import {BuffSettingsManager} from '@xivgear/sims/common/party_comp_settings'
const [repo,sets]=process.argv.slice(2)
const data=JSON.parse(readFileSync(sets))
const bin=readFileSync(resolve(repo,'src/data/generated-data.bin'))
globalThis.__FFXIV_GENERATED_DATA_BINARY__=bin
const hash=x=>createHash('sha256').update(x).digest('hex')
assert.equal(hash(bin),data.sha256)
const imp=path=>import(pathToFileURL(resolve(repo,'src/domain/'+path+'.ts')).href)
const [{calculateFixedGearset},{gcdCentisecondsForSpeed,combatGcdModifier}]=await Promise.all([imp('fixed-gearset'),imp('gcd')])
const catalog={
 SAM:['melee/sam/sam_lv100_sim','samSpec'],
 VPR:['melee/vpr/vpr_sheet_sim','vprSheetSpec'],
 SGE:['healer/sge_sheet_sim_mk2','sgeNewSheetSpec']
}
const us=s=>Math.round(s*1e6)
const eq=(a,b)=>JSON.stringify(a)===JSON.stringify(b)
const q=x=>Math.floor(130*(x-420)/2780)
// Fingerprint of archived hit functions, phase zero. Diagnostics only, no proof of feasibility.
function digest(rows,T) {
   const groups=new Map(), byDot=new Map()
   const add=(r,dot)=>{
     const v=r.f,sc=dot?[]:v.scale
     const sk=r.auto||sc.includes('Add Skill Speed Multiplier')||(dot&&v.type==='Weaponskill')
     const response=[dot?v.dot.p:v.p,r.auto,!dot&&v.crit,!dot&&v.dhit,sc,sk?'SKS':dot?'SPS':'-',v.a,v.b,v.mult]
     const key=JSON.stringify(response)
     groups.set(key,(groups.get(key)??0)+1)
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
     const last=Math.min(T*1e6,r.l+r.f.dot.duration*1e6,list[i+1]?.l??Infinity)
     for(let t=Math.max(0,Math.ceil(r.l/3e6)*3e6);t<last;t+=3e6){
       add(r,true)
       ticks[r.name]=(ticks[r.name]??0)+1
     }
   }
   const keyed=rows=>JSON.stringify(rows.sort())
   return {signature:keyed([...groups.entries()]),ticks}
}
const debug=console.error
console.debug=console.log=()=>{}

for(const [id,G,T,used] of [['SAM',213,180,'2.14 GCD Rotation'],['VPR',208,180,'Unnamed #1'],['VPR',204,180,'Unnamed #1'],['SAM',207,125,'2.07 GCD Rotation'],['SGE',236,125,'DoT clip 6s']]){
 const j=data.jobs.find(j=>j.jobId===id)
 const label=used
 const {byJob}=JSON.parse(readFileSync('gcd/expected/raw'+(T===125?'':T)+'.ndjson.input.json'))

 const {jobId,jobSchema:sch,candidates}=j,[path,field]=catalog[jobId]
 const spec=(await import('@xivgear/sims/'+path))[field]
 const m=sch.statModifiers
 const job={...getClassJobStats(jobId),jobStatMultipliers:{strength:m.STR,dexterity:m.DEX,intelligence:m.INT,mind:m.MND,vitality:m.VIT,piety:m.PIE,hp:m.hp}}
 const sp=sch.stats.includes('SKS')?'SKS':'SPS',mod=combatGcdModifier(jobId,100,sch.gcdModifier)
 const gcd=x=>gcdCentisecondsForSpeed(x,{sub:420,div:2780},mod)
 const fixed=gears=>calculateFixedGearset({jobId,jobLevel:100,foodId:49240,gears})
 const base=fixed(candidates[0].gears)
 assert.deepEqual(base.stats,candidates[0].stats)
 async function run(s,freeze){
   let trace=[]
   const raw=new RawStats({strength:s.STR??0,dexterity:s.DEX??0,intelligence:s.INT??0,mind:s.MND??0,vitality:s.VIT,crit:s.CRT,determination:s.DET,dhit:s.DHT,tenacity:s.TEN??420,skillspeed:s.SKS??420,spellspeed:s.SPS??420,piety:s.PIE??0,wdPhys:s.PDMG??0,wdMag:s.MDMG??0,weaponDelay:s.DLY/1000})
   const stat=finalizeStats(raw,{},100,getLevelStats(100),jobId,job,0,RACE_STATS.Midlander)
   const sim=spec.makeNewSimInstance()
   sim.settings.usePotion=false
   for(const key of ['fightTime','killTime'])if(key in sim.settings)sim.settings[key]=T
   Object.assign(sim.cycleSettings,{totalTime:T,which:'totalTime',cutoffMode:'lax-gcd'})
   sim.buffManager=BuffSettingsManager.fromSaved({jobs:[],buffs:[]})
   const get=sim.getRotationsToSimulate.bind(sim)
   sim.getRotationsToSimulate=set=>{
     const list=get(set),chosen=list.filter((r,i)=>(r.name??'Unnamed #'+(i+1))===label)
     assert.equal(chosen.length,1,jobId+' '+label+' '+list.map(r=>r.name))
     const old=chosen[0]
     // Retain the unmodified native job code, inserting waits only before actions.
     return [{...old,apply(cp){
        cp.cdEnforcementMode='reject'; const use=cp.use.bind(cp)
        cp.use=function(a){
           const i=trace.length,expected=freeze?.[i]
           const key=[a.id,a.name]
           if(expected && cp.combatStarted && expected.time>=0 && eq(key,expected.key)){
              const next=Math.max(cp.currentTime,a.type==='gcd'?cp.nextGcdTime:-Infinity)
              if(us(next)<us(expected.time))cp.advanceTo(expected.time)
           }
           const base=cp.allRecords.length
           const which=trace.length
           trace.push({key})
           const v=use(a)
           const done=cp.allRecords.slice(base).filter(e=>e.ability && e.ability.attackType!=='Auto-attack')
           const adjusted=cp.applyLevelModifiers(a)
           const made=done.find(e=>e.ability.id===adjusted.id||e.ability.name===adjusted.name)??(done.length===1?done[0]:undefined)
           trace[which].record=made
           return v
        }
        old.apply(cp)
        trace=trace.map(({key,record})=>({key,name:record?.ability?.name,time:record?.usedAt??-10000}))
     }}]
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
     const e=ev.combinedEffects??o.combinedEffects??{}
     const scale=a.alternativeScalings??[]
     const f={p:a.potency,type:a.attackType,crit:!!a.autoCrit||!!e.forceCrit,dhit:!!a.autoDh||!!e.forceDhit,scale,
       src:scale.some(x=>/queen|pet|shadow/i.test(x))?'pet':'player',a:e.critChanceIncrease??0,b:e.dhitChanceIncrease??0,mult:e.dmgMod??1,
       dot:o.dot?{id:a.dot.id,p:a.dot.tickPotency,duration:a.dot.duration==='indefinite'?1e4:a.dot.duration}:undefined}
     return {f,id:a.id,name:a.name,auto:a.attackType==='Auto-attack',t,s,l,land:!!a.potency&&l>=0&&l<T*1e6,buffs:(o.buffs??[]).map(b=>b.name).sort(),value:o.directDamage?.expected??0,dot:o.dot?.damagePerTick.expected}
   })
   const summary={...digest(rows,T),speed:s[sp],crt:s.CRT,q:q(s[sp]),gcd:gcd(s[sp])/100,count:rows.length,selected:rows.filter(r=>r.land).length,aa:rows.filter(a=>a.auto&&a.land).length,apps:rows.filter(a=>a.dot&&a.l>=0&&a.l<T*1e6).length,warnings:[...new Set(warn)],dotUnit:Object.fromEntries(rows.filter(r=>r.dot!==undefined).map(r=>[r.name,r.dot])),hash:hash(JSON.stringify(rows))}
   return {...summary,rows,trace}
 }

 const all=byJob[id].record.flatMap(e=>e.witnesses)
 let list=byJob[id].record.filter(e=>e.g===G).flatMap(e=>e.witnesses).map(x=>({...x,foodId:49240}))
 if(id==='SGE'){
  const gears=all.find(v=>v.stats.SPS===1538).gears
  list=[27873,49244].map(foodId=>({gears,foodId,stats:calculateFixedGearset({jobId:id,jobLevel:100,foodId,gears}).stats}))
 }
 for(const p of list){
   const x=calculateFixedGearset({jobId:id,jobLevel:100,foodId:p.foodId,gears:p.gears})
   assert.deepEqual(x.stats,p.stats)
   assert.equal(Math.round(x.effects.gcd*100),G)
 }
 const src=await run(list[0].stats)
 const inputs=r=>r.rows.filter(x=>!x.auto&&x.t<T*1e6).map(x=>[x.id,x.name,x.t<0?null:x.t])
 const ids=r=>inputs(r).map(x=>x.slice(0,2))
 const rect=r=>r.trace.filter(x=>x.time>=0&&x.time<T).map(x=>[x.name,us(x.time)])
 const direct=r=>r.rows.filter(x=>x.land)
 const counts=r=>[inputs(r).length,direct(r).length,r.aa,r.ticks]
 const ds=[]
 for(const p of list){
  const raw=await run(p.stats)
  const fixed=await run(p.stats,src.trace)
  const match=r=>[eq(inputs(src),inputs(r)),eq(ids(src),ids(r)),eq(inputs(r).filter(x=>x[2]!==null).map(x=>x.slice(1)),rect(r)),src.signature===r.signature]
  for(const r of [raw,fixed]){
   assert.deepEqual(r.warnings,[])
   assert.equal(r.rows.find(x=>x.land).l,0)
   assert(match(r)[2])
  }
  if(id!=='SGE'){
   assert(match(fixed)[0])
   assert.deepEqual(fixed.rows.filter(x=>!x.auto&&x.t<T*1e6).map(x=>[x.id,x.name,x.t]),src.rows.filter(x=>!x.auto&&x.t<T*1e6).map(x=>[x.id,x.name,x.t]))
  }
  if(!ds.length) assert.deepEqual(fixed.rows,raw.rows)
  debug(id,G,T,p.foodId,p.stats[sp],JSON.stringify([counts(raw),counts(fixed),match(raw),match(fixed)]))
  ds.push({p,raw:{counts:counts(raw),match:match(raw),warnings:raw.warnings,rows:raw.rows,trace:rect(raw)},fixed:{counts:counts(fixed),match:match(fixed),warnings:fixed.warnings,rows:fixed.rows,trace:rect(fixed)}})
 }
 writeFileSync('check-'+id+G+'.json',JSON.stringify({id,G,T,label,ds},null,2))
}
