import { expect, test, vi } from "vitest";
import type { Stat } from "../../types.ts";
import * as highs from "../core/highs-solver.ts";
import { createDamageGcdVectorEvaluator, equippedSpeedRangeForGcd } from "../equipped-effects.ts";
import { markCanonicalEvaluatorCandidateUpperBound } from "../exact-mip-candidate-upper-bound.ts";
import type { EquipInfo, FoodInfo } from "../types.ts";
import { getAttributeVector } from "./attributes.ts";
import * as initialSolution from "./initial-solution.ts";
import { greedyMipStart, type GreedyMipStart } from "./initial-solution.ts";
import { prepareExactMipModel } from "./model-preparation.ts";
import { projectAttainableTenacity, projectSingleGcdPricedIncumbent, verifiedSingleGcdScore } from "./single-gcd-incumbent.ts";
import * as pricing from "./single-gcd-price-projection.ts";
import * as speedSeed from "./single-gcd-speed-seed.ts";
import { proposeSpeedRangeSeed } from "./single-gcd-speed-seed.ts";
import { findBestLoadoutExactMip } from "./single-search.ts";
import type { ExactMipOptions } from "./types.ts";

const stats = ["PDMG", "STR", "CRT", "DET", "DHT", "SKS", "TEN"] as const;
const attributeIds = [-1, 1, 2, 3, 4, 5, 6];
const statIndexes = new Map<Stat, number>(stats.map((stat, index) => [stat, index]));
const active = () => {};
const warSpeedRange = (gcd: number) => equippedSpeedRangeForGcd("WAR", 100, gcd, 0)!;
const plainFood: FoodInfo = { itemId: 20, itemLevel: 795, key: "plain", baseParams: [] };
const speedFood: FoodInfo = { itemId: 22, itemLevel: 795, key: "speed", baseParams: [
  { baseParamId: 5, baseValue: 420, multiplier: 1.01, maxValue: 2 },
] };

function gear(itemId: number, values: Partial<Record<Stat, number>>): EquipInfo {
  return { itemId, itemLevel: 795, key: String(itemId), PDMG: values.PDMG ?? 0, MDMG: 0, DLY: 0,
    baseParams: stats.map((stat, index) => ({ baseParamId: attributeIds[index]!, value: values[stat] ?? 0 })) };
}

async function fixture(slots: ExactMipOptions["slots"], overrides: Partial<ExactMipOptions> = {}) {
  const options: ExactMipOptions = {
    slots, foods: [], attributeIds, statIndexes, job: "WAR", jobLevel: 100, clanIndex: 0, objective: "damage",
    speedAttributeId: 5, toughnessAttributeId: 6,
    constraints: { gcdChoices: [2.5], toughMin: 40 }, gcdToSpeedRange: () => ({ min: 10, max: 10 }),
    evaluationFunction: createDamageGcdVectorEvaluator("WAR", 100, statIndexes),
    ...overrides,
  };
  const prepared = (await prepareExactMipModel(options))!;
  const verify = vi.fn((start: GreedyMipStart) => verifiedSingleGcdScore(options, prepared, start));
  return { options, prepared, verify, propose: () => proposeSpeedRangeSeed(options, prepared, active, verify) };
}

test("finds a legal two-slot exchange when one-slot greedy search stalls", async () => {
  const first = gear(1, { PDMG: 140, STR: 1000, SKS: 4, TEN: 20 });
  const second = gear(2, { STR: 500, SKS: 5, TEN: 20 });
  const faster = gear(3, { PDMG: 140, STR: 1000, SKS: 8, TEN: 20 });
  const slower = gear(4, { STR: 500, SKS: 2, TEN: 20 });
  const { options, prepared, verify, propose } = await fixture([[first, faster], [second, slower]]);
  expect(greedyMipStart(options, prepared.model, false, { maxEvaluations: 64 }, () => false)).toBeUndefined();
  const seed = propose()!;
  expect(seed.selection).toEqual([faster, slower]);
  expect(seed.food).toBeUndefined();
  expect(verify).toHaveReturnedWith(expect.any(Number));
});

