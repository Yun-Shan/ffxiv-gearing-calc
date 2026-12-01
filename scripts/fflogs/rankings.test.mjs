import assert from 'node:assert/strict';
import test from 'node:test';
import { eligibleRankBand, ultimateBoard, rankedJobs, rankedUltimateBoards, rankingBatchQuery, readLeaderboardPage, resolveRankActor, stratifiedPlayers, summarizeLeaderboard } from './rankings.mjs';

const board = {...ultimateBoard[0], key:'1073-MNK', jobId:'MNK', spec:'Monk', partition:37, partitionName:'Standard Comps (7.5)'};
const buildRow = (i, extra={}) => ({
  name: 'Character ' + i, lodestoneID: i+1, server: {id:123, name:'Example'}, spec:'Monk',
  amount:999-i, report:{code:'BCDEFGHIJKLMNOP'+i.toString(36).slice(-1), fightID:i+1}, ...extra
});
const page=(page, rankings, hasMorePages=false)=>({page,hasMorePages,rankings});
const body=(value)=>({worldData:{r0:{id:1073,characterRankings:{...value,count:value.rankings.length}}}});

test('discovers the eligible jobs on the lowest listed standard default for each Ultimate',()=>{
  const zones=[59,65,76].map(id=>({
    id,
    encounters:ultimateBoard.filter(board=>board.zoneId===id).map(board=>({id:board.encounterId})),
    partitions:[
      {id:1,default:false,name:'Standard Comps (7.1)'},{id:5,default:true,name:'Standard Comps (7.5)'},{id:3,default:true,name:'Standard Comps (7.5)'},{id:4,default:false,name:'Non-Standard Comps (7.5)'}
    ]
  }));
  const catalogue=rankedUltimateBoards({worldData:{zones}});
  assert.equal(catalogue.length,63);
  assert.equal(new Set(catalogue.map(x=>x.key)).size,63);
  assert.deepEqual([...new Set(catalogue.map(x=>x.jobId))], ['WAR','SCH','MNK','DRG','SAM','BRD','MCH','DNC','PCT']);
  assert.deepEqual(rankedUltimateBoards({worldData:{zones}},{jobs:['PLD','BLM']}),[]);
  assert.ok(catalogue.every(x=>x.partition===3));
  assert.deepEqual(Object.keys(rankedJobs).filter(x=>x==='BLU'||x==='BST'),[]);
  assert.throws(()=>rankedUltimateBoards({worldData:{zones:[zones[1]]}}),/missing Ultimate/);
  assert.match(rankingBatchQuery([{board,page:2}]), /partition: 37, specName: "Monk", metric: rdps, leaderboard: LogsOnly, page: 2/);
});

test('checks ranked pages and ignores anonymous rows for publicly identifiable percentile',()=>{
  const rows=Array.from({length:41},(_,i)=>buildRow(i));
  rows[1] = {...rows[1],name:'Anonymous',lodestoneID:undefined,server:undefined,hidden:true,report:{code:'a:HiddenCode000000',fightID:5}};
  rows[2] = {...rows[2],lodestoneID:rows[0].lodestoneID};
  const pages = [page(1, rows.slice(0,20),true),page(2,rows.slice(20,40),true),page(3,rows.slice(40))].map((value)=>readLeaderboardPage(body(value),0,{board,page:value.page}));
  const sample=summarizeLeaderboard(board,pages);
  assert.equal(sample.totalRankedCharacters,39);
  assert.equal(sample.rankingRows,41);
  assert.equal(sample.hiddenRows,1);
  assert.equal(sample.eligibleCount,7);
  assert.deepEqual(sample.sampled.map(x=>x.name),['Character 0','Character 3','Character 4','Character 5','Character 6','Character 7','Character 8']);
  assert.throws(()=>summarizeLeaderboard(board,pages.slice(0,2)),/incomplete/);
  assert.throws(()=>summarizeLeaderboard(board,[pages[0],{...pages[1],rankings:[...pages[0].rankings].reverse()},pages[2]]),/incomplete or unstable|repeated across API pages/);
  assert.throws(()=>readLeaderboardPage(body({...page(1, [buildRow(0,{spec:'Ninja'})],false)}),0,{board,page:1}),/invalid rDPS rank/);
  assert.throws(()=>readLeaderboardPage(body(page(1,[buildRow(0,{rDPS: 1})])),0,{board,page:1}),/invalid rDPS rank/);
  assert.throws(()=>readLeaderboardPage(body(page(1,[buildRow(9),buildRow(1)])),0,{board,page:1}),/out of order/);
  assert.deepEqual(pages[0].rankings[1],{hidden:true,spec:'Monk',amount:998});
});

