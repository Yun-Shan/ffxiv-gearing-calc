import {readFileSync,writeFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import assert from 'node:assert/strict'
const [repo]=process.argv.slice(2)
globalThis.__FFXIV_GENERATED_DATA_BINARY__=readFileSync(resolve(repo,'src/data/generated-data.bin'))
const [{foods,searchFoods},{jobSchemas},{foodsFor,foodStatsForJob}]=await Promise.all(['data','jobs','optimizer/equipment-candidates'].map(x=>import(pathToFileURL(resolve(repo,'src/domain/'+x+'.ts')).href)))
let result={all:foods.length,withVIT:foods.filter(f=>f.stats.VIT>0).length,withBest:foods.filter(f=>f.best).length,offensive:foods.filter(f=>['CRT','DET','DHT'].some(k=>f.stats[k])).length,current:searchFoods.length,auto:foodsFor({foodId:0,jobId:'WAR'}).length,jobs:{}}
for(const j of Object.keys(jobSchemas).filter(k=>!['BLU','BST'].includes(k))){
 const sp=jobSchemas[j].stats.includes('SKS')?'SKS':'SPS'
 const rest=jobSchemas[j].stats.filter(k=>k!==sp)
 const vec=(f,attr)=>{
    const {stats,statRates}=foodStatsForJob(f,j)
    return attr.flatMap(k=>stats[k]&&statRates[k]?[stats[k],statRates[k]]:[0,0])
 }
 const data=foods.map(f=>({id:f.id,sp:vec(f,[sp]).join('/'),v:vec(f,rest)}))
 const dominates=(a,b)=>a.sp===b.sp&&a.v.every((n,i)=>n>=b.v[i])&&(a.v.some((n,i)=>n>b.v[i])||a.id<b.id)
 const maximal=data.filter(b=>!data.some(a=>dominates(a,b)))
 const missing=pool=>data.filter(b=>!pool.some(a=>a.id===b.id||dominates(a,b)||a.sp===b.sp&&a.v.every((n,i)=>n===b.v[i]))).map(x=>x.id)
 assert.equal(missing(maximal).length,0)
 const ids=new Set(searchFoods.map(f=>f.id))
 result.jobs[j]={stats:rest,sp,count:maximal.length,front:maximal.map(f=>f.id),uncoveredBy111:missing(data.filter(r=>ids.has(r.id))),speedsAbsentFrom111:[...new Set(data.filter(r=>!data.some(a=>ids.has(a.id)&&a.sp===r.sp)).map(r=>r.sp))]}
}
writeFileSync('food.json',JSON.stringify(result,null,2))