test("applies the food's speed cap and floors its tenacity bonus at the hard bounds", async () => {
  const exact = gear(1, { PDMG: 140, STR: 1000, SKS: 8, TEN: 35 });
  const tooFast = gear(2, { PDMG: 160, STR: 2000, SKS: 9, TEN: 90 });
  const cappedFood: FoodInfo = { itemId: 21, itemLevel: 795, key: "speed-and-tenacity", baseParams: [
    { baseParamId: 5, baseValue: 420, multiplier: 1.01, maxValue: 2 },
    { baseParamId: 6, baseValue: 420, multiplier: 1.01, maxValue: 6 },
  ] };
  const { options, propose } = await fixture([[exact, tooFast]], {
    objective: "dps", foods: [plainFood, cappedFood], gcdToSpeedRange: () => ({ min: 0, max: 17 }),
    constraints: { gcdChoices: [2.5], speedMin: 10, speedMax: 10, toughMin: 39 },
  });
  const seed = propose()!;
  expect(seed.selection[0]).toBe(exact);
  expect(seed.food).toBe(cappedFood);
  expect(getAttributeVector(seed.selection, seed.food, options.attributeIds, undefined, statIndexes)).toEqual([140, 1000, 0, 0, 0, 10, 39]);
});

test.each([true, false])("joins legal ring variants and restores model order when isUnique is %s", async isUnique => {
  const rings = ([0, 1] as const).map(side => [
    { ...gear(9, { SKS: 5, TEN: 100 }), ringSlotIndex: side, isUnique },
    { ...gear(9, { SKS: 5, TEN: 90 }), ringSlotIndex: side, isUnique, variantKey: "other-materia" },
    { ...gear(8, { SKS: 5, TEN: 40 }), ringSlotIndex: side, isUnique: true },
  ]);
  const weapon = gear(7, { PDMG: 140, STR: 1000 });
  const { prepared, verify, propose } = await fixture([[weapon], ...rings], { constraints: { gcdChoices: [2.5], toughMin: 140 } });
  expect(prepared.model.canonicalRingOrder).toBeDefined();
  const seed = propose()!;
  expect(seed.selection[1]).toBe(rings[0]![isUnique ? 2 : 0]);
  expect(seed.selection[2]).toBe(rings[1]![0]);
  expect(verify(seed)).toEqual(expect.any(Number));
});

test("uses damage weights to improve the verified tenacity witness and keeps it if the stronger choice fails a model row", async () => {
  const tough = gear(1, { PDMG: 140, STR: 1000, SKS: 10, TEN: 80 });
  const strong = gear(2, { PDMG: 140, STR: 1400, SKS: 10, TEN: 40 });
  const { prepared, verify, propose } = await fixture([[tough, strong]]);
  expect(propose()?.selection).toEqual([strong]);
  expect(verify.mock.calls.map(([start]) => start.selection)).toEqual([[tough], [strong]]);
  prepared.model.rows.push({ name: "test_forbid_strong", terms: new Map([[prepared.model.slotVariables[0]![1]!, 1]]), sense: "=", rhs: 0 });
  expect(propose()?.selection).toEqual([tough]);
  expect(verify).toHaveLastReturnedWith(undefined);
});

test("does not accept a witness rejected by the original model", async () => {
  const fixed = gear(1, { PDMG: 140, STR: 1000, SKS: 10, TEN: 40 });
  const { prepared, verify, propose } = await fixture([[fixed]]);
  prepared.model.rows.push({ name: "test_forbid_fixed", terms: new Map([[prepared.model.slotVariables[0]![0]!, 1]]), sense: "=", rhs: 0 });
  expect(propose()).toBeUndefined();
  expect(verify).toHaveReturnedWith(undefined);
});

