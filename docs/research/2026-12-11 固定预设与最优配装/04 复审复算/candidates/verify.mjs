// Run at repository root with Node supporting TypeScript stripping, and Python 3.9+ on PATH.
// Only read package JSON and production files. No archived code is executed.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const archive = process.argv[2] ?? "docs/research/战士2.47完整装备池复核包.zip";
const snapshot = JSON.parse(execFileSync("python", ["-B", "-X", "utf8", "-c", `
import hashlib, json, sys, zipfile
with zipfile.ZipFile(sys.argv[1]) as z:
    seed = json.loads(z.read("domain/fullpool-seed.json"))
    raw = z.read("domain/domain.json")
    assert hashlib.sha256(raw).hexdigest() == seed["domainSha256"]
    d = json.loads(raw)
    pos = dict(seed["selection"], bracelet=2)
    pieces = {s["name"]:s["candidates"][pos[s["name"]]] for s in d["slots"]}
    assert all(item["index"] == pos[k] for k,item in pieces.items())
    print(json.dumps(dict(config=seed["config"], provenance=d["provenance"], pieces=pieces, base=d["baseStats"])))
`, archive], { encoding: "utf8" }));
const bytes = readFileSync("src/data/generated-data.bin");
assert.equal(createHash("sha256").update(bytes).digest("hex"), snapshot.provenance.binarySha256);
globalThis.__FFXIV_GENERATED_DATA_BINARY__ = new Uint8Array(bytes);
const domain = (path) => import(pathToFileURL(resolve("src/domain", path + ".ts")).href);
const { foods, searchFoods } = await domain("data");
const { calculateFixedGearset } = await domain("fixed-gearset");
const { gearOptionsFor } = await domain("gear-options");
const { prepareSearch, privateParetoSlots } = await domain("optimizer/search-preparation");
const { runOptimizationLocally } = await domain("optimizer/single-search");
const { findFeasibleGcdsLocally } = await domain("optimizer/gcd-search");
const { createSearchIntegerDamageFactorEvaluator } = await domain("search/equipped-effects");
const { exactProduct } = await domain("search/exact-mip/factor-model");
const { statIndexes, attributeStats } = await domain("optimizer/context");
const forcedGear = Object.fromEntries(Object.entries(snapshot.pieces).map(([slot,p]) =>
  [slot, p.customStats ? { id:p.itemId, customStats:p.customStats } : { id:p.itemId, melds:p.melds }]));
const cfg = { ...snapshot.config, forcedGear, minTenacity:740 };
const fixedInput = (items) => Object.values(items).map(({id,melds,customStats}) =>
  ({ id, materias:(melds ?? []).map(({stat,grade}) => [stat,grade]), customStats }));
const verifyPhysical = (items,foodId) => calculateFixedGearset({
  jobId:"WAR", jobLevel:100, gears:fixedInput(items), foodId,
});
const before = { ...snapshot.base };
for (const piece of Object.values(snapshot.pieces)) {
  for (const [attr,v] of Object.entries(piece.stats)) before[attr] = (before[attr] ?? 0) + v;
}
const checks = foods.map(f => {
  const x = verifyPhysical(forcedGear, f.id);
  const bonus = attr => Math.min(f.stats[attr] ?? 0, Math.floor(before[attr]*(f.statRates[attr] ?? 0)/100));
  const speed = before.SKS + bonus("SKS");
  const tenacity = before.TEN + bonus("TEN");
  const q = Math.floor(130*(speed-420)/2780);
  const gcd = Math.floor(Math.floor((1000-q)*2500/1000)/10)/100;
  assert.equal(speed, x.stats.SKS);
  assert.equal(tenacity, x.stats.TEN);
  assert.equal(gcd, x.effects.gcd);
  return x;
});
const pools = [foods, foods.filter(f=>f.stats.CRT||f.stats.DHT||f.stats.DET), searchFoods,
  searchFoods.filter(f=>f.best && f.stats.VIT>0)];
const counts = pools.map(p => {
  const inTier = checks.filter(x=>x.effects.gcd===2.47 && p.some(f=>f.id===x.food.id));
  const possible = inTier.filter(x=>x.stats.TEN>=740);
  return { size:p.length, inTier:inTier.length, maxTen:Math.max(...inTier.map(x=>x.stats.TEN)),
    possible:possible.map(x=>x.food.id) };
});
assert.deepEqual(counts.map(c=>[c.size,c.inTier,c.maxTen,c.possible]), [
  [420,40,742,[44086]],[251,32,676,[]],[111,30,676,[]],[17,3,676,[]],
]);
const productionFood = [];
for (const foodId of [0,44086]) {
  const c = {...cfg,foodId};
  const x = await runOptimizationLocally(c);
  assert.equal(x?.food.id, foodId===0 ? undefined : 44086);
  productionFood.push({ foodId, feasibleGcds:findFeasibleGcdsLocally(c), returned:x?.food.id??null,
    stats:x?.stats, food:x?.food });
}

// Vary only the weapon. Use every eligible WAR main hand except the excluded ones.
const { weapon:unusedWeapon, ...otherLocks } = forcedGear;
const delayCfg = {...snapshot.config, minItemLevel:180, foodId:44086, forcedGear:otherLocks, gcdChoices:[2.46]};
const ids = [17606,25024];
delayCfg.excludedGearIds = gearOptionsFor(delayCfg,"weapon").map(g=>g.id).filter(id=>!ids.includes(id));
assert.deepEqual(gearOptionsFor(delayCfg,"weapon").map(g=>g.id),ids);
const factors = createSearchIntegerDamageFactorEvaluator({job:"WAR",jobLevel:100,statIndexes,clanIndex:0});
const delay = [];
for (const candidateDominance of ["off","on"]) {
  const options = { strategies:{ candidateDominance } };
  const p = prepareSearch(delayCfg, options, false, true, privateParetoSlots(delayCfg), true);
  const weapons = p.slots.find(s=>s.name==="weapon").candidates;
  const counts = ids.map(id=>weapons.filter(w=>w.itemId===id).length);
  assert.deepEqual(counts, candidateDominance==="off" ? [55,55] : [55,0]);
  const selection = [];
  for (const id of [null,...ids]) {
    const c = id ? {...delayCfg,forcedGear:{...otherLocks,weapon:id}} : delayCfg;
    const result = await runOptimizationLocally(c,options);
    assert.ok(result);
    const w = result.gear.find(g=>g.slot==="weapon");
    const verified = verifyPhysical({...otherLocks,weapon:{id:w.id,melds:w.melds}},44086);
    assert.deepEqual(verified.stats,result.stats);
    const attrs = attributeStats.map(key=>(result.stats[key]??0)-(snapshot.base[key]??0));
    const raw = factors(attrs);
    assert.equal(raw.gcdCentiseconds,246);
    selection.push({ locked:id, selected:w.id, melds:w.melds, stats:result.stats,
      score:result.score, integerFactors:raw, product:String(exactProduct(raw)) });
  }
  assert.equal(selection[1].product,selection[2].product);
  assert.deepEqual(selection.slice(1).map(x=>x.stats.DLY),[3440,3360]);
  delay.push({candidateDominance, counts, selection});
}
console.log(JSON.stringify({ provenance:snapshot.provenance, food:{cfg,before,counts,productionFood},
  delay:{cfg:delayCfg, ids, runs:delay} },null,2));
