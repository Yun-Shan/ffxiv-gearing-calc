import { expect, test, vi } from "vitest";
import type { Stat } from "../../types.ts";
import {
  createDamageGcdVectorEvaluator,
  createIntegerDamageFactorEvaluator,
  equippedSpeedRangeForGcd,
} from "../equipped-effects.ts";
import {
  hasCanonicalEvaluatorCandidateUpperBound,
  markCanonicalEvaluatorCandidateUpperBound,
} from "../exact-mip-candidate-upper-bound.ts";
import type { EquipInfo, FoodInfo } from "../types.ts";
import { getAttributeVector } from "./attributes.ts";
import { exactProduct } from "./factor-model.ts";
import * as initialSolution from "./initial-solution.ts";
import { completeFeasibleMipStart, sparseMipStart } from "./initial-solution.ts";
import * as modelPreparation from "./model-preparation.ts";
import { prepareExactMipModel } from "./model-preparation.ts";
import { improveSingleGcdHint } from "./single-gcd-hint.ts";
import * as incumbent from "./single-gcd-incumbent.ts";
import { projectSingleGcdIncumbent, projectSingleGcdPricedIncumbent, verifiedSingleGcdScore } from "./single-gcd-incumbent.ts";
import * as pricing from "./single-gcd-price-projection.ts";
import { certifiedSingleGcdModel, proveSingleGcdSelection } from "./single-gcd-price-proof.ts";
import { findBestLoadoutExactMip } from "./single-search.ts";
import type { ExactMipOptions } from "./types.ts";

const stats = ["PDMG", "STR", "CRT", "DET", "DHT", "SKS", "TEN"] as const satisfies readonly Stat[];
const attributeIds = [-1, 1, 2, 3, 4, 5, 6];
const statIndexes = new Map<Stat, number>(stats.map((stat, index) => [stat, index]));
const speedIndex = statIndexes.get("SKS")!;
const tenacityIndex = statIndexes.get("TEN")!;
const factors = createIntegerDamageFactorEvaluator("WAR", 100, statIndexes);
const active = () => {};
const plainFood: FoodInfo = { itemId: 101, itemLevel: 795, key: "plain", physicalKey: "plain", baseParams: [] };
// Keep the item ID shared to exercise physical identity through front-end and model hints.
const bonusFood: FoodInfo = {
  ...plainFood, key: "det", physicalKey: "det",
  baseParams: [{ baseParamId: 3, multiplier: 1.1, maxValue: 100, baseValue: 440 }],
};

const equipment = (itemId: number, values: Partial<Record<Stat, number>>): EquipInfo => ({
  itemId, itemLevel: 795, key: String(itemId), PDMG: values.PDMG ?? 0, MDMG: 0, DLY: 0,
  baseParams: stats.map((stat, index) => ({ baseParamId: attributeIds[index]!, value: values[stat] ?? 0 })),
});

function optionsFor(
  slots: ExactMipOptions["slots"], foods: readonly FoodInfo[],
  overrides: Partial<ExactMipOptions> = {},
): ExactMipOptions {
  return markCanonicalEvaluatorCandidateUpperBound({
    slots, foods, attributeIds, statIndexes, job: "WAR", jobLevel: 100, clanIndex: 0, objective: "damage",
    speedAttributeId: attributeIds[speedIndex], toughnessAttributeId: attributeIds[tenacityIndex],
    constraints: { gcdChoices: [2.50], toughMin: 40 },
    gcdToSpeedRange: () => ({ min: 10, max: 10 }),
    evaluationFunction: createDamageGcdVectorEvaluator("WAR", 100, statIndexes),
    strategies: { singleJobCandidateProjection: "on", singleJobIntegerEnumeration: "on" },
    ...overrides,
  });
}

async function prepare(options: ExactMipOptions) {
  const plan = await prepareExactMipModel(options);
  expect(plan).toBeDefined();
  return plan!;
}