test("prepares maximum tenacity from a verified reachable food and retains all tied damage competitors", async () => {
  const strong = gear(1, { PDMG: 140, STR: 1400, SKS: 9, TEN: 50 });
  const tough = gear(2, { PDMG: 140, STR: 900, SKS: 8, TEN: 55 });
  const tied = gear(3, { PDMG: 140, STR: 1100, SKS: 8, TEN: 55 });
  const food: FoodInfo = { ...speedFood, baseParams: [...speedFood.baseParams,
    { baseParamId: 6, baseValue: 420, multiplier: 1.01, maxValue: 2 }] };
  const { options, prepared, propose } = await fixture([[strong, tough, tied]], {
    constraints: { speedMin: 9, speedMax: 10, maxToughnessMode: true }, foods: [plainFood, food],
    strategies: { singleJobCandidateProjection: "on" },
  });
  expect(propose()?.food).toBe(food);
  expect(propose()?.selection[0]).not.toBe(strong);
  expect(projectAttainableTenacity(options, prepared, active)?.options).toMatchObject({
    slots: [[tough, tied]], foods: [food], constraints: { toughMin: 57, maxToughnessMode: true },
  });
  expect(projectAttainableTenacity({ ...options, strategies: { singleJobCandidateProjection: "off" } }, prepared, active)).toBeUndefined();
  expect(projectAttainableTenacity({ ...options, toughnessAttributeId: 2 }, prepared, active)).toBeUndefined();
  prepared.model.rows.push({ name: "impossible", terms: new Map([[prepared.model.foodVariables[1]!, 1]]), sense: "=", rhs: 0 });
  expect(projectAttainableTenacity(options, prepared, active)).toBeUndefined();
});

test("uses the verified allocated tenacity and retains a tied ordinary candidate", async () => {
  const ordinary = gear(1, { PDMG: 140, STR: 1100, SKS: 10, TEN: 60 });
  const adjustable: EquipInfo = { ...gear(2, { PDMG: 140, STR: 1000, SKS: 10, TEN: 40 }),
    resistanceWeaponAdjust: { stats: ["TEN", "CRT"], maxEachStat: 20, maxTotalStats: 20 } };
  const weaker = gear(3, { PDMG: 140, STR: 1400, SKS: 10, TEN: 40 });
  const { options, prepared } = await fixture([[adjustable, ordinary, weaker]], {
    constraints: { speedMin: 10, speedMax: 10, maxToughnessMode: true },
    strategies: { singleJobCandidateProjection: "on" },
  });
  const projection = projectAttainableTenacity(options, prepared, active)!;
  expect(projection.start.selection[0]).toBe(adjustable);
  expect(projection.start.resistanceAllocations).toEqual(new Map([[0, new Map([["TEN", 20]])]]));
  expect(projection.options).toMatchObject({
    slots: [[adjustable, ordinary]], constraints: { toughMin: 60, maxToughnessMode: true },
  });

  const solve = vi.spyOn(highs, "solveIntegerModel");
  try {
    for (const mode of ["on", "off"] as const) {
      solve.mockClear();
      const result = await findBestLoadoutExactMip(markCanonicalEvaluatorCandidateUpperBound({
        ...options, strategies: { singleJobCandidateProjection: mode, feasibleSeeds: "off" },
      }), true);
      const firstRequest = solve.mock.calls[0]![0];
      expect(firstRequest.name).toBe("maximum_tenacity");
      expect(firstRequest.solutionHint).toBeUndefined();
      expect(firstRequest.variables.filter(({ name }) => name.startsWith("e_0_"))).toHaveLength(mode === "on" ? 2 : 3);
      expect(result?.maximumToughness).toBe(60);
      expect(result?.selection[0]).toBe(ordinary);
      expect(result?.statistics.signatureBandProof).toBe(true);
    }
  } finally {
    solve.mockRestore();
  }
});

