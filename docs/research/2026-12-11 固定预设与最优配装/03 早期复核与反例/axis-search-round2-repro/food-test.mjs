// Run with Node 24 and the revision-specific XIVGear loader. No network required.
// The physical slot choices use the archived domain.json as an item catalog only.
// Rebuild all locked pieces, all catalog foods and the 2.40 rotation from scratch.
import {finalizeStats} from '@xivgear/xivmath/xivstats'
import {getClassJobStats,getLevelStats,RACE_STATS} from '@xivgear/xivmath/xivconstants'
import {RawStats} from '@xivgear/xivmath/geartypes'
import {warSpec} from '@xivgear/sims/tank/war/war_sheet_sim'
import {BuffSettingsManager} from '@xivgear/sims/common/party_comp_settings'
import {readFileSync,writeFileSync} from 'node:fs'
import {createHash} from 'node:crypto'
import {pathToFileURL} from 'node:url'
import {resolve} from 'node:path'
import assert from 'node:assert/strict'

const [repo,root,output]=process.argv.slice(2)
const D=JSON.parse(readFileSync(resolve(root,'domain/domain.json')))
const data=readFileSync(resolve(repo,'src/data/generated-data.bin'))
assert.equal(createHash('sha256').update(data).digest('hex'),D.provenance.binarySha256)
globalThis.__FFXIV_GENERATED_DATA_BINARY__=data
const load=p=>import(pathToFileURL(resolve(repo,'src/domain/'+p+'.ts')).href)
const [{calculateFixedGearset},{jobSchemas},{calculateBaseStats,applyFood},{gameData,searchFoods},
  {addStatsForJob},{foodStatsForJob,foodsFor,makeGearCandidates},{calculateFeasibleGcdTiers},
  {gearOptionsFor,slotsForJob,calculationJobLevelFor},{assertOptimizationConfig}] = await Promise.all([
  'fixed-gearset','jobs','rules','data','job-stats','optimizer/equipment-candidates',
  'gcd-tier-calculator','gear-options','config-validation'
].map(load))
const schema=jobSchemas.WAR, m=schema.statModifiers
const job={...getClassJobStats('WAR'),jobStatMultipliers:{strength:m.STR,dexterity:m.DEX,
 intelligence:m.INT,mind:m.MND,vitality:m.VIT,piety:m.PIE,hp:m.hp}}