function exactValues(options: ExactMipOptions) {
  let selections: EquipInfo[][] = [[]];
  for (const slot of options.slots)
    selections = selections.flatMap((selection) => slot.map((entry) => [...selection, entry]));
  return selections.flatMap((selection) => options.foods.flatMap((food) => {
    const uniqueRings = selection.filter((entry) => entry.ringSlotIndex !== undefined && entry.isUnique);
    if (new Set(uniqueRings.map(({ itemId }) => itemId)).size !== uniqueRings.length) return [];
    const attributes = getAttributeVector(selection, food, attributeIds, undefined, statIndexes);
    if (attributes[speedIndex] !== 10 || attributes[tenacityIndex]! < 40) return [];
    return [{ food, selection, value: exactProduct(factors(attributes)!) }];
  }));
}

test("a two-slot exchange improves the hint without crossing the hard speed and tenacity bounds", async () => {
  const original = [equipment(1, { PDMG: 140, STR: 1_000, SKS: 4, TEN: 20 }),
    equipment(2, { STR: 500, SKS: 6, TEN: 20 })];
  const replacement = [equipment(3, { PDMG: 140, STR: 1_000, SKS: 7, TEN: 20, DET: 120 }),
    equipment(4, { STR: 500, SKS: 3, TEN: 20, DET: 120 })];
  const tenacityViolation = equipment(5, { STR: 500, SKS: 3, DET: 500 });
  const options = optionsFor([[original[0]!, replacement[0]!], [original[1]!, replacement[1]!, tenacityViolation]],
    [plainFood, bonusFood]);
  const plan = await prepare(options);
  const hint = sparseMipStart(options.slots, options.foods, plan.model.slotVariables, plan.model.foodVariables, original, plainFood)!;
  const improved = improveSingleGcdHint(options, plan, { selection: original, food: plainFood, hint }, active);
  expect(improved.selection).toEqual(replacement);
  expect(improved.food).toBe(bonusFood);
  expect(improved.hint.has(plan.model.foodVariables[0]!)).toBe(false);
  expect(improved.hint.get(plan.model.foodVariables[1]!)).toBe(1);
  expect(exactValues(options).filter(({ food }) => food === plainFood)).toHaveLength(2);
  const complete = completeFeasibleMipStart(options, plan.model, plan.groups, plan.factorEvaluator, improved, {
    main: plan.mainAttribute, det: plan.detAttribute, ten: plan.tenAttribute,
    crt: plan.crtAttribute, dht: plan.dhtAttribute, gcd: plan.speedAttribute,
  });
  expect(complete).not.toBe(improved.hint);
  expect(complete.size).toBe(plan.model.bounds.length);
  expect(complete.get(plan.model.foodVariables[0]!)).toBe(0);
  expect(complete.get(plan.model.foodVariables[1]!)).toBe(1);
});

test.each(["damage", "dps"] as const)("priced enumeration matches the physical %s optimum across foods and ring identities", async objective => {
  const ring = (side: 0 | 1, id: number, det: number) => ({
    ...equipment(id, { STR: 50, DET: det }), ringSlotIndex: side, isUnique: id === 9,
  });
  const slots = [
    [equipment(1, { PDMG: 140, STR: 1000, SKS: 4, TEN: 20 }),
      equipment(2, { PDMG: 140, STR: 1000, SKS: 7, TEN: 20, DET: 170 })],
    [equipment(3, { STR: 500, SKS: 6, TEN: 20 }), equipment(4, { STR: 500, SKS: 3, TEN: 20, DET: 120 }),
      equipment(5, { STR: 500, SKS: 3, DET: 2000 })],
    ...([0, 1] as const).map(side => [ring(side, 8, 20), ring(side, 9, 100)]),
  ];
  const options = optionsFor(slots, [plainFood, bonusFood], { objective });
  const plan = await prepare(options);
  const seed = slots.map(slot => slot[0]!);
  const hint = sparseMipStart(slots, options.foods, plan.model.slotVariables, plan.model.foodVariables, seed, plainFood)!;
  const result = await proveSingleGcdSelection(options, plan, { selection: seed, food: plainFood, hint }, active);
  expect(result).toBeDefined();
  const { selection, food } = result!.start;
  const actual = factors(getAttributeVector(selection, food, attributeIds, undefined, statIndexes))!;
  const all = exactValues(options);
  expect(exactProduct(actual)).toBe(all.reduce((max, row) => row.value > max ? row.value : max, 0n));
  expect(food).toBe(bonusFood);
  expect(selection.filter(item => item.itemId === 9)).toHaveLength(1);
  expect(result!.transitions).toBeGreaterThan(0);
  const auto = { ...options, strategies: { factorReachability: "on", singleJobCandidateProjection: "on" } as const };
  expect(await certifiedSingleGcdModel(auto, plan, { selection: seed, food: plainFood, hint }, auto, plan, active)).toBeUndefined();
  const certified = await certifiedSingleGcdModel(options, plan, { selection: seed, food: plainFood, hint }, options, plan, active);
  expect(certified?.options.slots.map(slot => slot[0])).toEqual(selection);
  const cancel = () => { throw new Error("cancelled"); };
  await expect(proveSingleGcdSelection(options, plan, { selection: seed, food: plainFood, hint }, cancel)).rejects.toThrow("cancelled");
});

