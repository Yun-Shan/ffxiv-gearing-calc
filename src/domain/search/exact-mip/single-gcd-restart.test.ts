import { expect, test, vi } from "vitest";
import type { Stat } from "../../types.ts";
import { createDamageGcdVectorEvaluator, equippedSpeedRangeForGcd } from "../equipped-effects.ts";
import type { EquipInfo, FoodInfo } from "../types.ts";
import { completeFeasibleMipStart, sparseMipStart } from "./initial-solution.ts";
import { prepareExactMipModel } from "./model-preparation.ts";
import { improveRestartedSingleGcdHint } from "./single-gcd-restart.ts";
import type { ExactMipOptions } from "./types.ts";

const stats = ["PDMG", "STR", "DET", "TEN", "CRT", "DHT", "SKS"] as const satisfies readonly Stat[];
const attributeIds = [1, 2, 3, 4, 5, 6, 7];
const statIndexes = new Map<Stat, number>(stats.map((stat, index) => [stat, index]));
const plain: FoodInfo = { itemId: 100, key: "plain", itemLevel: 795, baseParams: [] };
const speedFood: FoodInfo = {
  itemId: 101, key: "speed", itemLevel: 795,
  baseParams: [{ baseParamId: 7, multiplier: 1.2, maxValue: 1 }],
};

function gear(itemId: number, points: Partial<Record<Stat, number>>, ringSlotIndex?: 0 | 1): EquipInfo {
  return {
    itemId, itemLevel: 795, PDMG: points.PDMG ?? 0, MDMG: 0, DLY: 0,
    key: String(itemId), baseParams: stats.map((stat, index) => ({
      baseParamId: attributeIds[index]!, value: points[stat] ?? 0,
    })),
    ...(ringSlotIndex === undefined ? {} : { ringSlotIndex, isUnique: true }),
  };
}

function fixture(): { options: ExactMipOptions; initial: EquipInfo[]; improved: EquipInfo[] } {
  const weapon = gear(1, { PDMG: 90, STR: 1500 });
  const initial = [
    weapon, gear(2, { STR: 100, SKS: 4, TEN: 21 }, 0), gear(3, { STR: 100, SKS: 6, TEN: 21 }, 1),
  ];
  const improved = [
    weapon, gear(4, { STR: 100, SKS: 7, TEN: 20, DET: 200 }, 0),
    gear(5, { STR: 100, SKS: 2, TEN: 20, DET: 180 }, 1),
  ];
  return {
    initial,
    improved,
    options: {
      job: "WAR", jobLevel: 100, clanIndex: 0, attributeIds, statIndexes, objective: "dps",
      speedAttributeId: 7, toughnessAttributeId: 4,
      constraints: { gcdChoices: [2.5], toughMin: 40 }, gcdToSpeedRange: () => ({ min: 10, max: 10 }),
      evaluationFunction: createDamageGcdVectorEvaluator("WAR", 100, statIndexes),
      slots: [
        [weapon], [initial[1]!, improved[1]!], [
          initial[2]!, improved[2]!,
          gear(4, { STR: 100, SKS: 2, TEN: 20, DET: 220 }, 1),
          gear(6, { STR: 100, SKS: 2, DET: 280 }, 1),
          gear(7, { STR: 100, SKS: 3, TEN: 20, DET: 300 }, 1),
        ],
      ],
      foods: [plain, speedFood],
    },
  };
}

async function prepare(options: ExactMipOptions, selection: EquipInfo[]) {
  const prepared = (await prepareExactMipModel(options))!;
  const { model } = prepared;
  const hint = sparseMipStart(options.slots, options.foods, model.slotVariables, model.foodVariables, selection, plain)!;
  return { prepared, start: { selection, food: plain, hint } };
}

