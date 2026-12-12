// Node 24.24.0 with TypeScript strip. Run in an output directory, pass checkout path.
import {readFileSync,writeFileSync} from 'node:fs'
import {pathToFileURL} from 'node:url'
import {resolve} from 'node:path'
import {createHash} from 'node:crypto'
import assert from 'node:assert/strict'
const repo=resolve(process.argv[2])
const bytes=readFileSync(resolve(repo,'src/data/generated-data.bin'))
const digest=createHash('sha256').update(bytes).digest('hex')
assert.equal(digest,'1207891e70a28006357c32cb21bc0672e95899d14e2777eae1a80e61e81952ec')
globalThis.__FFXIV_GENERATED_DATA_BINARY__=bytes
const load = p=>import(pathToFileURL(resolve(repo,'src/domain/'+p+'.ts')).href)
const [D,R,M,G,F,J,S,X,C,CTX]=await Promise.all(['data','rules','optimizer/candidates/materia-rules','gear-options','optimizer/candidates/foods','job-stats','item-special-bonus','fixed-gearset','optimizer/candidates/gear-candidates','optimizer/context'].map(load))
const {gameData:d,gears,foods}=D
const report={digest,version:d.version,levelRange:[d.gearMinLevel,d.gearMaxLevel],catalog:gears.length,foods:foods.length,foodsWithSpeed:{},jobs:{}}
for(const speed of ['SKS','SPS']){
 const f=foods.filter(f=>f.stats[speed]>0&&f.statRates[speed]>0)
 const b=d.jobLevelModifiers[100].sub
 const gain=f=>R.applyFood({[speed]:b},f.stats,f.statRates)[speed]-b
 report.foodsWithSpeed[speed]={count:f.length,maxSoloGainAt100:Math.max(...f.map(gain)),examples:f.sort((a,b)=>b.level-a.level).slice(0,3).map(x=>({id:x.id,name:x.name,cap:x.stats[speed],rate:x.statRates[speed],gainAt100:gain(x)}))}
 const levels={}
 for(const {jobLevel:level} of d.sync.levels){
    const {sub,div}=d.jobLevelModifiers[level]
    const freq={}
    const totals=foods.map(food=>R.applyFood({[speed]:sub},food.stats,food.statRates)[speed])
    for(const stat of totals){
       const q=Math.floor(130*(stat-sub)/div)
       freq[q]=(freq[q]??0)+1
    }
    levels[level]={base:sub,div,uniqueSpeed:new Set(totals).size,max:Math.max(...totals),uniqueQ:Object.keys(freq).length,foodsByQ:freq}
 }
 report.foodsWithSpeed[speed].foodOnlyByLevel=levels
 assert.deepEqual(Object.keys(levels[100].foodsByQ),['0','1'])
}
const show=g=>({id:g.id,name:g.name,level:g.level,slot:g.slot,stats:g.stats})
const summarize=gs=>({count:gs.length,maxItemLevel:gs.length?Math.max(...gs.map(g=>g.level)):null,slots:[...new Set(gs.map(g=>g.slot))].sort(),examples:gs.sort((a,b)=>b.level-a.level).slice(0,4).map(show)})
for(const job of Object.values(d.jobSchemas)){
 const jobId=job.id
 if(['BLU','BST'].includes(jobId))continue
 const main=R.getSpeedStat(job)
 const other=main==='SKS'?'SPS':'SKS'
 const config={jobId,minItemLevel:0,maxItemLevel:9999,foodId:0,clanIndex:0,gcdChoices:[2.5],objective:'damage',maximizeTenacity:false}
 const slots=G.slotsForJob(jobId).filter(k=>k!=='ring2')
 const raw=gears.filter(g=>g.jobs.includes(jobId)&&g.equipLevel<=G.jobLevelFor(config)&&slots.includes(g.slot))
 const eligible=slots.flatMap(slot=>G.gearOptionsFor(config,slot))
 const baseOther=g=>(R.concretizeGearStats(g.stats,job)[other]??0)>0
 const special=g=>(R.concretizeGearStats(g.specialStats??{},job)[other]??0)>0
 const custom=g=>g.customParameters?.some(s=>s.stat===other)||g.resistanceWeaponAdjust?.stats.includes(other)
 const hasFood=f=>f.stats[other]>0&&f.statRates[other]>0
 const projected=f=>hasFood(F.foodStatsForJob(f,jobId))
 const auto=F.foodsFor(config)
 const entry={main,other,level:G.jobLevelFor(config),statInSchema:job.stats.includes(other),base:R.calculateBaseStats(job,100)[other]??null,rawGear:raw.length,searchGear:eligible.length,rawBaseOther:summarize(raw.filter(baseOther)),searchBaseOther:summarize(eligible.filter(baseOther)),rawSpecialOther:summarize(raw.filter(special)),activeSpecial:summarize(raw.filter(g=>S.itemSpecialBonusAdditions(g,job,S.enabledItemSpecialBonusesForJob(jobId))[other]>0)),rawCustomOther:summarize(raw.filter(custom)),searchCustomOther:summarize(eligible.filter(custom)),automaticOther:M.materiaAttributeStats(jobId).includes(other),lockedOther:M.forcedAllowedMateriaStats(jobId).includes(other),applies:J.isStatApplicableToJob(job,other),rawOtherFood:foods.filter(hasFood).length,projectedOtherFood:foods.filter(projected).length,oldAutomaticOtherFood:auto.filter(hasFood).length}
 const eq=eligible.find(g=>g.level>=780&&g.materiaSlots>0&&!g.customParameters&&!g.resistanceWeaponAdjust)
 const meld=M.materiaForGrade(other,12)
 const request=Array(M.forcedMateriaCapacity(eq)).fill(null)
 request[0]=meld
 assert(M.materiaAllowedAtPosition(eq,0,meld))
 try{M.validateForcedRegularMateria(eq,jobId,request);entry.testForced='accepted'}
 catch(e){entry.testForced=e.message}
 assert.match(entry.testForced,/不能镶嵌/)
 assert(!entry.statInSchema && entry.base===null && !entry.applies && !entry.automaticOther && !entry.lockedOther)
 assert(!entry.rawCustomOther.count && !entry.rawSpecialOther.count && !entry.projectedOtherFood)
 assert.equal(entry.rawBaseOther.maxItemLevel,270)
 assert.deepEqual(raw.map(g=>g.id).sort(),eligible.map(g=>g.id).sort())
 const stray=raw.filter(baseOther).sort((a,b)=>b.level-a.level||a.id-b.id)[0]
 const candidates=C.makeGearCandidates(stray,stray.slot,config,new Map())
 assert(candidates.length && candidates.every(c=>c.gear.finalStats[other]>0 && !c.equipment.baseParams.some(v=>v.baseParamId===CTX.attributeIndex.get(other))))
 entry.exampleOmittedFromSolver={id:stray.id,stat:other,value:candidates[0].gear.finalStats[other],candidateCount:candidates.length}
 // Real fixed-gear input with no cross-speed gear. Leave physical sockets unfilled on purpose.
 // Compare the current job-filtered project to hypothetical food bonuses on the bare sub-stat base.
 const ids=[]
 const loadout=G.slotsForJob(jobId).map(slot=>{
    const g=eligible.filter(g=>g.slot===(slot==='ring2'?'ring':slot)&&g.level>=780&&!g.customParameters&&!g.resistanceWeaponAdjust&&!ids.includes(g.id)).sort((a,b)=>b.level-a.level||a.id-b.id)[0]
    ids.push(g.id)
    return {id:g.id,materias:[]}
 })
 const food=foods.find(f=>f.id===(other==='SKS'?49239:49244))
 const input={jobId,jobLevel:100,foodId:food.id,gears:loadout}
 const calc=X.calculateFixedGearset(input)
 assert.equal(calc.stats[other],undefined)
 const sub=d.jobLevelModifiers[100].sub
 const after=R.applyFood({[other]:sub},food.stats,food.statRates)[other]
 assert.equal(after-sub,42)
 const merged=F.createFoodInfo(food,config,100)
 assert(!merged.baseParams.some(v=>v.baseParamId===CTX.attributeIndex.get(other)))
 entry.foodProjection={ids,foodId:food.id,name:food.name,rawStats:food.stats,projectStats:calc.stats,projectGain:calc.food.actualStats[other]??0,beforeIfKept:sub,afterIfKept:after}
 const inserted=loadout.map(g=>g.id===eq.id?{...g,materias:[[other,12]]}:g)
 if (!ids.includes(eq.id)) {
    const pos=G.slotsForJob(jobId).indexOf(eq.slot)
    inserted[pos]={id:eq.id,materias:[[other,12]]}
 }
 try{X.calculateFixedGearset({...input,gears:inserted});entry.fixedOtherTest='accepted'}
 catch(e){entry.fixedOtherTest=e.message}
 assert.match(entry.fixedOtherTest,/不能镶嵌/)
 report.jobs[jobId]=entry
 console.log(jobId,entry.main,entry.rawGear,entry.searchGear,entry.rawBaseOther.count,entry.searchBaseOther.count,entry.rawSpecialOther.count,entry.rawCustomOther.count,entry.projectedOtherFood,entry.oldAutomaticOtherFood)
}
assert.equal(Object.keys(report.jobs).length,21)
writeFileSync('secondary-speed.json', JSON.stringify(report,null,2)+'\n')