test.each([
  { mode: "auto", foodCount: 9, count: 512 },
  { mode: "on", foodCount: 17, count: 2 },
  { mode: "on", foodCount: 9, count: 5_334 },
] as const)("enumeration $mode skips $foodCount foods and $count candidates before preparing a seed", async ({ mode, foodCount, count }) => {
  const slot = Array.from({ length: count }, (_, index) =>
    equipment(index + 1, { PDMG: 140, STR: 1000, SKS: 10, TEN: 40 }));
  const foods = Array.from({ length: foodCount }, (_, index) => ({
    ...plainFood, itemId: 10_000 + index, key: `food-${index}`, physicalKey: `food-${index}`,
  }));
  const options = optionsFor([slot], foods, {
    strategies: { singleJobCandidateProjection: "off", singleJobIntegerEnumeration: mode },
  });
  const prepared = await prepare(options);
  const checkActive = vi.fn();

  expect(await certifiedSingleGcdModel(options, prepared, undefined, options, prepared, checkActive)).toBeUndefined();
  expect(checkActive).not.toHaveBeenCalled();
});

test("the pair hint rejects duplicate unique rings and can still choose a legal exchange", async () => {
  const ring = (slot: 0 | 1, id: number, speed: number, determination: number): EquipInfo => ({
    ...equipment(id, { STR: 500, SKS: speed, TEN: 20, DET: determination }),
    ringSlotIndex: slot, isUnique: true,
  });
  const first = ring(0, 1, 4, 0);
  const second = ring(1, 2, 6, 0);
  const replacement = ring(0, 3, 7, 120);
  const conflicting = ring(1, 3, 3, 500);
  const compatible = ring(1, 4, 3, 120);
  const options = optionsFor([[first, replacement], [second, conflicting, compatible]], [plainFood]);
  const plan = await prepare(options);
  const selection = [first, second];
  const hint = sparseMipStart(options.slots, options.foods, plan.model.slotVariables, plan.model.foodVariables, selection, plainFood)!;
  expect(improveSingleGcdHint(options, plan, { selection, food: plainFood, hint }, active).selection)
    .toEqual([replacement, compatible]);
});

test("the verified incumbent projection preserves all tied exact optimum identities in the full original model", async () => {
  const first = equipment(1, { PDMG: 140, STR: 1_000, SKS: 10, TEN: 40, DET: 120 });
  const tied = { ...first, itemId: 2, key: "tie" };
  const weak = equipment(3, { PDMG: 75, STR: 500, SKS: 10, TEN: 40 });
  const options = optionsFor([[first, tied, weak]], [plainFood, bonusFood]);
  const plan = await prepare(options);
  const projected = projectSingleGcdIncumbent(options, plan, active);
  expect(projected).toBeDefined();
  expect(projected?.options.slots).toEqual([[first, tied]]);
  expect(projected?.options.foods).toEqual([bonusFood]);
  expect(projected?.start.food).toBe(bonusFood);
  expect(hasCanonicalEvaluatorCandidateUpperBound(projected!.options)).toBe(true);
  expect(projected?.options.constraints).toBe(options.constraints);
  const original = exactValues(options);
  const best = original.reduce((value, entry) => entry.value > value ? entry.value : value, 0n);
  expect(exactValues(projected!.options)).toEqual(original.filter(({ value }) => value === best));
  const rebuilt = await prepareExactMipModel(projected!.options, false, undefined, projected!.factorValues);
  expect(rebuilt).toBeDefined();
  expect(rebuilt!.groups.every((group) =>
    group.classes.every(({ value }) => projected!.factorValues.get(group.name)?.has(value) === true),
  )).toBe(true);
});

