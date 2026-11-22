import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

globalThis.__FFXIV_GENERATED_DATA_BINARY__ = new Uint8Array(await readFile(
  new URL("../../../src/data/generated-data.bin", import.meta.url),
));
const [{ calculateFixedGearset }, { calculationJobLevelFor, gearOptionsFor }, { makeGearCandidates }, { checkSinglePressureResult }] =
  await Promise.all([
    import("../../../src/domain/fixed-gearset.ts"),
    import("../../../src/domain/gear-options.ts"),
    import("../../../src/domain/optimizer/candidates/gear-candidates.ts"),
    import("./single-pressure-result.mjs"),
  ]);

function automaticGear(config, equipment, excludedStat) {
  return Object.entries(equipment).map(([slot, id]) => {
    const item = gearOptionsFor(config, slot).find((candidate) => candidate.id === id);
    assert.ok(item);
    const variant = makeGearCandidates(item, slot, config, new Map()).find(({ gear }) =>
      gear.melds.every(({ stat }) => stat !== excludedStat));
    assert.ok(variant);
    return {
      id,
      materias: [...variant.gear.melds].sort((left, right) => right.grade - left.grade)
        .map(({ stat, grade }) => [stat, grade]),
    };
  });
}

function calculate(config, gears) {
  const fixed = calculateFixedGearset({
    jobId: config.jobId, jobLevel: calculationJobLevelFor(config), sync: config.sync, gears, foodId: config.foodId,
  });
  return { ...fixed, score: fixed.damagePerPotency, gcdTier: fixed.effects.gcd };
}

test("fixed custom weapon parameters include attributes omitted from the lock", () => {
  const config = {
    jobId: "BLM", minItemLevel: 500, maxItemLevel: 535, sync: { kind: "jobLevel", value: 80 },
    clanIndex: 0, maximizeTenacity: false, objective: "damage", foodId: 49240,
    forcedGear: { weapon: { id: 33471, customStats: { DHT: 29 } } },
  };
  const equipment = { head: 32330, body: 32754, hands: 32755, legs: 32555, feet: 32757,
    earrings: 32340, necklace: 32345, bracelet: 32350, ring: 32577, ring2: 32577 };
  const remainder = automaticGear(config, equipment, "SPS");
  const legal = calculate(config, [{ id: 33471, materias: [], customStats: { DHT: 29 } }, ...remainder]);
  config.gcdChoices = [legal.gcdTier];
  checkSinglePressureResult(config, legal);

  const extraAllocation = calculate(config, [{
    id: 33471, materias: [], customStats: { DHT: 29, CRT: 208, DET: 206 },
  }, ...remainder]);
  assert.equal(extraAllocation.gcdTier, legal.gcdTier);
  assert.throws(() => checkSinglePressureResult(config, extraAllocation), /33471.*固定参数不符/);
});

test("automatic resistance allocations use the synchronized search caps", () => {
  const config = {
    jobId: "BLM", minItemLevel: 500, maxItemLevel: 535, sync: { kind: "itemLevel", value: 500 },
    clanIndex: 0, maximizeTenacity: false, objective: "damage", foodId: 49240,
    forcedGear: { weapon: 33471 },
  };
  const equipment = { head: 32330, body: 32754, hands: 32755, legs: 32555, feet: 32757,
    earrings: 32340, necklace: 32345, bracelet: 32350, ring: 32577, ring2: 32577 };
  const remainder = automaticGear(config, equipment, "SPS");
  const weapon = gearOptionsFor(config, "weapon").find(({ id }) => id === 33471);
  const adjustment = makeGearCandidates(weapon, "weapon", config, new Map())[0].equipment.resistanceWeaponAdjust;
  const maximum = adjustment.statMaximums.CRT;
  assert.ok(maximum < adjustment.maxEachStat);
  const legal = calculate(config, [{ id: 33471, materias: [], customStats: { CRT: maximum } }, ...remainder]);
  config.gcdChoices = [legal.gcdTier];
  checkSinglePressureResult(config, legal);

  // Both values synchronize to the same displayed stat, but only the first is in the search domain.
  const beyondCap = calculate(config, [{ id: 33471, materias: [], customStats: { CRT: maximum + 1 } }, ...remainder]);
  assert.equal(beyondCap.stats.CRT, legal.stats.CRT);
  assert.throws(() => checkSinglePressureResult(config, beyondCap), /33471.*CRT.*搜索上限/);

  const locked = { ...config, forcedGear: { weapon: { id: 33471, customStats: { CRT: maximum + 1 } } } };
  checkSinglePressureResult(locked, beyondCap);
});

