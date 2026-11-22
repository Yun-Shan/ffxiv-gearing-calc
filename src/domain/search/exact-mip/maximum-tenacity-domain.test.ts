import { describe, expect, it } from "vitest";
import { hasCanonicalEvaluatorCandidateUpperBound, markCanonicalEvaluatorCandidateUpperBound } from "../exact-mip-candidate-upper-bound.ts";
import type { EquipInfo, FoodInfo } from "../types.ts";
import { buildLinearAttributeModel } from "./attribute-model.ts";
import { getAttributeVector } from "./attributes.ts";
import { projectMaximumTenacityDomain } from "./maximum-tenacity-domain.ts";
import type { ExactMipOptions } from "./types.ts";

const toughnessId = 181;

function gear(itemId: number, toughness: number, allocationLimit?: number): EquipInfo {
  return {
    itemId, itemLevel: 750, key: String(itemId), PDMG: 0, MDMG: 0, DLY: 0,
    baseParams: [{ baseParamId: toughnessId, value: toughness }],
    ...(allocationLimit === undefined ? {} : {
      resistanceWeaponAdjust: {
        stats: ["TEN", "CRT"], maxEachStat: 8, maxTotalStats: allocationLimit,
        statMaximums: { TEN: 4 },
      },
    }),
  };
}

function food(itemId: number, percentage = 0, maxValue = 0): FoodInfo {
  return {
    itemId, itemLevel: 750, key: String(itemId),
    baseParams: percentage === 0 ? [] : [{
      baseParamId: toughnessId, baseValue: 6, multiplier: 1 + percentage / 100, maxValue,
    }],
  };
}

function request(slots: ExactMipOptions["slots"], foods: ExactMipOptions["foods"]): ExactMipOptions {
  return markCanonicalEvaluatorCandidateUpperBound({
    job: "WAR", jobLevel: 100, objective: "damage", clanIndex: 0,
    attributeIds: [toughnessId, 188], statIndexes: new Map([["TEN", 0], ["CRT", 1]]),
    constraints: { maxToughnessMode: true }, toughnessAttributeId: toughnessId,
    evaluationFunction: () => ({ damage: 1, gcd: 2.5 }),
    slots, foods,
  });
}

describe("maximum-tenacity domain projection", () => {
  it("retains every attainable witness for each threshold in a small exhaustive domain", () => {
    const slots = [
      [gear(1, 4), gear(2, 7, 3), gear(3, 18)],
      [gear(4, 3), gear(5, 10), gear(6, 19)],
      [gear(7, 1), gear(8, 2), gear(9, 6)],
    ];
    const foods = [food(21), food(22, 10, 4), food(23, 20, 7)];
    const options = request(slots, foods);
    const model = buildLinearAttributeModel(options)!;
    for (let maximum = 0; maximum < 55; maximum++) {
      const supportedSlots = slots.map(() => new Set<EquipInfo>());
      const supportedFoods = new Set<FoodInfo>();
      for (const first of slots[0]!) for (const second of slots[1]!) for (const third of slots[2]!) {
        for (let amount = 0; amount <= (first.itemId === 2 ? 3 : 0); amount++) {
          const selected = amount === 0 ? first : {
            ...first, resistanceAllocation: [{ stat: "TEN", baseParamId: toughnessId, value: amount }] as const,
          };
          for (const currentFood of foods) {
            const [value] = getAttributeVector([selected, second, third], currentFood,
              options.attributeIds, undefined, options.statIndexes);
            if (value! < maximum) continue;
            [first, second, third].forEach((candidate, index) => supportedSlots[index]!.add(candidate));
            supportedFoods.add(currentFood);
          }
        }
      }
      const projected = projectMaximumTenacityDomain(options, model, maximum);
      if (supportedFoods.size === 0) continue;
      expect(projected).toBeDefined();
      for (const [index, supported] of supportedSlots.entries()) {
        for (const candidate of supported) expect(projected!.slots[index]).toContain(candidate);
      }
      for (const currentFood of supportedFoods) expect(projected!.foods).toContain(currentFood);
    }
    expect(hasCanonicalEvaluatorCandidateUpperBound(options)).toBe(true);
  });

  it("filters unsupported foods and candidates, retaining equality and no-food cases", () => {
    const slots = [[gear(1, 4), gear(2, 10)], [gear(3, 5), gear(4, 8)]];
    const foods = [food(5), food(6, 20, 8)];
    const options = request(slots, foods);
    const projected = projectMaximumTenacityDomain(options, buildLinearAttributeModel(options)!, 22)!;
    expect(projected.foods).toEqual([foods[1]]);
    expect(projected.slots).toEqual([[slots[0]![1]], [slots[1]![1]]]);

    const withoutFood = request(slots, []);
    const noFoodProjection = projectMaximumTenacityDomain(withoutFood, buildLinearAttributeModel(withoutFood)!, 18)!;
    expect(noFoodProjection.foods).toEqual([]);
    expect(noFoodProjection.slots).toEqual([[slots[0]![1]], [slots[1]![1]]]);
  });

  it("keeps ring uniqueness in the original model and retains the per-stat weapon upper bound", () => {
    const first = { ...gear(1, 5, 3), ringSlotIndex: 0, isUnique: true } as const;
    const duplicate = { ...gear(1, 5), ringSlotIndex: 1, isUnique: true } as const;
    const other = { ...gear(2, 8), ringSlotIndex: 1, isUnique: true } as const;
    const options = request([[first], [duplicate, other]], []);
    const projected = projectMaximumTenacityDomain(options, buildLinearAttributeModel(options)!, 13)!;
    expect(projected.slots).toEqual([[first], [duplicate, other]]);
  });

  it("falls back on unsupported bounds and propagates cancellation", () => {
    const options = request([[gear(1, 4), gear(2, 10)]], [food(3)]);
    const model = buildLinearAttributeModel(options)!;
    expect(projectMaximumTenacityDomain(options, model, 11)).toBeUndefined();
    expect(projectMaximumTenacityDomain({ ...options, toughnessAttributeId: undefined }, model, 10)).toBeUndefined();
    expect(projectMaximumTenacityDomain(options, model, Number.NaN)).toBeUndefined();
    const stop = new Error("cancelled");
    expect(() => projectMaximumTenacityDomain(options, model, 10, () => { throw stop; })).toThrow(stop);
  });
});