test("explicit pricing can certify a small domain skipped by the automatic size gate", async () => {
  const strong = equipment(1, { PDMG: 140, STR: 1_000, SKS: 10, TEN: 40 });
  const weak = equipment(2, { PDMG: 75, STR: 500, SKS: 10, TEN: 40 });
  const options = optionsFor([[strong, weak]], [plainFood]);
  const prepared = await prepare(options);
  const automatic = { ...options, strategies: { factorReachability: "on", singleJobIntegerEnumeration: "on" } as const };
  expect(await projectSingleGcdPricedIncumbent(automatic, prepared, undefined, active)).toBeUndefined();
  const priced = await projectSingleGcdPricedIncumbent(options, prepared, undefined, active);
  expect(priced?.options.slots).toEqual([[strong]]);
  expect(priced?.start.selection).toEqual([strong]);
});

test("pricing skips greedy and wide seed preparation when the food count exceeds its supported limit", async () => {
  const high = equipment(1, { PDMG: 140, STR: 1_200, SKS: 10, TEN: 40 });
  const second = equipment(2, { PDMG: 120, STR: 1_100, SKS: 10, TEN: 40 });
  const weak = equipment(3, { PDMG: 75, STR: 500, SKS: 10, TEN: 40 });
  const slot = [high, second, ...Array<EquipInfo>(15_999).fill(weak)];
  const foods = Array.from({ length: 25 }, (_, i) => ({
    ...plainFood, itemId: 100 + i, key: `food-${i}`, physicalKey: `food-${i}`,
  }));
  const options = optionsFor([slot], foods);
  const prepared = await prepare(options);
  const allowed = optionsFor([slot], foods.slice(0, 24));
  const allowedPrepared = await prepare(allowed);
  const selection = [high];
  const hint = sparseMipStart(options.slots, foods, prepared.model.slotVariables,
    prepared.model.foodVariables, selection, foods[0])!;
  const seed = { selection, food: foods[0], hint };
  const greedy = vi.spyOn(initialSolution, "greedyMipStart");
  const prepareSample = vi.spyOn(modelPreparation, "prepareExactMipModel");
  const price = vi.spyOn(pricing, "projectSingleGcdPrices");
  const checkActive = vi.fn();
  try {
    await expect(projectSingleGcdPricedIncumbent(options, prepared, undefined, checkActive)).resolves.toBeUndefined();
    await expect(projectSingleGcdPricedIncumbent(options, prepared, seed, checkActive)).resolves.toBeUndefined();
    expect(greedy).not.toHaveBeenCalled();
    expect(prepareSample).not.toHaveBeenCalled();
    expect(price).not.toHaveBeenCalled();
    expect(checkActive).not.toHaveBeenCalled();

    await projectSingleGcdPricedIncumbent(allowed, allowedPrepared, undefined, checkActive);
    expect(greedy).toHaveBeenCalledOnce();
    expect(prepareSample).toHaveBeenCalledOnce();
    expect(price).toHaveBeenCalledOnce();
    expect(checkActive).toHaveBeenCalled();
  } finally {
    greedy.mockRestore();
    prepareSample.mockRestore();
    price.mockRestore();
  }
});

test("wide fixed-GCD domains can project from an existing witness and preserve equal optima", async () => {
  const strong = equipment(1, { PDMG: 140, STR: 1_000, SKS: 10 });
  const tied = { ...strong, itemId: 2, key: "tie" };
  const weak = equipment(3, { PDMG: 75, STR: 500, SKS: 10 });
  const slot = [strong, tied, ...Array<EquipInfo>(15_999).fill(weak)];
  const options = optionsFor([slot], [plainFood], { constraints: { gcdChoices: [2.5] }, strategies: {} });
  const prepared = await prepare(options);
  const selection = [strong];
  const hint = sparseMipStart(options.slots, options.foods, prepared.model.slotVariables,
    prepared.model.foodVariables, selection, plainFood)!;
  expect(projectSingleGcdIncumbent(options, prepared, active)).toBeUndefined();
  const projection = projectSingleGcdIncumbent(options, prepared, active, { selection, food: plainFood, hint });
  expect(projection?.options.slots).toEqual([[strong, tied]]);
});

