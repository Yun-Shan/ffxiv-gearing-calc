/** Run one fixed preset per job; use fresh sim for each call (no cross-stat cache). */
import {readFileSync,writeFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {createHash} from 'node:crypto'
import assert from 'node:assert/strict'
import {finalizeStats} from '@xivgear/xivmath/xivstats'
import {RawStats} from '@xivgear/xivmath/geartypes'
import {getLevelStats,getClassJobStats,RACE_STATS} from '@xivgear/xivmath/xivconstants'
import {BuffSettingsManager} from '@xivgear/sims/common/party_comp_settings'
const [repo,sets,out]=process.argv.slice(2)
const data=JSON.parse(readFileSync(sets))
const bin=readFileSync(resolve(repo,'src/data/generated-data.bin'))
globalThis.__FFXIV_GENERATED_DATA_BINARY__=bin
const hash=x=>createHash('sha256').update(x).digest('hex')
assert.equal(hash(bin),data.sha256)
const imp=path=>import(pathToFileURL(resolve(repo,'src/domain/'+path+'.ts')).href)
const [{calculateFixedGearset},{gcdCentisecondsForSpeed,combatGcdModifier}]=await Promise.all([imp('fixed-gearset'),imp('gcd')])
const catalog={
 PLD:['tank/pld/pld_sheet_sim','pldSpec'],WAR:['tank/war/war_sheet_sim','warSpec'],DRK:['tank/drk/drk_sheet_sim','drkSpec'],GNB:['tank/gnb/gnb_sheet_sim','gnbSpec'],
 MNK:['melee/mnk/mnk_sim','mnkSpec','solar lunar'],DRG:['melee/drg/drg_sim','drgSpec'],NIN:['melee/nin/nin_lv100_sim','ninSpec'],SAM:['melee/sam/sam_lv100_sim','samSpec','2.14 GCD Rotation'],RPR:['melee/rpr/rpr_sheet_sim','rprSheetSpec'],VPR:['melee/vpr/vpr_sheet_sim','vprSheetSpec'],
 MCH:['ranged/mch/mch_sheet_sim','mchSheetSpec'],
 WHM:['healer/whm_new_sheet_sim','whmNewSheetSpec','Normal DoT'],SCH:['healer/sch_sheet_sim','schNewSheetSpec','Normal DoT'],AST:['healer/ast_sheet_sim','astNewSheetSpec','Normal DoT'],SGE:['healer/sge_sheet_sim_mk2','sgeNewSheetSpec','Normal DoT'],BLM:['caster/blm/blm_sheet_sim','blmSpec']
}
const us=s=>Math.round(s*1e6)
const eq=(a,b)=>JSON.stringify(a)===JSON.stringify(b)
const q=x=>Math.floor(130*(x-420)/2780)
import {appendFileSync} from 'node:fs'
const debug=console.error
console.debug=console.log=()=>{}
const duration=Number(process.argv[5]??125)
const end=duration*1e6
const byJob={}
const save=r=>appendFileSync(out,JSON.stringify(r)+'\n')
writeFileSync(out,'')
for(const j of data.jobs.filter(j=>catalog[j.jobId])){
 const {jobId,jobSchema:sch,candidates}=j,[path,field,label='Unnamed #1']=catalog[jobId]
 const spec=(await import('@xivgear/sims/'+path))[field]
 const m=sch.statModifiers
 const job={...getClassJobStats(jobId),jobStatMultipliers:{strength:m.STR,dexterity:m.DEX,intelligence:m.INT,mind:m.MND,vitality:m.VIT,piety:m.PIE,hp:m.hp}}
 const sp=sch.stats.includes('SKS')?'SKS':'SPS',mod=combatGcdModifier(jobId,100,sch.gcdModifier)
 const gcd=x=>gcdCentisecondsForSpeed(x,{sub:420,div:2780},mod)
 const fixed=gears=>calculateFixedGearset({jobId,jobLevel:100,foodId:49240,gears})
 const base=fixed(candidates[0].gears)
 assert.deepEqual(base.stats,candidates[0].stats)
 const T=j.jobId
 function probe(s,real){
    let warns=[],outside=[]
    console.error=console.warn=(...msg)=>warns.push(msg.join(" "))
    const groups=new Map()
   const raw=new RawStats({strength:s.STR??0,dexterity:s.DEX??0,intelligence:s.INT??0,mind:s.MND??0,vitality:s.VIT,crit:s.CRT,determination:s.DET,dhit:s.DHT,tenacity:s.TEN??420,skillspeed:s.SKS??420,spellspeed:s.SPS??420,piety:s.PIE??0,wdPhys:s.PDMG??0,wdMag:s.MDMG??0,weaponDelay:s.DLY/1000})
   const stat=finalizeStats(raw,{},100,getLevelStats(100),jobId,job,0,RACE_STATS.Midlander)
   const sim=spec.makeNewSimInstance()
   sim.settings.usePotion=false
   for(const key of ['fightTime','killTime'])if(key in sim.settings)sim.settings[key]=duration
   Object.assign(sim.cycleSettings,{totalTime:duration,which:'totalTime',cutoffMode:'lax-gcd'})
   sim.buffManager=BuffSettingsManager.fromSaved({jobs:[],buffs:[]})
   const get=sim.getRotationsToSimulate.bind(sim)
   sim.getRotationsToSimulate=set=>{
     const list=get(set)
     return list.map((rot,i)=>{
        const key=rot.name??('Unnamed #'+(i+1))
        assert(!groups.has(key))
        const note=[]
        groups.set(key,note)
        return {...rot,apply(cp){
          const orig=warns
          warns=note
          try{rot.apply(cp)}finally{warns=orig}
        }}
     })
   }
   const gear={computedStats:stat,results:{computedStats:stat},getItemInSlot:()=>({}),medicine:undefined}
   const all=sim.generateRotations(gear)
   for(const [key,cp] of all){
     const w=groups.get(key),orig=warns
     warns=w
     const rows=cp.finalizedRecords.filter(ev=>ev.ability).map(ev=>{
       const o=ev.original,a=ev.ability,start=ev.usedAt,t=us(start),ss=us(start+(o.snapshotTimeFromStart??0)),l=us(start+(o.appDelayFromStart??0))
       const e=ev.combinedEffects??o.combinedEffects??{},scale=a.alternativeScalings??[]
       const dot=o.dot?[a.dot.id,a.dot.tickPotency,a.dot.duration==='indefinite'?1e4:a.dot.duration]:null
       const kind=a.attackType==='Auto-attack'?'aa':scale.some(x=>/queen|pet|shadow/i.test(x))?'pet':a.type==='gcd'?'gcd':'other'
       return [a.id,a.name,kind,t,ss,l,a.potency,a.attackType,!!a.autoCrit||!!e.forceCrit,!!a.autoDh||!!e.forceDhit,scale,e.critChanceIncrease??0,e.dhitChanceIncrease??0,e.dmgMod??1,dot,(o.buffs??[]).map(b=>b.name).sort(),!!a.modifyDamage]
     })
     warns=orig
     save({job:T,label:key,main:key===label,g:gcd(s[sp]),q:q(s[sp]),s:s[sp],real,warnings:[...new Set([...orig,...w])],rows})
   }
   console.error=debug
   return all.length
 }
 const choicesByGcd=new Map()
 const filled=base.gear.map(g=>({id:g.id,materias:Array.from({length:g.materiaSlots},()=>['DHT',12])}))
 function store(){
   const v=fixed(filled)
   assert.equal(v.effects.gcd,gcd(v.stats[sp])/100)
   const list=choicesByGcd.get(v.effects.gcd)??[]
   list.push({stats:v.stats,gears:structuredClone(filled)})
   choicesByGcd.set(v.effects.gcd,list)
 }
 store()
 for(const gear of filled)for(const meld of gear.materias){
   const before=fixed(filled).stats
   meld[0]=sp
   const after=fixed(filled).stats
   if(after[sp]-before[sp]!==54||after.DHT!==before.DHT-54){meld[0]='DHT';continue}
   store()
 }
 // Also test capped speed stones where a second meld increases speed by less than 54.
 const zero=base.gear.map(g=>({id:g.id,materias:Array.from({length:g.materiaSlots},()=>['DHT',12])}))
 const blank=fixed(zero).stats,states=new Map([[0,zero]])
 for(const [i,g] of zero.entries()){
   const old=[...states.entries()]
   for(let n=1;n<=g.materias.length;n++){
     const before=structuredClone(zero)
     for(let m=0;m<n;m++)before[i].materias[m][0]=sp
     const extra=fixed(before).stats[sp]-blank[sp]
     if(extra<=(n-1)*54)continue
     for(const [prev,gear] of old){
       const y=structuredClone(gear)
       y[i]=before[i]
       if(!states.has(prev+extra))states.set(prev+extra,y)
     }
   }
 }
 for(const [inc,gear] of states){
   const v=fixed(gear)
   assert.equal(v.stats[sp],inc+blank[sp])
   assert.equal(v.effects.gcd,gcd(v.stats[sp])/100)
   const list=choicesByGcd.get(v.effects.gcd)??[]
   if(!list.some(x=>x.stats[sp]===v.stats[sp]))list.push({stats:v.stats,gears:gear})
   choicesByGcd.set(v.effects.gcd,list)
 }
 for(const list of choicesByGcd.values())list.sort((a,b)=>a.stats[sp]-b.stats[sp])
 const base0=blank
 const start=Date.now()
 const record=[]
 const valid=[...choicesByGcd.keys()].map(x=>Math.round(100*x))
 const table=new Map()
 for(let s=420;s<=3600;s++){
    const g=gcd(s)
    if(!valid.includes(g)) continue
    const id=[g,q(s)].join('/')
    if(!table.has(id))table.set(id,{g,q:q(s),min:s})
    table.get(id).max=s
 }
 let n=0
 for(const row of table.values()){
   const material=choicesByGcd.get(row.g/100).filter(y=>q(y.stats[sp])===row.q)
   const test={...base0,[sp]:row.min}
   n+=probe(test,false)
   for(const cand of material)n+=probe(cand.stats,true)
   record.push({...row,witnesses:material})
 }
 byJob[T]={sp,primary:label,schemaMod:mod,food:49240,control:base0,record}
 debug(T,table.size,n,Date.now()-start)
 writeFileSync(out+'.input.json',JSON.stringify({duration,byJob}))
}
