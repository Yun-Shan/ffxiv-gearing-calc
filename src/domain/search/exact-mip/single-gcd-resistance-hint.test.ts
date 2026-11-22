import { expect, test } from "vitest";
import type { CustomizableStat, Stat } from "../../types.ts";
import { createDamageGcdVectorEvaluator } from "../equipped-effects.ts";
import type { EquipInfo, FoodInfo } from "../types.ts";
import { getAttributeVector } from "./attributes.ts";
import { exactProduct } from "./factor-model.ts";
import { completeFeasibleMipStart, sparseMipStart, type GreedyMipStart } from "./initial-solution.ts";
import { prepareExactMipModel } from "./model-preparation.ts";
import { slotsForResultWithResistanceAllocations } from "./result-decoding.ts";
import { improveResistanceSingleGcdHint } from "./single-gcd-resistance-hint.ts";
import type { ExactMipOptions } from "./types.ts";

const stats: readonly Stat[] = ["PDMG", "STR", "CRT", "DET", "DHT", "SKS", "TEN"];
const attributeIds = [-1, 1, 2, 3, 4, 5, 6];
const statIndexes = new Map(stats.map((stat, index) => [stat, index]));
const plain: FoodInfo = { itemId: 20, itemLevel: 795, key: "plain", baseParams: [] };
const bonus: FoodInfo = { itemId: 21, itemLevel: 795, key: "det", baseParams: [
  { baseParamId: 3, baseValue: 440, multiplier: 1.1, maxValue: 100 },
] };
const gear = (itemId: number, values: Partial<Record<Stat, number>>): EquipInfo => ({
  itemId, itemLevel: 795, key: String(itemId), PDMG: values.PDMG ?? 0, MDMG: 0, DLY: 0,
  baseParams: stats.map((stat, i) => ({ baseParamId: attributeIds[i]!, value: values[stat] ?? 0 })),
});
const sword = { ...gear(1, { PDMG: 140, STR: 1000, SKS: 2, DET: 19, TEN: 38 }), resistanceWeaponAdjust: {
  stats: ["TEN", "DET", "SKS"] satisfies CustomizableStat[], maxEachStat: 4, maxTotalStats: 8,
} };
const shield = { ...gear(2, { STR: 100, SKS: 2, DET: 90 }), resistanceWeaponAdjust: {
  stats: ["SKS", "DET", "TEN"] satisfies CustomizableStat[], maxEachStat: 4, maxTotalStats: 8,
} };

function physicalVariants(item: typeof sword | typeof shield): EquipInfo[] {
  const { stats, maxEachStat, maxTotalStats } = item.resistanceWeaponAdjust;
  const results: EquipInfo[] = [];
  type Allocation = NonNullable<EquipInfo["resistanceAllocation"]>[number];
  const visit = (allocation: Allocation[], index: number, remaining: number) => {
    if (index === stats.length) {
      results.push({ ...item, resistanceAllocation: allocation });
      return;
    }
    const stat = stats[index]!;
    const baseParamId = attributeIds[statIndexes.get(stat)!]!;
    for (let value = 0; value <= Math.min(maxEachStat, remaining); value++) {
      visit(value === 0 ? allocation : [...allocation, { stat, baseParamId, value }], index + 1, remaining - value);
    }
  };
  visit([], 0, maxTotalStats);
  return results;
}

const optionsFor = (slots: ExactMipOptions["slots"]): ExactMipOptions => ({
  slots, foods: [plain, bonus], attributeIds, statIndexes, job: "PLD", jobLevel: 100, clanIndex: 0,
  objective: "damage", speedAttributeId: 5, toughnessAttributeId: 6,
  constraints: { gcdChoices: [2.5], toughMin: 40 }, gcdToSpeedRange: () => ({ min: 10, max: 10 }),
  evaluationFunction: createDamageGcdVectorEvaluator("PLD", 100, statIndexes),
});

async function fixture(slots: ExactMipOptions["slots"], overrides: Partial<ExactMipOptions> = {}) {
  const options = { ...optionsFor(slots), ...overrides };
  const prepared = (await prepareExactMipModel(options))!;
  const { model, groups, factorEvaluator } = prepared;
  const complete = (start: GreedyMipStart) => completeFeasibleMipStart(options, model, groups, factorEvaluator, start, {
    main: prepared.mainAttribute, det: prepared.detAttribute, ten: prepared.tenAttribute,
    crt: prepared.crtAttribute, dht: prepared.dhtAttribute, gcd: prepared.speedAttribute,
  });
  const verify = (start: GreedyMipStart) => {
    const values = complete(start);
    if (values === start.hint) return;
    return groups.reduce((sum, group) => sum + group.classes.find(entry => values.get(entry.variable) === 1)!.q, 0);
  };
  const sparse = (selection: EquipInfo[], food: FoodInfo) => ({ selection, food,
    hint: sparseMipStart(options.slots, options.foods, model.slotVariables, model.foodVariables, selection, food)!,
  });
  return { options, prepared, model, complete, verify, sparse };
}