test("wide pricing keeps tied physical optima outside the high-main-stat seed sample", async () => {
  const high = equipment(1, { PDMG: 100, STR: 1_200 });
  const second = equipment(2, { PDMG: 105, STR: 1_100 });
  const winner = equipment(3, { PDMG: 140, STR: 1_000, DET: 120 });
  const tied = { ...winner, itemId: 4, key: "tied-winner" };
  const initial = equipment(5, { PDMG: 90, STR: 900 });
  const weak = equipment(6, { PDMG: 75, STR: 500 });
  const accessory = equipment(7, { STR: 500, SKS: 10, TEN: 40 });
  const distinct = [high, second, winner, tied, initial, weak];
  const slot = [...distinct, ...Array<EquipInfo>(15_994).fill(weak)];
  const options = optionsFor([slot, [accessory]], [plainFood, bonusFood]);
  const prepared = await prepare(options);
  const selection = [initial, accessory];
  const hint = sparseMipStart(options.slots, options.foods, prepared.model.slotVariables,
    prepared.model.foodVariables, selection, plainFood)!;
  const seed = { selection, food: plainFood, hint };
  const originals = exactValues({ ...options, slots: [distinct, [accessory]] });
  const best = originals.reduce((maximum, entry) => entry.value > maximum ? entry.value : maximum, 0n);
  const winners = originals.filter(entry => entry.value === best);
  expect(winners.map(({ selection: items, food }) => [items[0], food])).toEqual([
    [winner, bonusFood], [tied, bonusFood],
  ]);

  const prepareSpy = vi.spyOn(modelPreparation, "prepareExactMipModel");
  const priceSpy = vi.spyOn(pricing, "projectSingleGcdPrices");
  try {
    const disabled = { ...options, strategies: { ...options.strategies, singleJobCandidateProjection: "off" as const } };
    expect(await projectSingleGcdPricedIncumbent(disabled, prepared, seed, active)).toBeUndefined();
    expect(prepareSpy).not.toHaveBeenCalled();
    expect(priceSpy).not.toHaveBeenCalled();

    const projection = await projectSingleGcdPricedIncumbent(options, prepared, seed, active);
    expect(projection).toBeDefined();
    expect(prepareSpy).toHaveBeenCalledTimes(1);
    const sampled = prepareSpy.mock.calls[0]![0];
    expect(sampled.slots[0]).toEqual([high, second, initial]);
    expect(sampled.slots[0]).not.toContain(winner);
    expect(sampled.slots[0]).not.toContain(tied);
    expect(priceSpy).toHaveBeenCalledOnce();
    expect(priceSpy.mock.calls[0]![0]).toBe(options);
    expect(verifiedSingleGcdScore(options, prepared, projection!.start))
      .toBeGreaterThan(verifiedSingleGcdScore(options, prepared, seed)!);
    expect(projection!.options.slots[0]).toContain(winner);
    expect(projection!.options.slots[0]).toContain(tied);
    expect(projection!.options.foods).toContain(bonusFood);
    for (const { selection: items, food } of winners) {
      expect(projection!.options.slots.every((choices, i) => choices.includes(items[i]!))).toBe(true);
      expect(projection!.options.foods).toContain(food);
      const attributes = getAttributeVector(items, food, attributeIds, undefined, statIndexes);
      const axes = new Map([
        ["weapon", prepared.weaponAttribute], ["main", prepared.mainAttribute], ["det", prepared.detAttribute],
        ["ten", prepared.tenAttribute], ["crt", prepared.crtAttribute], ["dht", prepared.dhtAttribute],
        ["gcd", prepared.speedAttribute],
      ]);
      for (const group of prepared.groups) {
        const axis = axes.get(group.name)!;
        const factor = group.classes.find(entry => entry.min <= attributes[axis]! && attributes[axis]! <= entry.max);
        expect(factor).toBeDefined();
        expect(projection!.factorValues.get(group.name)).toContain(factor!.value);
      }
    }
    const survivors = exactValues({ ...projection!.options,
      slots: [distinct.filter(item => projection!.options.slots[0]!.includes(item)), [accessory]] });
    expect(survivors.reduce((maximum, entry) => entry.value > maximum ? entry.value : maximum, 0n)).toBe(best);

    priceSpy.mockClear();
    let checkpoints = 0;
    const cancelled = Object.assign(new Error("cancelled while scanning the wide seed domain"), { name: "AbortError" });
    await expect(projectSingleGcdPricedIncumbent(options, prepared, seed, () => {
      if (++checkpoints === 3) throw cancelled;
    })).rejects.toBe(cancelled);
    expect(priceSpy).not.toHaveBeenCalled();
  } finally {
    prepareSpy.mockRestore();
    priceSpy.mockRestore();
  }
});