test("restarts can change food and slots together while keeping speed, tenacity and ring legality", async () => {
  const { options, initial, improved } = fixture();
  const { prepared, start } = await prepare(options, initial);
  const checkActive = vi.fn();
  expect(improveRestartedSingleGcdHint(options, prepared, start, checkActive, false)).toBe(start);
  expect(checkActive).not.toHaveBeenCalled();
  const next = improveRestartedSingleGcdHint(options, prepared, start, () => {}, true);
  expect(next).not.toBe(start);
  expect(next.food).toBe(plain);
  expect(next.selection).toEqual([improved[0], improved[1], options.slots[2]![4]]);
  // Without the stronger plain-food witness, an alternate food completes
  // the exact speed for the two new rings.
  const secondOptions = { ...options, slots: options.slots.map((slot, i) => i === 2 ? slot.slice(0, 4) : slot) };
  const second = await prepare(secondOptions, initial);
  const changedFood = improveRestartedSingleGcdHint(secondOptions, second.prepared, second.start, () => {}, true);
  expect(changedFood.food).toBe(speedFood);
  expect(changedFood.selection).toEqual(improved);
  const { model, groups, factorEvaluator, mainAttribute, detAttribute, tenAttribute, crtAttribute, dhtAttribute,
    speedAttribute } = second.prepared;
  const validated = completeFeasibleMipStart(secondOptions, model, groups, factorEvaluator, changedFood, {
    main: mainAttribute, det: detAttribute, ten: tenAttribute, crt: crtAttribute, dht: dhtAttribute, gcd: speedAttribute,
  });
  expect(validated).not.toBe(changedFood.hint);
  expect(validated.size).toBe(model.bounds.length);
  expect(validated.get(model.finalVariables[speedAttribute]!)).toBe(10);
  expect(validated.get(model.finalVariables[tenAttribute!]!)).toBe(40);
  expect(second.start.selection).toEqual(initial);
});

test("refuses a stronger guide score when all perturbed loadouts violate a hard restriction", async () => {
  const { options, initial } = fixture();
  options.slots = [options.slots[0]!, options.slots[1]!, [initial[2]!, ...options.slots[2]!.slice(2, 4)]];
  const { prepared, start } = await prepare(options, initial);
  expect(improveRestartedSingleGcdHint(options, prepared, start, () => {}, true)).toBe(start);
});

test("reuses lookup entries for matching food effects while distinguishing every food parameter", async () => {
  const { options, initial, improved } = fixture();
  options.slots = options.slots.map((slot, index) => index === 2 ? slot.slice(0, 4) : slot);
  const parameter = { baseParamId: 7, multiplier: 1.05, maxValue: 1, baseValue: 11 };
  const speedFoods = [
    { ...parameter, multiplier: 1.04 }, { ...parameter, maxValue: 0 }, { ...parameter, baseValue: 0 }, parameter,
  ].map((effect, index) => ({ ...speedFood, itemId: 110 + index, key: `speed-${index}`, baseParams: [effect] }));
  options.foods = [plain, { ...plain, itemId: 109, key: "other-plain" }, ...speedFoods];
  const { prepared, start } = await prepare(options, initial);
  // The unique tables fit within 5,000 entries while duplicating them per food exceeds the cap.
  expect(improveRestartedSingleGcdHint(options, prepared, start, () => {}, true, false, 4_500)).toBe(start);
  const next = improveRestartedSingleGcdHint(options, prepared, start, () => {}, true, false, 5_000);
  expect(next.selection).toEqual(improved);
  expect(next.food).toBe(speedFoods.at(-1));
  expect(next.hint.get(prepared.model.foodVariables.at(-1)!)).toBe(1);
});

test("restarts depend on the input and propagate search interruption", async () => {
  const { options, initial } = fixture();
  const { prepared, start } = await prepare(options, initial);
  const begin = improveRestartedSingleGcdHint(options, prepared, start, () => {}, true);
  const clock = vi.spyOn(performance, "now").mockImplementation(() => { throw new Error("clock read"); });
  try {
    expect(improveRestartedSingleGcdHint(options, prepared, start, () => {}, true)).toEqual(begin);
  } finally {
    clock.mockRestore();
  }
  const cancelled = new Error("cancelled");
  let visits = 0;
  expect(() => improveRestartedSingleGcdHint(options, prepared, start, () => {
    if (++visits === 40) throw cancelled;
  }, true)).toThrow(cancelled);
});