test("finds and decodes a verified integer allocation across independent equipment slots", async () => {
  const { options, prepared, model, complete, verify } = await fixture([[sword], [shield]]);
  const start = improveResistanceSingleGcdHint(options, prepared, undefined, () => {}, verify)!;
  expect(start.selection[0]).toBe(sword);
  expect(start.selection[1]).toBe(shield);
  expect(start.food).toBe(bonus);
  expect(start.resistanceAllocations?.size).toBe(2);
  expect(Number.isSafeInteger(verify(start))).toBe(true);

  const values = complete(start);
  const columns = Object.fromEntries([...values].map(([name, Primal]) => [name, { Primal }]));
  const equipped = slotsForResultWithResistanceAllocations(options.slots, model.slotVariables, model.resistanceAllocationVariables, columns);
  const final = getAttributeVector(equipped, start.food, attributeIds, undefined, statIndexes);
  expect(final).toEqual(model.finalVariables.map(variable => values.get(variable)));
  expect(final[statIndexes.get("SKS")!]).toBe(10);
  expect(final[statIndexes.get("TEN")!]).toBeGreaterThanOrEqual(40);
  expect(equipped.map(item => item.resistanceAllocation?.reduce((total, { value }) => total + value, 0))).toEqual([8, 8]);

  let physicalMaximum = 0n;
  const shields = physicalVariants(shield);
  for (const weapon of physicalVariants(sword)) {
    for (const offhand of shields) {
      for (const food of options.foods) {
        const attributes = getAttributeVector([weapon, offhand], food, attributeIds, undefined, statIndexes);
        if (attributes[statIndexes.get("SKS")!] !== 10 || attributes[statIndexes.get("TEN")!]! < 40) continue;
        const product = exactProduct(prepared.factorEvaluator(attributes)!);
        if (product > physicalMaximum) physicalMaximum = product;
      }
    }
  }
  expect(exactProduct(prepared.factorEvaluator(final)!)).toBe(physicalMaximum);

  const reordered = await fixture([[gearWithoutAllocation(41), sword], [gearWithoutAllocation(42), shield]]);
  const moved = { ...start, hint: reordered.sparse(start.selection, start.food!).hint };
  expect(reordered.verify(moved)).toBe(verify(start));
});

function gearWithoutAllocation(id: number) {
  return gear(id, { PDMG: 125, STR: 900, SKS: 10, TEN: 40 });
}

test.each([{ gcdChoices: undefined }, { gcdChoices: [2.49, 2.5] }])(
  "builds an integer weapon start with a speed window and $gcdChoices tiers", async ({ gcdChoices }) => {
    const { options, prepared, complete, verify } = await fixture([[sword], [shield]], {
      constraints: { speedMin: 9, speedMax: 12, toughMin: 40, gcdChoices },
      gcdToSpeedRange: gcd => gcd === 2.5 ? { min: 10, max: 10 } : { min: 12, max: 12 },
    });
    const start = improveResistanceSingleGcdHint(options, prepared, undefined, () => {}, verify, true)!;
    expect(verify(start)).toEqual(expect.any(Number));
    const speed = complete(start).get(prepared.model.finalVariables[prepared.speedAttribute]!)!;
    expect(gcdChoices ? [10, 12] : [9, 10, 11, 12]).toContain(speed);
    expect(start.resistanceAllocations?.size).toBe(2);
  });

test.each([
  { toughMin: 38, expectedSpeed: 22, speedAllocation: 4 },
  { toughMin: 42, expectedSpeed: 18, speedAllocation: 0 },
])("tries both DPS speed endpoints with $toughMin minimum tenacity", async ({ toughMin, expectedSpeed, speedAllocation }) => {
  const weapon = { ...gear(1, { PDMG: 140, STR: 1000, SKS: 14, TEN: 38 }), resistanceWeaponAdjust: {
    stats: ["SKS", "TEN"] satisfies CustomizableStat[], maxEachStat: 4, maxTotalStats: 4,
  } };
  const offhand = gear(2, { STR: 100, SKS: 2 });
  const speedFood: FoodInfo = { itemId: 22, itemLevel: 795, key: "sks", baseParams: [
    { baseParamId: 5, baseValue: 420, multiplier: 1.01, maxValue: 2 },
  ] };
  const { options, prepared, model, complete, verify } = await fixture([[weapon], [offhand]], {
    objective: "dps", foods: [speedFood], constraints: { speedMin: 18, speedMax: 22, toughMin },
  });
  const start = improveResistanceSingleGcdHint(options, prepared, undefined, () => {}, verify, true)!;
  expect(verify(start)).toEqual(expect.any(Number));
  expect(start.resistanceAllocations?.get(0)?.get("SKS") ?? 0).toBe(speedAllocation);
  const values = complete(start);
  expect(values.get(model.finalVariables[prepared.speedAttribute]!)).toBe(expectedSpeed);
  expect(values.get(model.finalVariables[prepared.tenAttribute!]!)).toBeGreaterThanOrEqual(toughMin);
});