test("the standalone search reprices a reduced wide domain and matches projection off", async () => {
  const winner = equipment(1, { PDMG: 140, STR: 1_000, DET: 120 });
  const tied = { ...winner, itemId: 2, key: "tie" };
  const weak = equipment(3, { PDMG: 75, STR: 500 });
  const accessory = equipment(4, { STR: 500, SKS: 10, TEN: 40 });
  const slot = [winner, tied, ...Array<EquipInfo>(15_998).fill(weak)];
  const createOptions = (mode: "on" | "off") => optionsFor([slot, [accessory]], [plainFood, bonusFood], {
    constraints: { gcdChoices: [2.5] }, maxSearchMs: 20_000,
    strategies: {
      singleJobCandidateProjection: mode, singleJobIntegerEnumeration: "on", candidateUpperBound: "off",
      speedFoodProjection: "off", foodProductBound: "off", factorReachability: "off", feasibleSeeds: "off",
    },
  });
  const enabled = createOptions("on");
  const originals = exactValues({ ...enabled, slots: [[winner, tied, weak], [accessory]] });
  const best = originals.reduce((maximum, entry) => entry.value > maximum ? entry.value : maximum, 0n);
  const price = vi.spyOn(incumbent, "projectSingleGcdPricedIncumbent");
  try {
    const result = await findBestLoadoutExactMip(enabled, true);
    expect(result).toBeDefined();
    expect(price).toHaveBeenCalledTimes(2);
    expect(price.mock.calls[0]![0].slots.reduce((sum, choices) => sum + choices.length, 0)).toBe(16_001);
    const first = await price.mock.results[0]!.value;
    expect(first).toBeDefined();
    expect(price.mock.calls[1]![0].slots.reduce((sum, choices) => sum + choices.length, 0)).toBeLessThanOrEqual(16_000);
    expect(result!.statistics.singleGcdEnumeration?.transitions).toBeGreaterThan(0);
    expect(enabled.slots.every((choices, i) => choices.includes(result!.selection[i]!))).toBe(true);
    expect(enabled.foods).toContain(result!.food);
    const enabledAttributes = getAttributeVector(result!.selection, result!.food, attributeIds, undefined, statIndexes);
    expect(enabledAttributes[speedIndex]).toBe(10);
    expect(enabledAttributes[tenacityIndex]).toBeGreaterThanOrEqual(40);
    expect(exactProduct(factors(enabledAttributes)!)).toBe(best);

    price.mockClear();
    const disabled = await findBestLoadoutExactMip(createOptions("off"), true);
    expect(disabled).toBeDefined();
    expect(price).not.toHaveBeenCalled();
    expect(disabled!.statistics.variables).toBeGreaterThan(16_000);
    expect(enabled.slots.every((choices, i) => choices.includes(disabled!.selection[i]!))).toBe(true);
    expect(enabled.foods).toContain(disabled!.food);
    const disabledAttributes = getAttributeVector(disabled!.selection, disabled!.food, attributeIds, undefined, statIndexes);
    expect(disabledAttributes[speedIndex]).toBe(10);
    expect(disabledAttributes[tenacityIndex]).toBeGreaterThanOrEqual(40);
    expect(exactProduct(factors(disabledAttributes)!)).toBe(best);
  } finally {
    price.mockRestore();
  }
}, 30_000);

