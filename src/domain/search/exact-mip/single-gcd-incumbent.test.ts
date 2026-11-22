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
import { completeFeasibleMipStart, sparseMipStart } from "./initial-solution.ts";
import { prepareExactMipModel } from "./model-preparation.ts";
import { improveSingleGcdHint } from "./single-gcd-hint.ts";
import { projectSingleGcdIncumbent, projectSingleGcdPricedIncumbent } from "./single-gcd-incumbent.ts";
import { certifiedSingleGcdModel, proveSingleGcdSelection } from "./single-gcd-price-proof.ts";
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
