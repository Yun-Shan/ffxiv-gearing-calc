import {finalizeStats} from '@xivgear/xivmath/xivstats'
import {getClassJobStats,getLevelStats,RACE_STATS} from '@xivgear/xivmath/xivconstants'
import {RawStats} from '@xivgear/xivmath/geartypes'
import {warSpec} from '@xivgear/sims/tank/war/war_sheet_sim'
import {BuffSettingsManager} from '@xivgear/sims/common/party_comp_settings'
import {readFileSync,writeFileSync} from 'node:fs'
import {pathToFileURL} from 'node:url'
import {resolve} from 'node:path'
import assert from 'node:assert/strict'
const [repo,root,output]=process.argv.slice(2)
const read=file=>JSON.parse(readFileSync(resolve(root,file)))
globalThis.__FFXIV_GENERATED_DATA_BINARY__=readFileSync(resolve(repo,'src/data/generated-data.bin'))
const load=p=>import(pathToFileURL(resolve(repo,'src/domain/'+p+'.ts')).href)
const {calculateFixedGearset}=await load('fixed-gearset')
const {jobSchemas}=await load('jobs')
const {calculateBaseStats,applyFood}=await load('rules')
const {gameData}=await load('data')
const {addStatsForJob}=await load('job-stats')
const {foodStatsForJob}=await load('optimizer/equipment-candidates')
const schema=jobSchemas.WAR
const m=schema.statModifiers
const job={...getClassJobStats('WAR'),jobStatMultipliers:{strength:m.STR,dexterity:m.DEX,
 intelligence:m.INT,mind:m.MND,vitality:m.VIT,piety:m.PIE,hp:m.hp}}
const D=read('domain/domain.json')
const evidence=JSON.parse(readFileSync("war.json"));const cases=evidence.pairs.flat().map((x,i)=>[String(i),x.slots,evidence.food,0,true])
const results={}
for(const [label,ids,foodId,clan,devil,duration=125] of cases){
 const gear=D.slots.map((sl,i)=>sl.candidates[ids[i]])
 const gears=gear.map(c=>({id:c.itemId,materias:c.customStats?[]:c.melds.map(m=>[m.stat,m.grade]),
  ...(c.customStats?{customStats:c.customStats}:{})}))
 const fixed=calculateFixedGearset({jobId:'WAR',jobLevel:100,foodId,gears})
 const base=calculateBaseStats(schema,100,clan)
 const before=addStatsForJob(schema,base,...fixed.gear.map(g=>g.finalStats))
 const food=foodStatsForJob(gameData.foods.find(f=>f.id===foodId),'WAR')
 const s=applyFood(before,food.stats,food.statRates)
 assert.equal(s.STR,clan===0?6471:6468)
 assert.equal(s.SKS,fixed.stats.SKS)
 const raw=new RawStats({strength:s.STR,vitality:s.VIT,crit:s.CRT,determination:s.DET,dhit:s.DHT,
 tenacity:s.TEN,skillspeed:s.SKS,spellspeed:420,wdPhys:s.PDMG,wdMag:0,weaponDelay:s.DLY/1000})
 const stat=finalizeStats(raw,{},100,getLevelStats(100),'WAR',job,0,clan?RACE_STATS.Plainsfolk:RACE_STATS.Midlander)
 const gcd=stat.gcdPhys(2.5)
 const sim=warSpec.makeNewSimInstance()
 sim.settings.usePotion=false
 sim.settings.fightTime=duration
 sim.cycleSettings.totalTime=duration
 sim.cycleSettings.which='totalTime'
 sim.cycleSettings.cutoffMode='lax-gcd'
 sim.buffManager=BuffSettingsManager.fromSaved({jobs:['DNC'],buffs:devil?['Devilment','Technical Finish']:['Technical Finish']})
 const result=await sim.simulate({computedStats:stat,results:{computedStats:stat},getItemInSlot:()=>({}),medicine:undefined})
 assert.equal(result.all.length,1)
 const rows=result.all[0].abilitiesUsed.map((r,i)=>{
    const o=r.original??r,a=r.ability??o.ability,e=r.combinedEffects??o.combinedEffects
    const start=r.usedAt??o.usedAt,snapshot=start+(o.snapshotTimeFromStart??0),land=start+(o.appDelayFromStart??0)
    const auto=a.attackType==='Auto-attack',potency=a.potency??null
    assert(!o.dot&&!a.alternativeScalings?.length&&!e.haste)
    return {i,id:a.id??null,name:a.name,type:a.type,attackType:a.attackType,potency,auto,forceCrit:!!a.autoCrit||!!e.forceCrit,
     forceDhit:!!a.autoDh||!!e.forceDhit,start,snapshot,land,buffs:(o.buffs??r.buffs??[]).map(b=>b.name).sort(),
     milliDamageMultiplier:Math.round((e.dmgMod??1)*1000),critBonusPermille:Math.round((e.critChanceIncrease??0)*1000),
     directBonusPermille:Math.round((e.dhitChanceIncrease??0)*1000),selected:!!potency&&land>=0&&land<duration,direct:o.directDamage?.expected??0}
 })
 results[label]={gcd,stats:s,duration,rows,fixedDefaultSTR:fixed.stats.STR,fixedDefaultPerSecond:fixed.damagePerSecond}
 console.error(label,rows.length,rows.filter(r=>r.selected).length,rows.filter(r=>r.selected).reduce((v,r)=>v+r.direct,0)/duration)
}
writeFileSync(output,JSON.stringify(results))
const a=Object.values(results)
for(let i=0;i<a.length;i++){
 const {stats:s,rows:r,gcd}=a[i]
 const item=evidence.pairs.flat()[i]
 assert.equal(gcd,2.47)
 for(const [k,v] of Object.entries(item.stats))assert.equal(s[k]??0,v)
 assert(Math.abs(r.filter(t=>t.selected).reduce((sum,t)=>sum+t.direct,0)/125-item.dps)<1e-7)
 assert.deepEqual(r.map(({direct,...rest})=>rest),a[0].rows.map(({direct,...rest})=>rest))
}
