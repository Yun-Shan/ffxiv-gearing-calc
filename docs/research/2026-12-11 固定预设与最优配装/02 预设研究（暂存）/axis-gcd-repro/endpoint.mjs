import {readFileSync,writeFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import assert from 'node:assert/strict'
import {finalizeStats} from '@xivgear/xivmath/xivstats'
import {RawStats} from '@xivgear/xivmath/geartypes'
import {getLevelStats,getClassJobStats,RACE_STATS} from '@xivgear/xivmath/xivconstants'
import {BuffSettingsManager} from '@xivgear/sims/common/party_comp_settings'
import {gnbSpec} from '@xivgear/sims/tank/gnb/gnb_sheet_sim'
const [repo,file,setsfile,out]=process.argv.slice(2)
const load=f=>JSON.parse(readFileSync(f))
const {byJob,duration}=load(file+'.input.json')
assert(duration===120)
const m=load(setsfile).jobs.find(x=>x.jobId==='GNB').jobSchema.statModifiers
const job={...getClassJobStats('GNB'),jobStatMultipliers:{strength:m.STR,dexterity:m.DEX,intelligence:m.INT,mind:m.MND,vitality:m.VIT,piety:m.PIE,hp:m.hp}}
globalThis.__FFXIV_GENERATED_DATA_BINARY__=readFileSync(resolve(repo,'src/data/generated-data.bin'))
const [{calculateFixedGearset},{foods}]=await Promise.all(['fixed-gearset','data'].map(p=>import(pathToFileURL(resolve(repo,'src/domain/'+p+'.ts')).href)))
const log=console.error
console.debug=console.log=()=>{}
const gear=byJob.GNB.record.flatMap(e=>e.witnesses).find(x=>x.stats.SKS===798).gears
const check=foodId=>calculateFixedGearset({jobId:'GNB',jobLevel:100,gears:gear,foodId})
const found=new Map()
for(const f of [...foods].sort((a,b)=>b.level-a.level||a.id-b.id)){
 const x=check(f.id)
 if(x.effects.gcd!==2.45)continue
 const s=x.stats,q=Math.floor(130*(s.SKS-420)/2780)
 if(found.has(q))continue
 const raw=new RawStats({strength:s.STR,vitality:s.VIT,crit:s.CRT,determination:s.DET,dhit:s.DHT,tenacity:s.TEN,skillspeed:s.SKS,spellspeed:420,wdPhys:s.PDMG,wdMag:0,weaponDelay:s.DLY/1000})
 const stat=finalizeStats(raw,{},100,getLevelStats(100),'GNB',job,0,RACE_STATS.Midlander)
 assert.equal(stat.gcdPhys(2.5),2.45)
 const sim=gnbSpec.makeNewSimInstance()
 sim.settings.usePotion=false
 sim.settings.fightTime=120
 Object.assign(sim.cycleSettings,{totalTime:120,which:'totalTime',cutoffMode:'lax-gcd'})
 sim.buffManager=BuffSettingsManager.fromSaved({jobs:[],buffs:[]})
 const notes=[]
 console.error=console.warn=(...a)=>notes.push(a.join(' '))
 const input={computedStats:stat,results:{computedStats:stat},getItemInSlot:()=>({}),medicine:undefined}
 const res=await sim.simulate(input)
 const rows=res.all[0].abilitiesUsed.filter(e=>e.ability.type==='gcd').map(ev=>[ev.ability.name,Math.round(ev.usedAt*1e6),Math.round((ev.usedAt+ev.original.appDelayFromStart)*1e6)])
 const n=rows.filter(r=>r[2]>=0&&r[2]<120e6).length
 found.set(q,{foodId:f.id,name:f.name,stats:s,q,n,rows,warnings:notes})
 log(f.id,f.name,s.SKS,q,n,rows.at(-1),notes)
}
assert.deepEqual([...found.keys()].sort(),[17,18,19,20])
const real=[17,18,19,20].map(k=>found.get(k))
assert.deepEqual(real.map(e=>e.n),[50,49,50,50])
assert(real.every(e=>!e.warnings.length))
writeFileSync(out,JSON.stringify({duration,job:'GNB',gcd:2.45,gear,real},null,2))
