// Node 24. Supply the same loader and PACKAGES as the other XIVGear tests.
// node --import ./loader.mjs strict5.mjs REPO ROSTER_GEAR_DIR OUTPUT
import {readFileSync,writeFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {createHash} from 'node:crypto'
import assert from 'node:assert/strict'
import {spsToGcd,sksToGcd,sksTickMulti} from '@xivgear/xivmath/xivmath'
import {getLevelStats,CAST_SNAPSHOT_PRE} from '@xivgear/xivmath/xivconstants'
import {Red,Green,Blue} from '@xivgear/sims/caster/pct/pct_actions'
const [repo,dir,out]=process.argv.slice(2)
const read=name=>JSON.parse(readFileSync(resolve(dir,name+'.json')))
const sets=read('sets')
const bin=readFileSync(resolve(repo,'src/data/generated-data.bin'))
assert.equal(createHash('sha256').update(bin).digest('hex'),sets.sha256)
globalThis.__FFXIV_GENERATED_DATA_BINARY__=bin
const {calculateFixedGearset}=await import(pathToFileURL(resolve(repo,'src/domain/fixed-gearset.ts')))
const level=getLevelStats(100)
assert.equal(CAST_SNAPSHOT_PRE,0.5)
const us=x=>Math.round(1e6*x)
// Shell cfaa25dc02e964f66950bb94d45ad6dd2025dfd5, src/Game/XIVMath.ts 215-238, no haste.
// Equivalent integer formula for 100, no modifiers. Not executing the Shell simulator.
// GameConfig.ts 497 and Common.ts 8 use constant 500 ms before cast completion.
// Jobs/SMN.ts 467-476 and Jobs/RDM.ts 435-441. Verthunder III is instant via Dualcast.
function shellCastMs(baseMs,speed){return Math.floor((1000-Math.floor(130*(speed-420)/2780))*baseMs/1000)}
const baseMs=new Map([[15989,0],[15990,0],[16495,0],[3579,1500],[37004,2000],[25855,0],...[Red,Green,Blue].map(s=>[s.id,1000*s.cast])])
const jobs=[]
for(const jobId of ['BRD','DNC','PCT','SMN','RDM']){
 const fromShell=['BRD','SMN','RDM'].includes(jobId)
 const physical=['BRD','DNC'].includes(jobId)
 const sp=physical?'SKS':'SPS'
 const {config,candidates}=sets.jobs.find(j=>j.jobId===jobId)
 const fixed=gears=>calculateFixedGearset({jobId,jobLevel:100,foodId:config.foodId,gears})
 const original=fixed(candidates[0].gears)
 const src=read(fromShell?'shell-scored':'slices').job.find(j=>j.jobId===jobId).candidates[0]
 assert.deepEqual(original.stats,src.stats)
 const speed0=src.stats[sp]
 const gcd=s=>(physical?sksToGcd:spsToGcd)(2.5,level,s)
 const points=[]
 for(let s=420;s<2600;s++)if(gcd(s)===src.mainGcd)points.push(s)
 const panels=(physical?[2,3]:[0,1]).map(n=>{
  const gears=original.gear.map((g,i)=>({id:physical&&g.slot==='hands'?50870:g.id,
    materias:Array.from({length:g.materiaSlots},(_,k)=>[2*i+k<n?sp:'DHT',12])}))
  const x=fixed(gears)
  assert.equal(x.effects.gcd,src.mainGcd)
  assert.equal(x.stats[sp],(physical?420:1492)+54*n)
  return {speed:x.stats[sp],stats:x.stats,gears}
 })
 const rows=src.rows.filter(r=>r.attackType!=='Auto-attack').map(r=>{
    const id=r.id,base=baseMs.get(id)
    assert.notEqual(base,undefined)
    const start=us(r.start??r.sourceTime),lag=us(r.land-r.snapshot)
    const frame=s=>{
      const xivCast=base?us(spsToGcd(base/1000,level,s)):0
      const cast=fromShell?1000*shellCastMs(base,s):xivCast
      const snapshot=start+Math.max(0,cast-500000)
      return {speed:s,cast,snapshot,land:snapshot+lag,xivCast}
    }
    assert.equal(frame(speed0).snapshot,us(r.snapshot))
    assert.equal(frame(speed0).land,us(r.land))
    const states=panels.map(p=>frame(p.speed))
    const distinct=k=>[...new Set(points.map(s=>frame(s)[k]))]
    return {id,name:r.name,start,baseMs:base,states,shift:states[1].snapshot-states[0].snapshot,
        allSpeedSnapshots:distinct('snapshot'),allSpeedXivCast:distinct('xivCast')}
 })
 assert.equal(rows.length,3)
 for(let i=1;i<3;i++)assert(rows[i].start-rows[i-1].start>=us(src.mainGcd))
 jobs.push({jobId,clock:fromShell?'Shell-ms reconstructed':'XIVGear-centisecond',gcd:src.mainGcd,stat:sp,
  food:config.foodId,integerSpeedRange:[points[0],points.at(-1)],panels,rows,
  autoCount:src.rows.filter(r=>r.attackType==='Auto-attack').length,
  autoMulti:jobId==='DNC'?panels.map(p=>sksTickMulti(level,p.speed)):null})
}
const metadata={timeUnit:'us except baseMs and gcd in seconds',scope:'Fixed start and application delay after snapshot. Level 100, no haste. Retain instant-cast choice. Static arithmetic only. No Shell runtime, new proc, full resource validation or long axis. Values inside full speed ranges need not all be reachable.',jobs}
writeFileSync(out,JSON.stringify(metadata,null,2))
for(const j of jobs)console.log(j.jobId,j.integerSpeedRange,j.panels.map(p=>p.speed),j.rows.map(r=>r.shift),j.rows[0].allSpeedSnapshots,j.rows[0].allSpeedXivCast,j.autoMulti)
