import {readFileSync,writeFileSync} from 'node:fs'
import assert from 'node:assert/strict'
import {finalizeStats} from '@xivgear/xivmath/xivstats'
import {RawStats} from '@xivgear/xivmath/geartypes'
import {getLevelStats,getClassJobStats,RACE_STATS} from '@xivgear/xivmath/xivconstants'
import {BuffSettingsManager} from '@xivgear/sims/common/party_comp_settings'
import {gnbSpec} from '@xivgear/sims/tank/gnb/gnb_sheet_sim'
import {mchSheetSpec} from '@xivgear/sims/ranged/mch/mch_sheet_sim'
const [file,setsfile,out]=process.argv.slice(2)
const load=f=>JSON.parse(readFileSync(f))
const {byJob,duration}=load(file+'.input.json')
const roster=load(setsfile)
const log=console.error
console.debug=console.log=()=>{}
const us=t=>Math.round(t*1e6)
const full=[]
for(const [jobId,spec]of [['GNB',gnbSpec],['MCH',mchSheetSpec]]){
 const j=roster.jobs.find(r=>r.jobId===jobId),m=j.jobSchema.statModifiers
 const job={...getClassJobStats(jobId),jobStatMultipliers:{strength:m.STR,dexterity:m.DEX,intelligence:m.INT,mind:m.MND,vitality:m.VIT,piety:m.PIE,hp:m.hp}}
 function run(s,plan){
   const raw=new RawStats({strength:s.STR??0,dexterity:s.DEX??0,intelligence:s.INT??0,mind:s.MND??0,vitality:s.VIT,crit:s.CRT,determination:s.DET,dhit:s.DHT,tenacity:s.TEN??420,skillspeed:s.SKS??420,spellspeed:s.SPS??420,piety:s.PIE??0,wdPhys:s.PDMG??0,wdMag:s.MDMG??0,weaponDelay:s.DLY/1000})
   const stat=finalizeStats(raw,{},100,getLevelStats(100),jobId,job,0,RACE_STATS.Midlander)
   const sim=spec.makeNewSimInstance()
   sim.settings.usePotion=false
   for(const key of ['fightTime','killTime'])if(key in sim.settings)sim.settings[key]=duration
   Object.assign(sim.cycleSettings,{totalTime:duration,which:'totalTime',cutoffMode:'lax-gcd'})
   sim.buffManager=BuffSettingsManager.fromSaved({jobs:[],buffs:[]})
   const set={computedStats:stat,results:{computedStats:stat},getItemInSlot:()=>({}),medicine:undefined}
   const trace=[],warnings=[]
   console.error=console.warn=(...a)=>warnings.push(a.join(' '))
   const get=sim.getRotationsToSimulate.bind(sim)
   const gnb=jobId==='GNB'
   let current,late
   sim.getRotationsToSimulate=set=>get(set).map(r=>({...r,apply(cp){
      cp.cdEnforcementMode='reject'
      if(!plan){
        const host=gnb?sim:cp,orig=host.use.bind(host)
        host.use=(...args)=>{
           const action=args.at(-1)
           trace.push({action,at:cp.currentTime})
           return orig(...args)
        }
        r.apply(cp)
        trace.stopAt=cp.currentTime
      }else{
        for(const {action,at}of plan){
           current={name:action.name,at:us(at)}
           if(us(cp.currentTime)>us(at))throw Error('cannot reach recorded input time')
           if(cp.currentTime<at)cp.advanceTo(at)
           const target=action.type==='gcd'?Math.max(cp.currentTime,cp.nextGcdTime):cp.currentTime
           if(!cp.cdTracker.canUse(action,target)&&action.type==='gcd'){
              late={...current,start:us(target),ready:us(cp.cdTracker.statusOfAt(action,target).readyAt.absolute)}
           }
           if(gnb)sim.use(cp,action)
           else cp.use(action)
        }
        if(cp.currentTime<plan.stopAt)cp.advanceTo(plan.stopAt)
      }
   }}))
   try{
    const [[key,cp]]=sim.generateRotations(set)
    const rows=cp.finalizedRecords.filter(r=>r.ability).map(e=>{
       const o=e.original,a=e.ability,s=e.usedAt,d=e.combinedEffects
       return [a.id,a.name,us(s),us(s+(o.snapshotTimeFromStart??0)),us(s+(o.appDelayFromStart??0)),a.potency,o.extraData?.gauge,(o.buffs??[]).map(b=>b.name).sort(),d?.dmgMod,d?.critChanceIncrease,d?.dhitChanceIncrease,!!a.autoCrit,!!a.autoDh]
    })
    return {trace,rows,warnings,late}
   }catch(e){return {error:e.message,current,late,warnings}}
 }
 for(const [g,rows] of Map.groupBy(byJob[jobId].record,e=>e.g)){
    const states=rows.map(e=>({s:{...byJob[jobId].control,SKS:e.min},q:e.q,real:false}))
    const actual=rows.flatMap(e=>e.witnesses.map(w=>({s:w.stats,q:e.q,real:true})))
    const pools=[['control',states],['real',actual]]
    if(jobId==='GNB' && g===245 && duration===120){
        pools.push(['4food',load('endpoint.json').real.map(w=>({s:w.stats,q:w.q,real:true}))])
    }
    for(const [pool,list] of pools){
      const native=list.map(e=>run(e.s))
      if(!native.every(n=>n.rows&&!n.warnings.length)){
          full.push({jobId,g,pool,skip:native.map(n=>({warnings:n.warnings,error:n.error}))})
          continue
      }
      const eq=(a,b)=>JSON.stringify(a)===JSON.stringify(b)
      const nativeDiff=native.some(n=>!eq(n.rows,native[0].rows))
      const tests=[]
      for(const [k,src]of native.entries()){
        const test={from:list[k].s.SKS,calls:src.trace.length,fail:[]}
        for(const [i,dest]of list.entries()){
           const a=run(dest.s,src.trace)
           const same=eq(src.rows,a.rows)
           if(!same||a.warnings.length||a.late){
              test.fail.push({to:dest.s.SKS,error:a.error,at:a.current,late:a.late,warnings:a.warnings,first:a.rows?src.rows.findIndex((row,i)=>!eq(row,a.rows[i])):null})
           }
        }
        tests.push(test)
      }
      full.push({jobId,g,pool,nativeDiff,tests})
    }
 }
}
for(const x of full.filter(x=>!x.skip&&(x.nativeDiff||x.tests.some(y=>y.fail.length))))log(x.jobId,x.g,x.pool,x.nativeDiff,x.tests.map(y=>y.from+'='+y.fail.length).join(' '),JSON.stringify(x.tests.flatMap(y=>y.fail).slice(0,1)).slice(0,150))
writeFileSync(out,JSON.stringify(full,null,2))
