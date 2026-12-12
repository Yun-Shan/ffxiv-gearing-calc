import {readFileSync, writeFileSync} from 'node:fs'
import {createHash} from 'node:crypto'
import assert from 'node:assert/strict'
import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
const source=p=>pathToFileURL(resolve(process.argv[2],'src',p))
const data=readFileSync(source('data/generated-data.bin'))
const D=JSON.parse(readFileSync('domain/domain.json'))
assert.equal(createHash('sha256').update(data).digest('hex'),D.provenance.binarySha256)
globalThis.__FFXIV_GENERATED_DATA_BINARY__=new Uint8Array(data)
const {calculateFixedGearset}=await import(source('domain/fixed-gearset.ts'))
const {slotsForJob}=await import(source('domain/gear-options.ts'))
const R=JSON.parse(readFileSync('search/mip420-result.json'))
const gears=slotsForJob('WAR').map(slot=>{
 const c=D.slots.find(s=>s.name===slot).candidates[R.selection[slot]]
 if(c.customStats)return {id:c.itemId,customStats:c.customStats,materias:[]}
 assert.equal(c.melds.length,2)
 assert(c.melds.every(m=>m.grade===12))
 return {id:c.itemId,materias:c.melds.map(m=>[m.stat,m.grade])}
})
const F=calculateFixedGearset({jobId:'WAR',jobLevel:100,foodId:R.foodId,gears})
assert.equal(F.effects.gcd,2.47)
const E={CRT:3605,STR:6471,PDMG:158,DLY:3360,TEN:676,SKS:622,DET:3042,DHT:1122}
for(const [k,v] of Object.entries(E))assert.equal(F.stats[k],v)
writeFileSync('fixed420.json',JSON.stringify({gcd:F.effects.gcd,stats:F.stats,gears},null,2))
console.log(F.effects.gcd,F.stats)
