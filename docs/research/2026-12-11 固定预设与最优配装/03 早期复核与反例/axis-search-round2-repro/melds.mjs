import {readFileSync,writeFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import assert from 'node:assert/strict'
const [repo,gear,out]=process.argv.slice(2)
const data=JSON.parse(readFileSync(resolve(gear,'sets.json'),'utf8'))
globalThis.__FFXIV_GENERATED_DATA_BINARY__=readFileSync(resolve(repo,'src/data/generated-data.bin'))
const imp=src=>import(pathToFileURL(resolve(repo,'src/domain/'+src+'.ts')).href)
const {calculateFixedGearset}=await imp('fixed-gearset')
const {regularMateriaMelds}=await imp('optimizer/candidates/materia-enumeration')
const keys=['CRT','DET','DHT','SPS']
const d={}
for(const jobId of ['SCH','SGE','WHM','AST']){
 const {config,candidates}=data.jobs.find(x=>x.jobId===jobId)
 const {foodId}=config
 const evalg=gears=>calculateFixedGearset({jobId,jobLevel:100,foodId,gears})
 const naked=evalg(candidates[0].gears.map(g=>({id:g.id,materias:[]})))
 const slots=naked.gear.map((g,i)=>{
   const opts=[]
   for (const melds of regularMateriaMelds(g,jobId,config,100)){
     assert(melds.length===2&&melds.every(m=>m.grade===12))
     const gear=naked.gear.map(y=>({id:y.id,materias:[]}))
     gear[i].materias=melds.map(m=>[m.stat,m.grade])
     const x=evalg(gear)
     const delta=keys.map(k=>(x.gear[i].finalStats[k]??0)-(g.finalStats[k]??0))
     assert.deepEqual(delta,keys.map(k=>x.stats[k]-naked.stats[k]))
     opts.push({delta,gear:gear[i]})
   }
   return opts
 })
 // Fixed food 49240 already caps both CRT and DET on the bare gear.
 assert.equal(foodId,49240)
 assert(naked.stats.CRT-91>=910 && naked.stats.DET-151>=1510)
 d[jobId]={base:naked.stats,slots}
}
writeFileSync(out,JSON.stringify(d))
