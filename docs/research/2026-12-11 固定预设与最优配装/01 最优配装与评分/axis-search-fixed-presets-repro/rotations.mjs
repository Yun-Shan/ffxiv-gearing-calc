// Node 24.24.0. Uses the archived XIVGear 3515071d and the project's real gear evaluator.
// Arguments: repo, directory with roster/gear/sets.json, temporary json output.
import {finalizeStats} from '@xivgear/xivmath/xivstats'
import {getClassJobStats,getLevelStats,RACE_STATS} from '@xivgear/xivmath/xivconstants'
import {RawStats} from '@xivgear/xivmath/geartypes'
import {BuffSettingsManager} from '@xivgear/sims/common/party_comp_settings'
import {readFileSync,writeFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {createHash} from 'node:crypto'
import assert from 'node:assert/strict'

const [repo,gear,out]=process.argv.slice(2)
const data=JSON.parse(readFileSync(resolve(gear,'sets.json'),'utf8'))
const bytes=readFileSync(resolve(repo,'src/data/generated-data.bin'))
assert.equal(createHash('sha256').update(bytes).digest('hex'),data.sha256)
globalThis.__FFXIV_GENERATED_DATA_BINARY__=bytes
const {calculateFixedGearset}=await import(pathToFileURL(resolve(repo,'src/domain/fixed-gearset.ts')).href)
const specs={WHM:['whm_new_sheet_sim','whmNewSheetSpec'],SCH:['sch_sheet_sim','schNewSheetSpec'],
 AST:['ast_sheet_sim','astNewSheetSpec'],SGE:['sge_sheet_sim_mk2','sgeNewSheetSpec']}
const cases=[]
const extra=process.argv[5]?JSON.parse(readFileSync(process.argv[5])):null
console.debug=()=>{}
for(const [jobId,seconds] of [['WHM',125],['SCH',125],['AST',125],['SGE',125],['SGE',135]]){
 if(extra&&!extra[jobId+'-'+seconds])continue
 const {jobSchema,config,candidates}=data.jobs.find(x=>x.jobId===jobId)
 const {foodId}=config
 assert.equal(foodId,49240)
 const [file,field]=specs[jobId]
 const spec=(await import('@xivgear/sims/healer/'+file))[field]
 const fixed=gears=>calculateFixedGearset({jobId,jobLevel:100,foodId,gears})
 const base=fixed(candidates[0].gears)
 assert.deepEqual(base.stats,candidates[0].stats)
 const filled=base.gear.map(g=>({id:g.id,materias:Array.from({length:g.materiaSlots},()=>['DHT',12])}))
 const variants=[structuredClone(filled)]
 for(const {materias} of filled)for(const x of materias){
   const before=fixed(filled).stats
   x[0]='SPS'
   const after=fixed(filled).stats
   if(after.SPS-before.SPS!==54){x[0]='DHT';continue}
   assert.equal(before.DHT-after.DHT,54)
   variants.push(structuredClone(filled))
 }
 assert.equal(variants.length,20)
 const m=jobSchema.statModifiers
 const job={...getClassJobStats(jobId),jobStatMultipliers:{strength:m.STR,dexterity:m.DEX,intelligence:m.INT,
   mind:m.MND,vitality:m.VIT,piety:m.PIE,hp:m.hp}}
 for(const [n,gears] of (extra?extra[jobId+'-'+seconds]:variants).entries()){
   const cand=fixed(gears),s=cand.stats
   if(!extra)assert.equal(s.SPS,828+54*n)
   if(!extra)assert.equal(s.DHT,1608-54*n)
   const raw=new RawStats({strength:0,dexterity:0,intelligence:0,mind:s.MND,vitality:s.VIT,crit:s.CRT,
     determination:s.DET,dhit:s.DHT,tenacity:420,skillspeed:420,spellspeed:s.SPS,piety:s.PIE,
     wdPhys:0,wdMag:s.MDMG,weaponDelay:s.DLY/1000})
   const stat=finalizeStats(raw,{},100,getLevelStats(100),jobId,job,0,RACE_STATS.Midlander)
   const sim=spec.makeNewSimInstance()
   sim.settings.usePotion=false
   if('fightTime'in sim.settings)sim.settings.fightTime=seconds
   if('killTime'in sim.settings)sim.settings.killTime=seconds
   Object.assign(sim.cycleSettings,{totalTime:seconds,which:'totalTime',cutoffMode:'lax-gcd'})
   sim.buffManager=BuffSettingsManager.fromSaved({jobs:[],buffs:[]})
   const warnings=[]
   const warn=console.warn
   console.warn=(...xs)=>warnings.push(xs.join(' '))
   const result=await sim.simulate({computedStats:stat,results:{computedStats:stat},getItemInSlot:()=>({}),medicine:undefined})
   console.warn=warn
   assert.equal(result.all.length,jobId==='SGE'?11:19)
   const rotations=result.all.map(chosen=>{
     const rows=chosen.abilitiesUsed.map((r,i)=>{
        const o=r.original??r,a=r.ability??o.ability,e=r.combinedEffects??o.combinedEffects
        assert(a.attackType!=='Auto-attack'&&!a.alternativeScalings?.length&&!a.autoCrit&&!a.autoDh&&!e.forceCrit&&!e.forceDhit)
        return {i,name:a.name,land:(r.usedAt??o.usedAt)+(o.appDelayFromStart??0),p:a.potency??0,
          m:e.dmgMod??1,alpha:e.critChanceIncrease??0,beta:e.dhitChanceIncrease??0,
          direct:o.directDamage?.expected??0,dot:o.dot?{id:a.dot.id,p:a.dot.tickPotency,dur:a.dot.duration,
            unit:o.dot.damagePerTick.expected}:null}
     })
     return {label:chosen.label,sourceDps:chosen.mainDpsResult,sourceTime:chosen.totalTime,rows}
   })
   cases.push({jobId,seconds,n,foodId,gears,s,gcd:cand.effects.gcd,native:result.best.label,
      warningCount:warnings.length,warnings:[...new Set(warnings)],rotations})
 }
}
writeFileSync(out,JSON.stringify(cases))