function disconnectedFixture(
  objective: ExactMipOptions["objective"],
  offhands = [gear(2, { STR: 100, SKS: 2 })],
  foods = [plain, bonus],
) {
  const weapon = { ...gear(1, { PDMG: 140, STR: 1000, SKS: 16, DET: 19, TEN: 40 }), resistanceWeaponAdjust: {
    stats: ["SKS"] satisfies CustomizableStat[], maxEachStat: 4, maxTotalStats: 4,
  } };
  return fixture([[weapon], offhands], {
    objective, foods,
    constraints: { gcdChoices: [2.5, 2.49, 2.48], toughMin: 40 },
    gcdToSpeedRange: gcd => {
      const value = gcd === 2.5 ? 18 : gcd === 2.49 ? 22 : 110;
      return { min: value, max: value };
    },
  });
}

test.each([
  { objective: "damage", speedAllocation: 0, expectedGcd: 250 },
  { objective: "dps", speedAllocation: 4, expectedGcd: 249 },
] as const)(
  "finds a verified $objective start in disconnected ranges when the fastest is unreachable",
  async ({ objective, speedAllocation, expectedGcd }) => {
    const { options, prepared, model, complete, verify } = await disconnectedFixture(objective);
    expect(model.rawMaximums[prepared.speedAttribute]).toBe(22);
    const start = improveResistanceSingleGcdHint(options, prepared, undefined, () => {}, verify, true)!;
    expect(verify(start)).toEqual(expect.any(Number));
    expect(start.resistanceAllocations?.get(0)?.get("SKS") ?? 0).toBe(speedAllocation);
    const values = complete(start);
    const attributes = model.finalVariables.map(variable => values.get(variable)!);
    expect(prepared.factorEvaluator(attributes)?.gcdCentiseconds).toBe(expectedGcd);
  },
);

test("uses the speed union when the estimated split scans exceed the shared budget", async () => {
  // 3,473 choices, 24 foods, 3 ranges, 16 starts and 9 sweeps exceed 36 million scans.
  const offhands = Array.from({ length: 3_472 }, (_, index) => gear(index + 2, { STR: 100, SKS: 2 }));
  const foods = Array.from({ length: 24 }, (_, index) => ({ ...plain, itemId: 20 + index, key: String(index) }));
  const { options, prepared, model, complete, verify } = await disconnectedFixture("dps", offhands, foods);
  let firstVerified: GreedyMipStart | undefined;
  const stop = new Error("first verified seed recorded");
  expect(() => improveResistanceSingleGcdHint(options, prepared, undefined, () => {
    if (firstVerified) throw stop;
  }, candidate => {
    const q = verify(candidate);
    if (q !== undefined) firstVerified ??= candidate;
    return q;
  }, true)).toThrow(stop);
  const values = complete(firstVerified!);
  expect(values.get(model.finalVariables[prepared.speedAttribute]!)).toBe(18);
});

test("rejects allocation payloads that exceed type, slot, per-stat or combined limits", async () => {
  const { sparse, complete } = await fixture([[sword], [shield]]);
  const sparseStart = sparse([sword, shield], plain);
  const check = (slot: number, entries: [CustomizableStat, number][]) =>
    complete({ ...sparseStart, resistanceAllocations: new Map([[slot, new Map(entries)]]) });
  expect(check(0, [["SKS", 0.5]])).toBe(sparseStart.hint);
  expect(check(0, [["DET", 5]])).toBe(sparseStart.hint);
  expect(check(0, [["DHT", 1]])).toBe(sparseStart.hint);
  expect(check(4, [["DET", 1]])).toBe(sparseStart.hint);
  expect(check(0, [["SKS", 4], ["TEN", 4], ["DET", 4]])).toBe(sparseStart.hint);
  expect(complete({ ...sparseStart, resistanceAllocations: new Map([
    [0, new Map<CustomizableStat, number>([["SKS", 4], ["TEN", 4], ["DET", 4]])],
    [1, new Map<CustomizableStat, number>([["SKS", 2]])],
  ]) })).toBe(sparseStart.hint);
});

test("unverified proposals retain the original hint and cancellation propagates", async () => {
  const { options, prepared, sparse } = await fixture([[sword], [shield]]);
  const start = sparse([sword, shield], plain);
  expect(improveResistanceSingleGcdHint(options, prepared, start, () => {}, () => undefined)).toBe(start);
  expect(() => improveResistanceSingleGcdHint(options, prepared, start, () => { throw new Error("cancelled"); },
    () => undefined)).toThrow("cancelled");
});