test("allocates speed and tenacity within separate weapon and shield caps with food and unique rings", async () => {
  const weapon: EquipInfo = { ...gear(1, { PDMG: 140, STR: 1000, SKS: 1, TEN: 20 }),
    resistanceWeaponAdjust: { stats: ["SKS", "TEN", "CRT"], maxEachStat: 8, maxTotalStats: 9,
      statMaximums: { SKS: 2, TEN: 4 } } };
  const shield: EquipInfo = { ...gear(2, { STR: 300, SKS: 2, TEN: 10 }),
    resistanceWeaponAdjust: { stats: ["SKS", "TEN"], maxEachStat: 6, maxTotalStats: 7, statMaximums: { SKS: 5 } } };
  const locked = gear(3, { PDMG: 140, STR: 1200, SKS: 5 });
  const rings = ([0, 1] as const).map(ringSlotIndex => [
    { ...gear(9, { SKS: 1, TEN: 20 }), ringSlotIndex, isUnique: true },
    { ...gear(8, { SKS: 1, TEN: 4 }), ringSlotIndex, isUnique: true },
  ]);
  const food: FoodInfo = { ...speedFood, baseParams: [...speedFood.baseParams,
    { baseParamId: 6, baseValue: 420, multiplier: 1.01, maxValue: 6 }] };
  const { options, prepared, propose, verify } = await fixture([[weapon, locked], [shield], ...rings], {
    job: "PLD", evaluationFunction: createDamageGcdVectorEvaluator("PLD", 100, statIndexes),
    constraints: { speedMin: 12, speedMax: 12, maxToughnessMode: true }, foods: [plainFood, food],
    strategies: { singleJobCandidateProjection: "on" },
  });
  const start = propose()!;
  expect(start.selection).toEqual([weapon, shield, rings[0]![1], rings[1]![0]]);
  expect(start.selection[0]).toBe(weapon);
  expect(start.selection[1]).toBe(shield);
  expect(weapon.resistanceAllocation).toBeUndefined();
  expect(shield.resistanceAllocation).toBeUndefined();
  expect(start.food).toBe(food);
  expect(start.resistanceAllocations).toEqual(new Map([
    [0, new Map([["SKS", 2], ["TEN", 4]])],
    [1, new Map([["SKS", 3], ["TEN", 4]])],
  ]));
  expect(verify).toHaveLastReturnedWith(expect.any(Number));
  const projection = projectAttainableTenacity(options, prepared, active)!;
  expect(projection.options.constraints?.toughMin).toBe(66);
  expect(projection.options.slots[0]).toEqual([weapon]);

  const shieldSpeed = prepared.model.resistanceAllocationVariables.find(entry => entry.slotIndex === 1 && entry.stat === "SKS")!;
  prepared.model.rows.push({ name: "forbid_shield_speed", terms: new Map([[shieldSpeed.variable, 1]]), sense: "=", rhs: 0 });
  expect(projectAttainableTenacity(options, prepared, active)).toBeUndefined();
});

test("leaves variable allocations and additional constrained axes to the existing paths", async () => {
  const fixed = gear(1, { PDMG: 140, STR: 1000, SKS: 10, TEN: 40 });
  const adjustable: EquipInfo = { ...gear(2, { PDMG: 160, STR: 2000, SKS: 10, TEN: 70 }),
    resistanceWeaponAdjust: { stats: ["SKS", "TEN"], maxEachStat: 20, maxTotalStats: 35 } };
  const { prepared, verify, propose } = await fixture([[fixed, adjustable]]);
  expect(propose()?.selection).toEqual([fixed]);
  prepared.model.ranges.set(prepared.mainAttribute, { min: 1000 });
  verify.mockClear();
  expect(propose()).toBeUndefined();
  expect(verify).not.toHaveBeenCalled();
});

