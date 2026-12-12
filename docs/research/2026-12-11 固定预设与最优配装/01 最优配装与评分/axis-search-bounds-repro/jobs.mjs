import {readFileSync,writeFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import assert from 'node:assert/strict'
const [repo]=process.argv.slice(2)
globalThis.__FFXIV_GENERATED_DATA_BINARY__=readFileSync(resolve(repo,'src/data/generated-data.bin'))
const [{foods,searchFoods},{jobSchemas},{foodStatsForJob,foodsFor},{getSpeedStat,calculateGcdTier},{combatGcdModifier}]=await Promise.all(['data','jobs','optimizer/equipment-candidates','rules','gcd'].map(x=>import(pathToFileURL(resolve(repo,'src/domain/'+x+'.ts')).href)))
function front(choices,key){
 const groups=Map.groupBy(choices,key),best=[]
 function dom(a,b){return a.v.every((n,i)=>n>=b.v[i])&&(a.id<b.id||a.v.some((n,i)=>n>b.v[i]))}
 for(const group of groups.values()){
    const keep=group.filter(b=>!group.some(a=>dom(a,b)))
    assert(group.every(b=>keep.some(a=>a===b||dom(a,b))))
    best.push(...keep)
 }
 return best
}
const out={all:foods.length,current:searchFoods.length,oldAutoWAR:foodsFor({foodId:0,jobId:"WAR"}).length,jobs:{}}
for(const [id,job] of Object.entries(jobSchemas).filter(([id])=>!['BLU','BST'].includes(id))){
 const sp=getSpeedStat(job),attrs=job.stats.filter(k=>k!==sp),mod=combatGcdModifier(id,100,job.gcdModifier)
 const data=foods.map(food=>{
    const {stats,statRates}=foodStatsForJob(food,id)
    const vec=k=>stats[k]&&statRates[k]?[stats[k],statRates[k]]:[0,0]
    const [cap,rate]=vec(sp)
    return {id:food.id,v:attrs.flatMap(vec),func:[rate,cap].join('/'),fed:s=>s+Math.min(cap,Math.floor(s*rate/100))}
 })
 const all=front(data,a=>a.func)
 const gcd=x=>Math.round(100*calculateGcdTier({[sp]:x},job,100)),q=x=>Math.floor((x-420)*130/2780)
 const tiers=new Map()
 for(let x=420;x<=3200;x++){
    const g=gcd(x)
    if(!tiers.has(g))tiers.set(g,{lo:x,hi:x})
    tiers.get(g).hi=x
 }
 let maxQ=0
 const samples=[613,1294].map(ref=>{
   const g=gcd(ref),{lo,hi}=tiers.get(g)
   assert(gcd(hi+1)<g&&lo>420&&gcd(lo-1)>g)
   const x=Array.from({length:hi-419},(_,i)=>420+i)
   const key=f=>x.map(s=>{const v=f.fed(s);return v>=lo&&v<=hi?v:'-'}).join(',')
   const folded=front(data,key)
   const describe=list=>list.map(x=>x.id).sort((a,b)=>a-b)
   return {ref,g,lo,hi,qCount:q(hi)-q(lo)+1,folded:folded.length,ids:describe(folded)}
 })
 for(const [g,{lo,hi}] of tiers){
    maxQ=Math.max(maxQ,q(hi)-q(lo)+1)
    for(let s=lo;s<=hi;s++)assert(g===Math.floor(Math.floor((1000-q(s))*2.5)*mod/1000))
 }
 out.jobs[id]={sp,mod,attrs,count:all.length,maxQ,samples}
 console.log(id,sp,mod,all.length,maxQ,...samples.map(r=>[r.g,r.lo,r.hi,r.qCount,r.folded].join('/')))
}
assert.equal(Object.keys(out.jobs).length,21)
assert(!out.jobs.WAR.samples[0].ids.includes(46002)&&out.jobs.WAR.samples[1].ids.includes(46002))
writeFileSync('jobs.json',JSON.stringify(out,null,2)+'\n')
