import {finalizeStats} from '@xivgear/xivmath/xivstats'
import {getClassJobStats,getLevelStats,RACE_STATS} from '@xivgear/xivmath/xivconstants'
import {RawStats} from '@xivgear/xivmath/geartypes'
import {blmSpec} from '@xivgear/sims/caster/blm/blm_sheet_sim'
import {BuffSettingsManager} from '@xivgear/sims/common/party_comp_settings'
import {readFileSync,writeFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
const [repo,out]=process.argv.slice(2)
const bytes=readFileSync(resolve(repo,'src/data/generated-data.bin'))
assert.equal(createHash('sha256').update(bytes).digest('hex'),'1207891e70a28006357c32cb21bc0672e95899d14e2777eae1a80e61e81952ec')
globalThis.__FFXIV_GENERATED_DATA_BINARY__=bytes
const imp=src=>import(pathToFileURL(resolve(repo,'src/domain/'+src+'.ts')).href)
const [{calculateFixedGearset},{jobSchemas},{gameData},{gearOptionsFor,slotsForJob,calculationJobLevelFor},
 {assertOptimizationConfig},{makeGearCandidates,materiaForGrade,materiaAttributeStats},{calculateFeasibleGcdTiers}]=await Promise.all([
 'fixed-gearset','jobs','data','gear-options','config-validation','optimizer/equipment-candidates','gcd-tier-calculator'
].map(imp))
const jobId='BLM',foodId=49240,seconds=480
const layout=[
 [49510,'DHT','DHT'],[49556,'CRT','CRT'],[49557,'CRT','CRT'],[49558,'SPS','SPS'],
 [49559,'SPS','SPS'],[49560,'SPS','SPS'],[49565,'CRT','CRT'],[49570,'SPS',null],
 [49575,'DHT','DHT'],[49580,'DHT','DHT'],[51186,'DHT','DHT']
]
const slots=slotsForJob(jobId)
const forcedGear=Object.fromEntries(layout.map(([id,a,b],i)=>[slots[i],
 {id,melds:[a,b].map(x=>x===null?null:materiaForGrade(x,12))}]))
const config={jobId,foodId,minItemLevel:780,maxItemLevel:785,clanIndex:0,maximizeTenacity:false,objective:'damage',forcedGear}
assertOptimizationConfig(config)
assert.equal(calculationJobLevelFor(config),100)
const feasibleGcds=calculateFeasibleGcdTiers(config,{},{gearOptionsFor,slotsForJob,getJobLevel:calculationJobLevelFor})
const checkPool=(slot,cfg)=>{
 const gear=gearOptionsFor(cfg,slot).find(g=>g.id===cfg.forcedGear[slot].id)
 assert(gear&&gear.materiaSlots===2&&!gear.materiaAdvanced&&gear.equipLevel<=100)
 return makeGearCandidates(gear,slot,cfg,new Map())
}
for (const slot of slots) {
 const pool=checkPool(slot,config)
 if(slot!=='necklace') assert.equal(pool.length,1)
 else {
   assert.equal(pool.length,4)
   assert(pool.every(c=>c.gear.melds.every(x=>x.grade===12)))
 }
}
const attrs=materiaAttributeStats(jobId)
assert.equal(gameData.materias.SPS.length,12)
const variants=attrs.flatMap(x=>gameData.materias[x].map((_,i)=>materiaForGrade(x,i+1)))
assert.equal(variants.length,48)
const spec=blmSpec
const jobSchema=jobSchemas[jobId]
const fixed=gears=>calculateFixedGearset({jobId,jobLevel:100,foodId,gears})
const m=jobSchema.statModifiers
const job={...getClassJobStats(jobId),jobStatMultipliers:{strength:m.STR,dexterity:m.DEX,intelligence:m.INT,
   mind:m.MND,vitality:m.VIT,piety:m.PIE,hp:m.hp}}
// Standalone integer check of all selected events. This rotation records the
// caster's effective potency to hundredths, including elemental adjustments.
const den=4_000_000_000n
let biggestError=0,eventCount=0
assert.equal(job.jobStatMultipliers.intelligence,115)
function expected(s,r,dot=false) {
  assert(r.m===1&&r.alpha===0&&r.beta===0)
  const p=dot?r.dot.p:r.p, fl=Math.floor
  assert(p>0&&Math.abs(100*p-Math.round(100*p))<1e-6)
  const wd=s.MDMG+fl(440*115/1000)
  const ap=100+fl(237*(s.INT-440)/440)
  const det=1000+fl(140*(s.DET-440)/2780)
  let x=fl(fl(Math.round(100*p)*wd/10000)*fl(ap*det/1000)/100)
  if(dot) x=fl(x*(1000+fl(130*(s.SPS-420)/2780))/1000)
  x=fl(x*130/100)+(p<100?1:0)
  const t=fl(200*(s.CRT-420)/2780), h=fl(550*(s.DHT-420)/2780)
  const cf=1_000_000+(t+50)*(t+400),hf=4000+h
  const exact=BigInt(x)*BigInt(cf)*BigInt(hf)
  const err=Math.abs(Number(exact)/Number(den)-(dot?r.dot.unit:r.direct))
  assert(err<1e-7)
  biggestError=Math.max(biggestError,err)
  eventCount++
  return exact
}
const warningCounts={}
const results=[],traces={}
console.log=console.debug=()=>{}
for(const meld of [...variants,null]) {
   const key=meld?.stat??'empty',grade=meld?.grade??0
   const filled=layout.map(([id,a,b])=>({id,materias:[[a,12],...(b?[[b,12]]:meld?[[key,grade]]:[])]}))
   const cand=fixed(filled),s=cand.stats
   if (meld) {
      const cfg=structuredClone(config)
      cfg.forcedGear.necklace.melds[1]=meld
      assertOptimizationConfig(cfg)
      const pool=checkPool('necklace',cfg)
      assert.equal(pool.length,1)
      assert.deepEqual(pool[0].gear.finalStats,cand.gear.find(x=>x.id===49570).finalStats)
   }
   const raw=new RawStats({strength:0,dexterity:0,intelligence:s.INT,mind:0,vitality:s.VIT,crit:s.CRT,
     determination:s.DET,dhit:s.DHT,tenacity:420,skillspeed:420,spellspeed:s.SPS,piety:420,
     wdPhys:0,wdMag:s.MDMG,weaponDelay:s.DLY/1000})
   const stat=finalizeStats(raw,{},100,getLevelStats(100),jobId,job,0,RACE_STATS.Midlander)
   const sim=spec.makeNewSimInstance()
   sim.settings.usePotion=false
   sim.settings.fightTime=seconds
   Object.assign(sim.cycleSettings,{totalTime:seconds,which:'totalTime',cutoffMode:'lax-gcd'})
   sim.buffManager=BuffSettingsManager.fromSaved({jobs:[],buffs:[]})
   const warnings=[]
   const saveWarn=console.warn,saveErr=console.error
   console.warn=console.error=(...xs)=>warnings.push(xs.join(' '))
   const result=await sim.simulate({computedStats:stat,results:{computedStats:stat},getItemInSlot:()=>({}),medicine:undefined})
   console.warn=saveWarn
   console.error=saveErr
   assert.equal(result.all.length,1)
   const rows=result.all[0].abilitiesUsed.map((r,i)=>{
        const o=r.original??r,a=r.ability??o.ability,e=r.combinedEffects??o.combinedEffects
        return {i,id:a.id,name:a.name,start:r.usedAt??o.usedAt,land:Math.round(1e6*((r.usedAt??o.usedAt)+(o.appDelayFromStart??0)))/1e6,p:a.potency??0,
          m:e.dmgMod??1,alpha:e.critChanceIncrease??0,beta:e.dhitChanceIncrease??0,
          direct:o.directDamage?.expected??0,dot:o.dot?{id:a.dot.id,p:a.dot.tickPotency,dur:a.dot.duration,
            unit:o.dot.damagePerTick.expected}:null}
   })
   assert.equal(new Set(rows.filter(x=>x.dot).map(x=>x.dot.id)).size,1)
   const hits=rows.filter(r=>r.p&&r.land>=0&&r.land<seconds)
   const counts={}
   for(const r of hits) counts[r.name]=(counts[r.name]??0)+1
   let direct=hits.reduce((a,x)=>a+expected(s,x),0n),tick=0n,nticks=0
   const applications=rows.filter(r=>r.dot).sort((a,b)=>a.land-b.land||a.i-b.i)
   for(let t=0;t<seconds;t+=3){
    const app=applications.findLast(x=>x.land<=t)
    if(app&&app.land+app.dot.dur>t){tick+=expected(s,app,true);nticks++}
   }
   const name=key+'-'+grade
   results.push({name,stats:s,gcd:cand.effects.gcd,numerator:String(direct+tick),dps:Number(direct+tick)/Number(den*BigInt(seconds)),direct:Number(direct)/Number(den),tick:Number(tick)/Number(den),
     hits:hits.length,nticks,last:hits.at(-1).land,counts,warnings:warnings.length})
   if (grade===12||key==='SPS'&&grade>=10) traces[name]=rows
   for(const msg of warnings) warningCounts[msg]=(warningCounts[msg]??0)+1
}
results.sort((a,b)=>BigInt(a.numerator)>BigInt(b.numerator)?-1:BigInt(a.numerator)<BigInt(b.numerator)?1:0)
const best=results[0],best12=results.find(x=>x.name.endsWith('-12'))
const best12Same=results.find(x=>x.name.endsWith('-12')&&x.gcd===best.gcd)
assert.equal(best.name,'SPS-10')
const summary={feasibleGcds,options:results.length,best:best.name,bestDPS:best.dps,
   best12:best12.name,best12DPS:best12.dps,best12Same:best12Same.name,best12SameDPS:best12Same.dps,
   gap:Number(BigInt(best.numerator)-BigInt(best12.numerator))/Number(den*BigInt(seconds)),warningCounts,biggestError,eventCount,dpsDenominator:String(den*BigInt(seconds))}
console.error(JSON.stringify(summary))
writeFileSync(out,JSON.stringify({summary,config,seconds,results,traces},null,2)+'\n')