test("retains the first verified witness when the second pass runs out of work", async () => {
  const speedChoices = 1_800;
  const first = Array.from({ length: speedChoices }, (_, speed) => gear(speed + 1, { PDMG: 140, STR: 1000, SKS: speed, TEN: 80 }));
  const second = Array.from({ length: speedChoices }, (_, speed) => gear(speed + 2000, { STR: 500, SKS: speed }));
  const strong = gear(6000, { PDMG: 140, STR: 1400, SKS: speedChoices - 1, TEN: 40 });
  const rawSpeed = 2 * (speedChoices - 1);
  const { verify, propose } = await fixture([[...first, strong], second], {
    gcdToSpeedRange: () => ({ min: rawSpeed, max: rawSpeed }),
    strategies: { factorReachability: "off", speedFoodProjection: "off" },
  });
  const seed = propose()!;
  expect(seed.selection).toEqual([first.at(-1), second.at(-1)]);
  expect(verify).toHaveBeenCalledOnce();
});

test("falls back when the adjustable speed states exceed the work budget", async () => {
  function adjustable(itemId: number, values: Partial<Record<Stat, number>>): EquipInfo {
    return { ...gear(itemId, values), resistanceWeaponAdjust: { stats: ["SKS"], maxEachStat: 3_000, maxTotalStats: 3_000 } };
  }
  const { prepared, propose, verify } = await fixture([[adjustable(1, { PDMG: 140, STR: 1000 })], [adjustable(2, { STR: 500 })]], {
    constraints: { speedMin: 3_000, speedMax: 3_000, maxToughnessMode: true },
    strategies: { factorReachability: "off", speedFoodProjection: "off" },
  });
  expect(prepared.model.rawMaximums[5]).toBe(6_000);
  expect(propose()).toBeUndefined();
  expect(verify).not.toHaveBeenCalled();
});

test("propagates cancellation while preparing the seed", async () => {
  const fixed = gear(1, { PDMG: 140, STR: 1000, SKS: 10, TEN: 40 });
  const { options, prepared, verify } = await fixture([[fixed]]);
  const stop = new Error("search cancelled");
  let checks = 0;
  expect(() => proposeSpeedRangeSeed(options, prepared, () => {
    if (++checks === 3) throw stop;
  }, verify)).toThrow(stop);
  expect(verify).not.toHaveBeenCalled();
});

test("finds a damage witness in an explicit speed window within one GCD tier", async () => {
  const speed = warSpeedRange(2.49).min + 2;
  const valid = gear(1, { PDMG: 140, STR: 1000, SKS: speed - 2, TEN: 40 });
  const tooSlow = gear(2, { PDMG: 140, STR: 1400, SKS: speed - 3, TEN: 40 });
  const tooFast = gear(3, { PDMG: 140, STR: 1500, SKS: speed, TEN: 40 });
  const { prepared, propose } = await fixture([[tooSlow, valid, tooFast]], {
    foods: [speedFood], constraints: { speedMin: speed, speedMax: speed + 1, toughMin: 40 },
  });
  const start = propose()!;
  expect(start.selection).toEqual([valid]);
  const attributes = getAttributeVector(start.selection, start.food, attributeIds, undefined, statIndexes);
  expect(attributes[5]).toBe(speed);
  expect(prepared.factorEvaluator(attributes)?.gcdCentiseconds).toBe(249);
});

test("prefers the faster tier for DPS at equal damage inside a speed window", async () => {
  const speed = warSpeedRange(2.49).min;
  const slow = gear(1, { PDMG: 140, STR: 1000, SKS: speed - 1, TEN: 40 });
  const fast = gear(2, { PDMG: 140, STR: 1000, SKS: speed, TEN: 40 });
  const { prepared, propose } = await fixture([[slow, fast]], {
    objective: "dps", constraints: { speedMin: speed - 1, speedMax: speed, toughMin: 40 },
  });
  const start = propose()!;
  expect(start.selection).toEqual([fast]);
  const attributes = getAttributeVector(start.selection, start.food, attributeIds, undefined, statIndexes);
  expect(prepared.factorEvaluator(attributes)?.gcdCentiseconds).toBe(249);
});

