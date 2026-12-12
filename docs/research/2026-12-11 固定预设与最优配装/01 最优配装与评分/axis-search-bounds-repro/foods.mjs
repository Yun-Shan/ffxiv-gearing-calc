import assert from 'node:assert/strict'
import {readFileSync,writeFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
const [repo,domain,out]=process.argv.slice(2)
globalThis.__FFXIV_GENERATED_DATA_BINARY__=readFileSync(resolve(repo,'src/data/generated-data.bin'))
const [{foods},{foodStatsForJob,foodsFor},{calculateFixedGearset}]=await Promise.all(['data','optimizer/equipment-candidates','fixed-gearset'].map(s=>import(pathToFileURL(resolve(repo,'src/domain/'+s+'.ts')))))
const d=JSON.parse(readFileSync(resolve(domain,'domain/domain.json')))
const example=JSON.parse(readFileSync(resolve(domain,'domain/fullpool-seed.json')))
const gears=d.slots.map(slot=>{const c=slot.candidates[example.selection[slot.name]];return {id:c.itemId,materias:c.customStats?[]:c.melds.map(m=>[m.stat,m.grade]),...(c.customStats?{customStats:c.customStats}:{})}})
const auto=foodsFor(d.config).map(x=>x.id)
assert.deepEqual(auto,d.foods.map(f=>f.id))
const catalog=foods.map((food,index)=>{
 const {stats,statRates}=foodStatsForJob(food,'WAR')
 const bonuses={}
 for(const [k,cap] of Object.entries(stats)){
    assert(['CRT','TEN','DHT','SKS','DET','VIT','STR'].includes(k))
    const rate=statRates[k]??0
    assert(rate===0||rate===10||(food.id===4742&&k==="VIT"&&rate===7))
    if(rate>0&&cap>0)bonuses[k]=rate===10?{numerator:1,denominator:10,cap}:{numerator:rate,denominator:100,cap}
 }
 const adjusted=calculateFixedGearset({jobId:'WAR',jobLevel:100,foodId:food.id,gears}).stats
 return {index,id:food.id,name:food.name,itemLevel:food.level,bonuses,adjusted}
})
assert.equal(new Set(catalog.map(x=>x.id)).size,420)
writeFileSync(out,JSON.stringify({catalog,auto}))