test.each([
  { objective: "damage" as const, tiers: [2.5, 2.44], winner: 1 },
  { objective: "dps" as const, tiers: [2.5, 2.44], winner: 2 },
  { objective: "dps" as const, tiers: undefined, winner: 3 },
])("the complete variable-GCD proof selects the physical $objective winner with $tiers", async ({ objective, tiers, winner }) => {
  const speedRange = (gcd: number) => equippedSpeedRangeForGcd("WAR", 100, gcd, 0);
  const gear = [
    equipment(1, { PDMG: 140, STR: 1500, DET: 80 }),
    equipment(2, { PDMG: 140, STR: 1500, SKS: speedRange(2.44)!.min }),
    equipment(3, { PDMG: 140, STR: 1900, SKS: speedRange(2.47)!.min }),
  ];
  const options = optionsFor([gear], [plainFood], { objective, constraints: { gcdChoices: tiers }, gcdToSpeedRange: speedRange });
  const plan = await prepare(options);
  const selection = [gear[0]!];
  const hint = sparseMipStart(options.slots, options.foods, plan.model.slotVariables, plan.model.foodVariables, selection, plainFood)!;
  const seed = { selection, food: plainFood, hint };
  const result = await proveSingleGcdSelection(options, plan, seed, active, true);
  expect(result?.start.selection[0]?.itemId).toBe(winner);
});

test("highest tenacity and automatic small models keep the full proof domain", async () => {
  const first = equipment(1, { PDMG: 140, STR: 1_000, SKS: 10, TEN: 40 });
  const weak = equipment(2, { PDMG: 75, STR: 500, SKS: 10, TEN: 80 });
  const checkActive = vi.fn();
  const lexicographic = optionsFor([[first, weak]], [plainFood], {
    constraints: { gcdChoices: [2.50], maxToughnessMode: true },
  });
  expect(projectSingleGcdIncumbent(lexicographic, await prepare(lexicographic), checkActive)).toBeUndefined();
  const automatic = optionsFor([[first, weak]], [plainFood], { strategies: {} });
  expect(projectSingleGcdIncumbent(automatic, await prepare(automatic), checkActive)).toBeUndefined();
  expect(checkActive).not.toHaveBeenCalled();
});

test("automatic projection can retain every gear candidate when the certified food domain shrinks", async () => {
  const slot = Array.from({ length: 512 }, (_, i) =>
    equipment(1 + i, { PDMG: 140, STR: 1_000, SKS: 10, TEN: 40, DET: 120 }));
  const foods = [plainFood, { ...plainFood, itemId: 102, key: "other-plain" }, bonusFood];
  const options = optionsFor([slot], foods, { strategies: {} });
  const projected = projectSingleGcdIncumbent(options, await prepare(options), active);
  expect(projected?.options.slots[0]).toEqual(slot);
  expect(projected?.options.foods).toEqual([bonusFood]);
});

test("an individually reachable speed and tenacity do not supply a legal common witness", async () => {
  const tooSlow = equipment(1, { PDMG: 140, STR: 1_000, SKS: 0, TEN: 40 });
  const tooFragile = equipment(2, { PDMG: 140, STR: 1_000, SKS: 10 });
  const options = optionsFor([[tooSlow, tooFragile]], [plainFood]);
  const plan = await prepare(options);
  expect(exactValues(options)).toHaveLength(0);
  expect(projectSingleGcdIncumbent(options, plan, active)).toBeUndefined();
});

test("the seed search propagates cancellation instead of returning a reduced domain", async () => {
  const first = equipment(1, { PDMG: 140, STR: 1_000, SKS: 10, TEN: 40 });
  const options = optionsFor([[first]], [plainFood]);
  const plan = await prepare(options);
  const cancelled = Object.assign(new Error("cancelled"), { name: "AbortError" });
  expect(() => projectSingleGcdIncumbent(options, plan, () => { throw cancelled; })).toThrow(cancelled);
});

test("checks the overall deadline after publishing the incumbent domain and before rebuilding it", async () => {
  const strong = equipment(1, { PDMG: 140, STR: 1_000, SKS: 10, TEN: 40, DET: 120 });
  const weak = equipment(2, { PDMG: 75, STR: 500, SKS: 10, TEN: 40 });
  const options = optionsFor([[strong, weak]], [plainFood, bonusFood]);
  let expired = false;
  options.onSolverProgress = event => { expired ||= event.model.endsWith("single_gcd_incumbent"); };
  const plan = await prepare(options);
  vi.stubEnv("FFXIV_PROFILE_TIMING", "1");
  try {
    expect(() => projectSingleGcdIncumbent(options, plan, () => {
      if (expired) throw new Error("deadline");
    })).toThrow("deadline");
  } finally {
    vi.unstubAllEnvs();
  }
});