test("automatic melds must be an actual candidate while explicit locks remain valid", () => {
  const config = {
    jobId: "BRD", minItemLevel: 500, maxItemLevel: 525, sync: { kind: "itemLevel", value: 525 },
    clanIndex: 0, gcdChoices: [2.50], maximizeTenacity: false, objective: "damage", foodId: 49240,
  };
  const equipment = { weapon: 33486, head: 32738, body: 32878, hands: 32740, legs: 32741, feet: 32742,
    earrings: 34137, necklace: 34142, bracelet: 31885, ring: 34152, ring2: 34152 };
  const gears = automaticGear(config, equipment, "SKS");
  const legal = calculate(config, gears);
  checkSinglePressureResult(config, legal);
  for (const [weapon, message] of [
    [{ id: 33486, customStats: { CRT: 100 } }, /不支持自定义参数/],
    [{ id: 33486, melds: [null] }, /强制魔晶石数组长度/],
  ]) {
    assert.throws(() => checkSinglePressureResult({ ...config, forcedGear: { weapon } }, legal), message);
  }
  const ring = legal.gear.find(({ slot }) => slot === "ring");
  assert.ok(ring);
  const ringMeldValue = ring.melds.filter(({ stat }) => stat === "DHT")
    .reduce((total, meld) => total + meld.value, 0);
  const ringDhtGain = ring.finalStats.DHT - ring.stats.DHT;
  assert.ok(ringDhtGain > 0 && ringDhtGain < ringMeldValue, "最后一颗部分生效的镶嵌仍合法");

  const weapon = gearOptionsFor(config, "weapon").find(({ id }) => id === 33486);
  assert.ok(weapon);
  assert.ok(makeGearCandidates(weapon, "weapon", config, new Map())
    .every(({ gear }) => !gear.melds.every(({ stat }) => stat === "CRT")));
  const overflow = calculate(config, [{ id: 33486, materias: [["CRT", 8], ["CRT", 8]] }, ...gears.slice(1)]);
  assert.equal(overflow.gcdTier, legal.gcdTier);
  assert.throws(() => checkSinglePressureResult(config, overflow), /33486.*自动镶嵌不在搜索候选中/);

  const locked = {
    ...config,
    forcedGear: { weapon: { id: 33486, melds: [
      { stat: "CRT", grade: 8, value: 24 }, { stat: "CRT", grade: 8, value: 24 },
    ] } },
  };
  checkSinglePressureResult(locked, overflow);

  const mixed = {
    ...config,
    forcedGear: { weapon: { id: 33486, melds: [
      { stat: "CRT", grade: 8, value: 24 }, { stat: "DHT", grade: 8, value: 24 },
    ] } },
  };
  const mixedResult = calculate(config, [{ id: 33486, materias: [["CRT", 8], ["DHT", 8]] }, ...gears.slice(1)]);
  checkSinglePressureResult(mixed, mixedResult);
  const swapped = calculate(config, [{ id: 33486, materias: [["DHT", 8], ["CRT", 8]] }, ...gears.slice(1)]);
  assert.throws(() => checkSinglePressureResult(mixed, swapped));
});

test("locked Manderville parameters remain valid under level synchronization", () => {
  const config = {
    jobId: "RDM", minItemLevel: 600, maxItemLevel: 665, sync: { kind: "jobLevel", value: 90 },
    clanIndex: 0, maximizeTenacity: false, objective: "damage", foodId: 49240,
    forcedGear: { weapon: { id: 40946, customStats: { CRT: 306, DET: 306, SPS: 72 } } },
  };
  const equipment = { head: 40140, body: 40141, hands: 40217, legs: 40218, feet: 40144,
    earrings: 40224, necklace: 40154, bracelet: 40234, ring: 40164, ring2: 40239 };
  const gears = [{ id: 40946, materias: [], customStats: config.forcedGear.weapon.customStats },
    ...automaticGear(config, equipment)];
  const legal = calculate(config, gears);
  config.gcdChoices = [legal.gcdTier];
  checkSinglePressureResult(config, legal);
});