test('selects at most 100 distinct roles inside the absolute 1%-20% rank band',()=>{
  const rows=Array.from({length:1000},(_,i)=>buildRow(i,{amount:1000-i}));
  const pages=Array.from({length:10},(_,i)=>page(i+1,rows.slice(i*100,(i+1)*100),i<9));
  const sample=summarizeLeaderboard(board,pages);
  assert.equal(sample.totalRankedCharacters,1000);
  assert.equal(sample.eligibleCount,190);
  assert.equal(sample.eligible[0].rank,11);
  assert.equal(sample.eligible.at(-1).rank,200);
  assert.equal(sample.sampled.length,100);
  assert.deepEqual(sample.sampled.slice(0,6).map(x=>x.rank),[11,12,14,16,18,20]);
  assert.equal(sample.sampled.at(-1).rank,199);
  assert.equal(summarizeLeaderboard(board,[page(1,rows.slice(0,20))]).eligibleCount,4);
  assert.equal(summarizeLeaderboard(board,[page(1,rows.slice(0,180))]).eligibleCount,35);
  assert.equal(summarizeLeaderboard(board,[page(1,rows.slice(0,19))]).eligibleCount,3);
  assert.equal(summarizeLeaderboard(board,[page(1,[rows[0]])]).eligibleCount,0);
  assert.equal(summarizeLeaderboard(board,[page(1,[])]).eligibleCount,0);
  assert.deepEqual(eligibleRankBand(99),{firstEligibleRank:1,lastEligibleRank:19,eligibleCount:19});
  assert.deepEqual(eligibleRankBand(100),{firstEligibleRank:2,lastEligibleRank:20,eligibleCount:19});
  const eligible=sample.eligible.map(entry=>entry.rank>50?{...entry,reportCode:undefined}:entry);
  assert.deepEqual(stratifiedPlayers(eligible).map(value=>value.rank),Array.from({length:40},(_,i)=>i+11));
});

test('fills empty strata with the nearest unused report in the same offset band',()=>{
  const eligible=Array.from({length:12},(_,i)=>({
    rank:31+i, identity:String(i), reportCode:i<3?undefined:'ABCDEFGHIJKLMNOP',fightId:i+1,
  }));
  assert.deepEqual(stratifiedPlayers(eligible,4).map(({rank})=>rank),[34,35,38,41]);
});

test('locates ranked report actor only inside the requested clear',()=>{
  const report={code:'ABCDEFGHIJKLMNOP',fights:[{id:15,kill:true,encounterId:1073,friendlyPlayerIds:[68,69,70]}], actors:[
    {id:66,name:'Character A',server:'Moogle',jobId:'MNK'},
    {id:68,name:'Character A',server:'Moogle',jobId:'MNK'},
    {id:69,name:'Character A',server:'Moogle',jobId:'BLM'},
    {id:70,name:'Character A',server:'Odin',jobId:'MNK'},
  ]};
  const rank={rank:3,reportCode:report.code,fightId:15,name:'Character A',server:'Moogle'};
  assert.equal(resolveRankActor(report,board,rank),68);
  assert.throws(()=>resolveRankActor(report,{...board,encounterId:1085},rank),/ranked clear/);
  assert.throws(()=>resolveRankActor({...report,actors:[...report.actors,{...report.actors[1],id:69}]},board,rank),/uniquely/);
});
