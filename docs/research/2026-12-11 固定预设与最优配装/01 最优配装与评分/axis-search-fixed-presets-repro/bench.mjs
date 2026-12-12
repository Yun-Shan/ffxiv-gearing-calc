import {readFileSync,writeFileSync} from 'node:fs'
import assert from 'node:assert/strict'
import {resolve} from 'node:path'
import {spsToGcd,spsTickMulti,sksTickMulti} from '@xivgear/xivmath/xivmath'
import {getLevelStats} from '@xivgear/xivmath/xivconstants'
const l=getLevelStats(100)
const speed=[613,634,656,677,2275,2311].map(s=>({s,standard:spsToGcd(2.5,l,s),cast:spsToGcd(2,l,s),haste15:spsToGcd(2.5,l,s,15),spellDot:spsTickMulti(l,s),sksAA:sksTickMulti(l,s)}))
const read=file=>readFileSync(resolve(process.argv[2],file),'utf8')
const axis=JSON.parse(read('axis/axis.json'))
const data=read('search/certrows-7500.txt').trim().split(/\r?\n/).map(r=>r.trim().split(/\s+/).slice(-7).map(Number))
const keys=[],out=[],weights=[],idx=(t,k)=>{const i=t.findIndex(x=>x.every((v,i)=>k[i]===v));return i===-1?t.push(k)-1:i}
function compile(rows){
 return rows.map(r=>{
    const k=idx(keys,[r.potency,r.auto,r.forceDhit])
    assert.equal(r.critBonusPermille,r.directBonusPermille)
    assert.equal(r.forceCrit,r.forceDhit)
    const o=idx(out,[r.forceDhit,r.critBonusPermille])
    const m=r.milliDamageMultiplier*(r.count??1)
    return [k,o,m]
 })
}
const events=compile(axis.rows.filter(r=>r.selected)),grouped=compile(axis.groups)
const W=Array.from({length:out.length},()=>Array(keys.length).fill(0))
for(const [k,o,m] of events)W[o][k]+=m
const nz=W.map(r=>r.flatMap((m,i)=>m?[[i,m]]:[]))
const f=Math.floor
function base([p,a,h],[str,wd0,ten,det,crt,dht,sks]){
 const ap=100+f((str-440)*190/440)
 const dt=1000+f(140*(det-440)/2780)+(h?f(140*(dht-420)/2780):0)
 const tn=1000+f(112*(ten-420)/2780)
 const wd=a?f((wd0+46)*3360/3000):wd0+46
 let x=f(f(f(f(p*ap/100)*dt/1000)*tn/1000)*wd/100)
 if(a)x=f(x*(1000+f(130*(sks-420)/2780))/1000)
 return Math.max(1,x+(p<100?1:0))
}
function factor([force,a],s){
 const t=f((s[4]-420)*200/2780)
 const c=force?(1400+t)*(1000+f((400+t)*a/1000)):1000000+Math.min(1000,t+50+a)*(400+t)
 const h=force?5*(1000+f(a/4)):4000+Math.min(1000,f(550*(s[5]-420)/2780)+a)
 return BigInt(c*h)
}
function direct(s,rows){
 let sum=0n
 for(const [k,o,m] of rows)sum+=BigInt(base(keys[k],s)*m)*factor(out[o],s)
 return sum
}
const memo=Array(keys.length)
function compact(s){
 let sum=0n
 for(let k=0;k<keys.length;k++)memo[k]=base(keys[k],s)
 for(let o=0;o<out.length;o++){
  let v=0
  for(const [k,m] of nz[o])v+=memo[k]*m
  sum+=BigInt(v)*factor(out[o],s)
 }
 return sum
}
const kernels=[s=>direct(s,events),s=>direct(s,grouped),compact]
assert.equal(data.length,459)
for(const s of data){
 const ans=kernels[0](s)
 for(const fn of kernels)assert.equal(fn(s),ans)
}
const batch=20, times=[[],[],[]]
let expected=null
for(let n=-3;n<12;n++){
 for(let k=0;k<3;k++){
   const i=(k+n+3)%3,fn=kernels[i]
   let check=0n
   const start=performance.now()
   for(let r=0;r<batch;r++)for(const s of data)check+=fn(s)
   const ms=performance.now()-start
   if(expected===null)expected=check
   assert.equal(check,expected)
   if(n>=0)times[i].push(ms*1000/(batch*data.length))
 }
}
const medianUs=times.map(line=>{let a=[...line].sort((a,b)=>a-b);return (a[5]+a[6])/2})
writeFileSync('bench.json',JSON.stringify({speed,node:process.version,rows:data.length,events:events.length,groups:grouped.length,bases:keys.length,outer:out.length,batch,checksum:String(expected),medianUs,times},null,2))
console.log(speed,medianUs)