test("checks allowed GCDs after food and skips the stronger candidate in a forbidden tier", async () => {
  const slow = gear(1, { PDMG: 140, STR: 1000, SKS: warSpeedRange(2.5).max - 2, TEN: 40 });
  const middle = gear(2, { PDMG: 140, STR: 1600, SKS: warSpeedRange(2.49).min - 2, TEN: 40 });
  const fast = gear(3, { PDMG: 140, STR: 1200, SKS: warSpeedRange(2.48).min - 2, TEN: 40 });
  const overrides = { foods: [speedFood], constraints: { gcdChoices: [2.48, 2.5], toughMin: 40 }, gcdToSpeedRange: warSpeedRange };
  const { prepared, verify, propose } = await fixture([[middle, slow, fast]], overrides);
  const start = propose()!;
  expect(start.selection).toEqual([fast]);
  expect(verify.mock.calls.every(([candidate]) => candidate.selection[0] === fast)).toBe(true);
  const attributes = getAttributeVector(start.selection, start.food, attributeIds, undefined, statIndexes);
  expect(prepared.factorEvaluator(attributes)?.gcdCentiseconds).toBe(248);

  const noLegalSpeed = await fixture([[middle]], overrides);
  expect(noLegalSpeed.propose()).toBeUndefined();
  expect(noLegalSpeed.verify).not.toHaveBeenCalled();
});

test("proposes a speed-window start only within candidate projection and sends the original model to pricing", async () => {
  const first = gear(1, { PDMG: 140, STR: 1000, SKS: 4, TEN: 20 });
  const second = gear(2, { STR: 500, SKS: 5, TEN: 20 });
  const faster = gear(3, { PDMG: 140, STR: 1000, SKS: 8, TEN: 20 });
  const slower = gear(4, { STR: 500, SKS: 2, TEN: 20 });
  const { options, prepared } = await fixture([[first, faster], [second, slower]], {
    foods: [plainFood], constraints: { speedMin: 10, speedMax: 10, toughMin: 40 },
    strategies: { singleJobCandidateProjection: "on" },
  });
  const propose = vi.spyOn(speedSeed, "proposeSpeedRangeSeed");
  const price = vi.spyOn(pricing, "projectSingleGcdPrices").mockResolvedValue(undefined);
  const greedy = vi.spyOn(initialSolution, "greedyMipStart");
  try {
    const disabled = { ...options, strategies: { singleJobCandidateProjection: "off" as const } };
    await expect(projectSingleGcdPricedIncumbent(disabled, prepared, undefined, active, true)).resolves.toBeUndefined();
    expect(greedy).not.toHaveBeenCalled();
    expect(propose).not.toHaveBeenCalled();
    expect(price).not.toHaveBeenCalled();

    const withoutSpeed = await fixture(options.slots, { ...options, constraints: { toughMin: 40 } });
    greedy.mockReturnValueOnce(undefined);
    await expect(projectSingleGcdPricedIncumbent(withoutSpeed.options, withoutSpeed.prepared, undefined, active, true)).resolves.toBeUndefined();
    expect(propose).not.toHaveBeenCalled();
    expect(price).not.toHaveBeenCalled();

    await expect(projectSingleGcdPricedIncumbent(options, prepared, undefined, active, true)).resolves.toBeUndefined();
    expect(greedy).toHaveLastReturnedWith(undefined);
    expect(propose).toHaveBeenCalledOnce();
    const start = propose.mock.results[0]!.value!;
    expect(start.selection).toEqual([faster, slower]);
    const q = verifiedSingleGcdScore(options, prepared, start)!;
    expect(price).toHaveBeenCalledExactlyOnceWith(options, prepared, q - prepared.groups.length, active, true);
  } finally {
    greedy.mockRestore();
    price.mockRestore();
    propose.mockRestore();
  }
});
