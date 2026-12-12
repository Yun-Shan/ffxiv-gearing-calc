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
const nonAA=r=>r.filter(a=>!a.auto&&a.l>=0&&a.l<125e6)
// Fingerprint of archived hit functions, phase zero. Diagnostics only, no proof of feasibility.
function digest(rows) {
   const groups=new Map(), byDot=new Map(), contact=[]
   const add=(r,dot)=>{
     const v=r.f,sc=dot?[]:v.scale
     const sk=r.auto||sc.includes('Add Skill Speed Multiplier')||(dot&&v.type==='Weaponskill')
     const response=[dot?v.dot.p:v.p,r.auto,!dot&&v.crit,!dot&&v.dhit,sc,sk?'SKS':dot?'SPS':'-',v.a,v.b,v.mult]
     const key=JSON.stringify(response)
     contact.push([key,r.s]);groups.set(key,(groups.get(key)??0)+1)
   }
   for(const r of rows){
     if(r.land)add(r,false)
     const dot=r.f.dot
     if(!dot)continue
     const key=JSON.stringify([r.f.src,dot.id])
     if(!byDot.has(key))byDot.set(key,[])
     byDot.get(key).push(r)
   }
   const ticks={}
   for(const list of byDot.values())for(const [i,r] of list.entries()){
     const last=Math.min(125e6,r.l+r.f.dot.duration*1e6,list[i+1]?.l??Infinity)
     for(let t=Math.max(0,Math.ceil(r.l/3e6)*3e6);t<last;t+=3e6){
       add(r,true)
       ticks[r.name]=(ticks[r.name]??0)+1
     }
   }
   const keyed=rows=>JSON.stringify(rows.sort())
   const windows=[7e6,7.2e6]
   const inWindow=(time,width)=>contact.filter(([k,s])=>s>=time&&s<time+width).map(([k])=>k)
   const incoming=windows.map(x=>keyed(inWindow(x,20e6)))
   const starts=Array.from({length:121},(_,i)=>i*100000)
   return {signature:keyed([...groups.entries()]),ticks,incoming,scan:starts.map(t=>keyed(inWindow(t,20e6)))}
}
const result={version:'XIVGear 3515071d29985aae7e8fbd9ae795d546d72a2ef5',time:125,level:100,partyBonus:0,potion:false,external:[],cutoff:'lax-gcd, landing [0,125), integer us',jobs:[]}
const debug=console.error
console.debug=console.log=()=>{}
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
 async function run(s,freeze){
   let trace=[]
   const raw=new RawStats({strength:s.STR??0,dexterity:s.DEX??0,intelligence:s.INT??0,mind:s.MND??0,vitality:s.VIT,crit:s.CRT,determination:s.DET,dhit:s.DHT,tenacity:s.TEN??420,skillspeed:s.SKS??420,spellspeed:s.SPS??420,piety:s.PIE??0,wdPhys:s.PDMG??0,wdMag:s.MDMG??0,weaponDelay:s.DLY/1000})
   const stat=finalizeStats(raw,{},100,getLevelStats(100),jobId,job,0,RACE_STATS.Midlander)
   const sim=spec.makeNewSimInstance()
   sim.settings.usePotion=false
   for(const key of ['fightTime','killTime'])if(key in sim.settings)sim.settings[key]=125
   Object.assign(sim.cycleSettings,{totalTime:125,which:'totalTime',cutoffMode:'lax-gcd'})
   sim.buffManager=BuffSettingsManager.fromSaved({jobs:[],buffs:[]})
   const get=sim.getRotationsToSimulate.bind(sim)
   sim.getRotationsToSimulate=set=>{
     const list=get(set),chosen=list.filter((r,i)=>(r.name??'Unnamed #'+(i+1))===label)
     assert.equal(chosen.length,1,jobId+' '+label+' '+list.map(r=>r.name))
     const old=chosen[0]
     // Retain the unmodified native job code, inserting waits only before actions.
     return [{...old,apply(cp){
        const use=cp.use.bind(cp)
        cp.use=function(a){
           const i=trace.length,expected=freeze?.[i]
           const key=[a.id,a.name]
           if(expected && cp.combatStarted && expected.time>=0 && eq(key,expected.key)){
              const next=Math.max(cp.currentTime,a.type==='gcd'?cp.nextGcdTime:-Infinity)
              if(us(next)<us(expected.time))cp.advanceTo(expected.time)
           }
           const base=cp.allRecords.length
           const which=trace.length
           trace.push({key})
           const v=use(a)
           const done=cp.allRecords.slice(base).filter(e=>e.ability && e.ability.attackType!=='Auto-attack')
           const adjusted=cp.applyLevelModifiers(a)
           const made=done.find(e=>e.ability.id===adjusted.id||e.ability.name===adjusted.name)??(done.length===1?done[0]:undefined)
           trace[which].record=made
           return v
        }
        old.apply(cp)
        trace=trace.map(({key,record})=>({key,name:record?.ability?.name,time:record?.usedAt??-10000}))
     }}]
   }
   const warn=[]
   console.error=console.warn=(...a)=>warn.push(a.join(' '))
   const r=await sim.simulate({computedStats:stat,results:{computedStats:stat},getItemInSlot:()=>({}),medicine:undefined})
   console.error=debug
   assert.equal(r.all.length,1)
   assert.equal(r.all[0].label,label)
   const rows=r.all[0].abilitiesUsed.map(ev=>{
     const o=ev.original??ev,a=ev.ability??o.ability,start=ev.usedAt??o.usedAt
     const t=us(start),s=us(start+(o.snapshotTimeFromStart??0)),l=us(start+(o.appDelayFromStart??0))
     const e=r.combinedEffects??o.combinedEffects??{}
     const scale=a.alternativeScalings??[]
     const f={p:a.potency,type:a.attackType,crit:!!a.autoCrit||!!e.forceCrit,dhit:!!a.autoDh||!!e.forceDhit,scale,
       src:scale.some(x=>/queen|pet|shadow/i.test(x))?'pet':'player',a:e.critChanceIncrease??0,b:e.dhitChanceIncrease??0,mult:e.dmgMod??1,
       dot:o.dot?{id:a.dot.id,p:a.dot.tickPotency,duration:a.dot.duration==='indefinite'?1e4:a.dot.duration}:undefined}
     return {f,id:a.id,name:a.name,auto:a.attackType==='Auto-attack',t,s,l,land:!!a.potency&&l>=0&&l<125e6,buffs:(o.buffs??[]).map(b=>b.name).sort(),value:o.directDamage?.expected??0,dot:o.dot?.damagePerTick.expected}
   })
   const summary={...digest(rows),speed:s[sp],crt:s.CRT,q:q(s[sp]),gcd:gcd(s[sp])/100,count:rows.length,selected:rows.filter(r=>r.land).length,aa:rows.filter(a=>a.auto&&a.land).length,apps:rows.filter(a=>a.dot&&a.l>=0&&a.l<125e6).length,warnings:[...new Set(warn)],dotUnit:Object.fromEntries(rows.filter(r=>r.dot!==undefined).map(r=>[r.name,r.dot])),hash:hash(JSON.stringify(rows))}
   return {...summary,rows,trace}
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
 const pairs=[...choicesByGcd].filter(([g,choices])=>choices.length>=2&&(jobId!=='SAM'||g>=2.11))
 const pairsOut=[],anchors=[]
 const player=r=>r.rows.filter(a=>!a.auto)
 const keys=r=>player(r).map(t=>[t.id,t.name,t.t<0?null:t.t])
 const ids=r=>player(r).map(t=>[t.id,t.name])
 const pulls=r=>player(r).filter(t=>t.t<0).map(t=>[t.id,t.name,t.s,t.l])
 function cmp(a,b){
   const rows=player(a).filter(x=>x.t>=0),q=player(b).filter(x=>x.t>=0)
   const differences=rows.flatMap((row,i)=>{
     const y=q[i]
     if(!y||row.name!==y.name||row.t!==y.t||row.s!==y.s||row.l!==y.l)
         return [[row.name,row.t,row.s,row.l,y?.name,y?.t,y?.s,y?.l]]
     return []
   })
   const aa=r=>r.rows.filter(x=>x.auto&&x.land).map(x=>x.l)
   const actionDelta=differences.filter(([n,t,s,l,m,u])=>n!==m||u!==t)
   return {sequence:eq(ids(a),ids(b)),locked:eq(keys(a),keys(b)),opening:eq(pulls(a),pulls(b)),changes:differences.length,example:differences[0],
      offAnchor:actionDelta.length,firstOffAnchor:actionDelta[0],autos:!eq(aa(a),aa(b)),tickCount:!eq(a.ticks,b.ticks),group:a.signature!==b.signature,
      fixedBuff:!eq(a.incoming,b.incoming),scan:a.scan.flatMap((s,i)=>s!==b.scan[i]?[i]:[])}
 }
 function quick(a){return {speed:a.speed,gcd:a.gcd,rows:a.rows.length,recorded:a.trace.filter(t=>t.time>=0).length,hash:a.hash,warnings:a.warnings}}
 for(const [g,list] of pairs){
    const rs=[]
    for(const v of list)rs.push(await run(v.stats))
    // One reference and one start-time schedule per displayed GCD, chosen before scoring.
    const source=rs[0],proof=await run(list[0].stats,source.trace)
    const after0=r=>player(r).find(x=>x.t>=0)
    const heal=['WHM','SCH','AST','SGE'].includes(jobId)
    const commonOffsetUs=heal?Math.max(...rs.map(x=>after0(x).t))-after0(source).t:0
    const shifted=source.trace.map(o=>o.time>=0?{...o,time:o.time+commonOffsetUs/1e6}:o)
    const shiftedSource=commonOffsetUs?await run(list[0].stats,shifted):null
    const plus10=(a,b)=>eq(player(a).map(x=>[x.name,x.t<0?null:x.t+commonOffsetUs]),player(b).map(x=>[x.name,x.t<0?null:x.t]))
    const first=quick(source)
    anchors.push({g,first,selfMatch:source.hash===proof.hash&&eq(source.warnings,proof.warnings),n:list.length})
    const actions=r=>player(r).filter(t=>t.t>=0).map(x=>[x.name,x.t])
    const seen=r=>r.trace.filter(t=>t.time>=0).map(t=>[t.name,us(t.time)])
    for(let k=1;k<rs.length;k++){
      const target=rs[k]
      const fixed=await run(list[k].stats,source.trace)
      const a=cmp(source,target),b=cmp(source,fixed)
      const observed=!source.warnings.length&&!target.warnings.length&&!fixed.warnings.length
      const ok=observed&&eq(source.rows,proof.rows)&&eq(source.warnings,proof.warnings)&&b.locked&&b.opening
      let offsetTest
      if(commonOffsetUs){
        const adj=await run(list[k].stats,shifted)
        const cv=cmp(shiftedSource,adj)
        offsetTest={commonOffsetUs,startBoth:plus10(source,shiftedSource)&&plus10(source,adj),alignment:cv,
          clean:!shiftedSource.warnings.length&&!adj.warnings.length,
          original:[source,target].map(r=>player(r).slice(0,2).map(x=>[x.name,x.t,x.s,x.l])),
          shifted:[shiftedSource,adj].map(r=>player(r).slice(0,2).map(x=>[x.name,x.t,x.s,x.l]))}
      }
      const buffEx=[]
      if(ok&&(b.scan.length||a.fixedBuff)){
         for(const start of [...new Set([7,7.2,...b.scan.map(i=>i/10)])]){
           const cut=t=>t>=us(start)&&t<us(start+20)
           for(const [i,x] of source.rows.entries()){
              if(!x.land)continue
              const row=(r)=>r.rows.filter(v=>v.name===x.name)[source.rows.slice(0,i).filter(v=>v.name===x.name).length]
              const times=[x,row(target),row(fixed)]
              if(times.some(t=>!t)||times.every(t=>cut(t.s)===cut(x.s)))continue
              buffEx.push({start,name:x.name,raw_then_held:times.map(y=>({t:y.t,s:y.s,l:y.l,hits:cut(y.s)}))})
           }
         }
      }
      pairsOut.push({g,offsetTest,buffEx,lo:source.speed,hi:target.speed,observed,ok,raw:a,anchored:b,
        first:quick(fixed),allRecorded:eq(seen(source),actions(source))&&eq(seen(fixed),actions(fixed)),
        sample:b.changes||a.fixedBuff||b.fixedBuff||offsetTest?{slow:list[0],fast:list[k]}:undefined})
    }
 }
 result.jobs.push({jobId,label,anchors,pairs:pairsOut})
 debug(jobId,pairsOut.length,pairsOut.filter(p=>p.observed).length,pairsOut.filter(p=>p.ok).length,pairsOut.filter(p=>p.ok&&p.anchored.changes).length)
 writeFileSync(out,JSON.stringify(result,null,2)+'\n')
}