test("keeps the seed when the lookup exceeds its memory bound or highest tenacity is requested", async () => {
  const { options, initial } = fixture();
  const { prepared, start } = await prepare(options, initial);
  const oversized = { ...prepared, model: {
    ...prepared.model,
    fixedEquipmentAttributes: [[Array(7).fill(500_000)], ...prepared.model.fixedEquipmentAttributes.slice(1)],
  } };
  expect(improveRestartedSingleGcdHint(options, oversized, start, () => {}, true)).toBe(start);
  const missingClasses = { ...prepared, groups: prepared.groups.map(group =>
    group.name === "det" ? { ...group, classes: [] } : group) };
  expect(improveRestartedSingleGcdHint(options, missingClasses, start, () => {}, true)).toBe(start);
  expect(improveRestartedSingleGcdHint({
    ...options, constraints: { gcdChoices: [2.5], maxToughnessMode: true },
  }, prepared, start, () => {}, true)).toBe(start);
});

test.each([
  { mode: "multiple GCDs", itemId: 4, changesFood: true },
  { mode: "speed cap", itemId: 3, changesFood: false },
  { mode: "unrestricted", itemId: 5, changesFood: false },
])("restarts with $mode and a constant zero-coordinate tenacity factor", async ({ mode, itemId, changesFood }) => {
  const indexes = new Map(statIndexes);
  indexes.delete("TEN");
  const gcdToSpeedRange = (gcd: number) => equippedSpeedRangeForGcd("DRG", 100, gcd);
  const slow = gcdToSpeedRange(2.5)!;
  const gap = gcdToSpeedRange(2.49)!;
  const fast = gcdToSpeedRange(2.47)!;
  const gapSpeed = Math.floor((gap.min + gap.max) / 2);
  const weapon = gear(1, { PDMG: 90, STR: 1500 });
  const ordinary = gear(2, { SKS: slow.min });
  const options: ExactMipOptions = {
    job: "DRG", jobLevel: 100, clanIndex: 0, attributeIds, statIndexes: indexes, objective: "dps",
    speedAttributeId: 7, gcdToSpeedRange,
    constraints: mode === "multiple GCDs" ? { gcdChoices: [2.47, 5, 2.5, 4], speedMax: fast.min }
      : mode === "speed cap" ? { speedMax: fast.min } : undefined,
    evaluationFunction: createDamageGcdVectorEvaluator("DRG", 100, indexes),
    slots: [[weapon], [ordinary, gear(3, { SKS: gapSpeed, DET: 1_200 }), gear(4, { SKS: fast.min - 1, DET: 600 }),
      gear(5, { SKS: fast.max + 1, DET: 1_500 })]],
    foods: [plain, speedFood],
  };
  const { prepared, start } = await prepare(options, [weapon, ordinary]);
  expect(prepared.tenAttribute).toBeUndefined();
  expect(improveRestartedSingleGcdHint(options, prepared, start, () => {}, true)).toBe(start);
  const next = improveRestartedSingleGcdHint(options, prepared, start, () => {}, true, true);
  expect(next.selection[1]?.itemId).toBe(itemId);
  expect(next.food).toBe(changesFood ? speedFood : plain);
  const { model, groups, factorEvaluator, mainAttribute, detAttribute, tenAttribute, crtAttribute, dhtAttribute,
    speedAttribute } = prepared;
  const validated = completeFeasibleMipStart(options, model, groups, factorEvaluator, next, {
    main: mainAttribute, det: detAttribute, ten: tenAttribute, crt: crtAttribute, dht: dhtAttribute, gcd: speedAttribute,
  });
  expect(validated.size).toBe(model.bounds.length);
});