const ids=[267,257,269,259,267,345,270,335,362,383,402]
const slots=D.slots.map((s,i)=>({...s.candidates[ids[i]],slot:s.name}))
const forcedGear=Object.fromEntries(slots.map(c=>[c.slot,{id:c.itemId,melds:c.melds}]))
const config={...D.config,gcdChoices:[2.40],forcedGear}
assertOptimizationConfig(config)
assert.equal(calculationJobLevelFor(config),100)
const feasibleGcds=calculateFeasibleGcdTiers(config,{},{
  gearOptionsFor,slotsForJob,getJobLevel:calculationJobLevelFor
})
assert(feasibleGcds.includes(2.4))
for (const c of slots) {
  const gear=gearOptionsFor(config,c.slot).find(g=>g.id===c.itemId)
  assert(gear && gear.equipLevel<=100 && !gear.materiaAdvanced)
  assert.equal(c.melds.length,gear.materiaSlots)
  assert(c.melds.every(x=>x.grade===12&&x.value===54))
  const pool=makeGearCandidates(gear,c.slot,config,new Map())
  assert.equal(pool.length,1)
  for (const [s,v] of Object.entries(c.stats)) assert.equal(pool[0].gear.finalStats[s],v)
}
assert.notEqual(forcedGear.ring.id,forcedGear.ring2.id)
const gears=slotsForJob('WAR').map(slot=>{
 const {id,melds}=forcedGear[slot]
 return {id,materias:melds.map(m=>[m.stat,m.grade])}
})
const base=calculateBaseStats(schema,100,0)
const before=addStatsForJob(schema,base,...slots.map(c=>c.stats))
assert.equal(before.SKS,1209)
const auto=foodsFor(config).map(f=>f.id),pareto=searchFoods.map(f=>f.id)
assert.equal(auto.length,17)
assert.deepEqual(auto,D.foods.map(f=>f.id))
assert(pareto.includes(46002)&&!auto.includes(46002))
const duration=125,den=4_000_000_000_000n
// Integer arithmetic equivalent to the WAR reference event function.
// Keep the denominator 10^6 * 4000 * 1000 through every addition.
function expected(r,s) {
 const p=r.potency, fl=Math.floor
 const ap=100+fl(190*(s.STR-440)/440)
 const det=1000+fl(140*(s.DET-440)/2780)+(r.forceDhit?fl(140*(s.DHT-420)/2780):0)
 const ten=1000+fl(112*(s.TEN-420)/2780)
 const wd=r.auto?fl((s.PDMG+46)*s.DLY/3000):s.PDMG+46
 const sp=r.auto?1000+fl(130*(s.SKS-420)/2780):1000
 let x=fl(p*ap/100)
 x=fl(x*det/1000)
 x=fl(x*ten/1000)
 x=fl(x*wd/100)
 x=fl(x*sp/1000)
 x=Math.max(1,x+(p<100?1:0))
 const t=fl(200*(s.CRT-420)/2780), cr=1400+t
 const a=r.critBonusPermille,b=r.directBonusPermille
 const c=Math.min(1000,t+50+a),h=Math.min(1000,fl(550*(s.DHT-420)/2780)+b)
 const cf=r.forceCrit?cr*(1000+fl((cr-1000)*a/1000)):1000000+c*(cr-1000)
 const hf=r.forceDhit?5*(1000+fl(b/4)):4000+h
 return BigInt(x)*BigInt(cf)*BigInt(hf)*BigInt(r.milliDamageMultiplier)
}
const results=[], excluded=[]
let reference,biggestError=0
for (const food of gameData.foods) {
 const fixed=calculateFixedGearset({jobId:'WAR',jobLevel:100,foodId:food.id,gears})
 const f=foodStatsForJob(food,'WAR')
 const s=applyFood(before,f.stats,f.statRates)
 for(const [k,v] of Object.entries(s)) assert.equal(fixed.stats[k],v)
 const raw=new RawStats({strength:s.STR,vitality:s.VIT,crit:s.CRT,determination:s.DET,dhit:s.DHT,
 tenacity:s.TEN,skillspeed:s.SKS,spellspeed:420,wdPhys:s.PDMG,wdMag:0,weaponDelay:s.DLY/1000})
 const stat=finalizeStats(raw,{},100,getLevelStats(100),'WAR',job,0,RACE_STATS.Midlander)
 const gcd=stat.gcdPhys(2.5)
 if (gcd!==2.4) {
    excluded.push({id:food.id,sks:s.SKS,gcd})
    continue
 }
 const sim=warSpec.makeNewSimInstance()
 sim.settings.usePotion=false
 sim.settings.fightTime=duration
 sim.cycleSettings.totalTime=duration
 sim.cycleSettings.which='totalTime'
 sim.cycleSettings.cutoffMode='lax-gcd'
 sim.buffManager=BuffSettingsManager.fromSaved({jobs:['DNC'],buffs:['Devilment','Technical Finish']})
 const result=await sim.simulate({computedStats:stat,results:{computedStats:stat},getItemInSlot:()=>({}),medicine:undefined})
 assert.equal(result.all.length,1)
 let total=0n, n=0
 const rows=result.all[0].abilitiesUsed.map((r,i)=>{
    const o=r.original??r,a=r.ability??o.ability,e=r.combinedEffects??o.combinedEffects
    const start=r.usedAt??o.usedAt,snapshot=start+(o.snapshotTimeFromStart??0),land=start+(o.appDelayFromStart??0)
    const auto=a.attackType==='Auto-attack',potency=a.potency??null
    assert(!o.dot&&!a.alternativeScalings?.length&&!e.haste)
    const row={i,id:a.id??null,name:a.name,type:a.type,attackType:a.attackType,potency,auto,
     forceCrit:!!a.autoCrit||!!e.forceCrit,forceDhit:!!a.autoDh||!!e.forceDhit,start,snapshot,land,
     buffs:(o.buffs??r.buffs??[]).map(b=>b.name).sort(),
     milliDamageMultiplier:Math.round((e.dmgMod??1)*1000),critBonusPermille:Math.round((e.critChanceIncrease??0)*1000),
     directBonusPermille:Math.round((e.dhitChanceIncrease??0)*1000),selected:!!potency&&land>=0&&land<duration}
    if (row.selected) {
       n++
       const exact=expected(row,s)
       const error=Math.abs(Number(exact)/Number(den)-o.directDamage.expected)
       assert(error<1e-7)
       biggestError=Math.max(biggestError,error)
       total+=exact
    }
    return row
 })
 assert.equal(n,103)
 if (!reference) reference=rows
 else assert.deepEqual(rows,reference)
 results.push({id:food.id,name:food.name,itemLevel:food.level,stats:food.stats,statRates:food.statRates,
    pareto:pareto.includes(food.id),auto:auto.includes(food.id),after:s,numerator:String(total),DPS:Number(total)/Number(den*BigInt(duration))})
}
results.sort((a,b)=>BigInt(a.numerator)>BigInt(b.numerator)?-1:BigInt(a.numerator)<BigInt(b.numerator)?1:0)
const best=results[0],defaultBest=results.find(x=>x.auto)
assert.equal(best.id,46002)
assert.equal(defaultBest.id,27875)
assert.equal(results.length,53)
assert.deepEqual(results.filter(x=>x.auto).map(x=>x.id),[27875,19835])
const summary={catalog:gameData.foods.length,pareto:pareto.length,auto:auto.length,feasibleGcds,
  catalogAt240:results.length,paretoAt240:results.filter(x=>x.pareto).length,autoAt240:results.filter(x=>x.auto).length,
  actionRows:reference.length,selectedRows:reference.filter(r=>r.selected).length,biggestError,
  dpsDenominator:String(den*BigInt(duration)),best:best.id,bestDPS:best.DPS,defaultBest:defaultBest.id,defaultDPS:defaultBest.DPS,
  delta:Number(BigInt(best.numerator)-BigInt(defaultBest.numerator))/Number(den*BigInt(duration))}
console.error(JSON.stringify(summary))
writeFileSync(output,JSON.stringify({summary,source:D.provenance,config,slotOrder:slots.map(s=>s.slot),ids,before,
  duration,buffs:['Devilment','Technical Finish'],results,excluded,reference},null,2)+'\n')

