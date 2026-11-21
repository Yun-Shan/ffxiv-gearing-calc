import { describe, expect, it } from "vitest";
import {
  hasCanonicalEvaluatorCandidateUpperBound,
  markCanonicalEvaluatorCandidateUpperBound,
} from "../exact-mip-candidate-upper-bound.ts";
import { getAttributeVector } from "./attributes.ts";
import type { ExactMipOptions } from "./types.ts";
import type { EquipInfo, FoodInfo } from "../types.ts";
import { buildLinearAttributeModel } from "./attribute-model.ts";
import { projectSingleGcdDomain as projectDomain } from "./single-gcd-domain.ts";

function projectSingleGcdDomain(options: ExactMipOptions) {
  const model = buildLinearAttributeModel(options);
  return model === undefined ? undefined : projectDomain(options, model);
}

it("checks the caller's overall deadline while accumulating speed support", () => {
  const options = request([[gear(1, 0), gear(2, 10)]], [food(3)], 0, 12);
  const model = buildLinearAttributeModel(options)!;
  let checks = 0;
  const stop = new Error("deadline");
  expect(() => projectDomain(options, model, () => { if (++checks === 3) throw stop; })).toThrow(stop);
  expect(checks).toBe(3);
});

const speedId = 181;

function gear(itemId: number, speed: number, allocationLimit?: number): EquipInfo {
  return {
    itemId, itemLevel: 750, key: String(itemId), PDMG: 0, MDMG: 0, DLY: 0,
    baseParams: [{ baseParamId: speedId, value: speed }],
    ...(allocationLimit === undefined ? {} : {
      resistanceWeaponAdjust: {
        stats: ["SKS", "CRT"], maxEachStat: 8, maxTotalStats: allocationLimit,
        statMaximums: { SKS: 4 },
      },
    }),
  };
}

function food(itemId: number, percentage = 0, maxValue = 0): FoodInfo {
  return {
    itemId, itemLevel: 750, key: String(itemId),
    baseParams: percentage === 0 ? [] : [{
      baseParamId: speedId, baseValue: 6, multiplier: 1 + percentage / 100, maxValue,
    }],
  };
}

function request(
  slots: ExactMipOptions["slots"],
  foods: ExactMipOptions["foods"],
  min: number,
  max: number,
  extra: Partial<ExactMipOptions> = {},
): ExactMipOptions {
  return markCanonicalEvaluatorCandidateUpperBound<ExactMipOptions>({
    job: "WAR", jobLevel: 100, objective: "damage", clanIndex: 0,
    attributeIds: [speedId, 188], statIndexes: new Map([["SKS", 0], ["CRT", 1]]),
    constraints: { gcdChoices: [2.49] }, speedAttributeId: speedId,
    gcdToSpeedRange: () => ({ min, max }), evaluationFunction: () => ({ damage: 1, gcd: 2.49 }),
    slots, foods, ...extra,
  });
}

describe("single-GCD domain support", () => {
  it("matches exhaustive slot and food support, including speed holes and variable weapon allocations", () => {
    const originalSlots = [
      [gear(1, 4), gear(2, 7, 3), gear(3, 18)],
      [gear(4, 3), gear(5, 10), gear(6, 19)],
      [gear(7, 1), gear(8, 2), gear(9, 6)],
    ];
    const foods = [food(21), food(22, 10, 4), food(23, 20, 7)];
    for (let min = 0; min < 48; min++) {
      const max = min + min % 3;
      const options = request(originalSlots, foods, min, max);
      const expectedSlots = originalSlots.map(() => new Set<EquipInfo>());
      const expectedFoods = new Set<FoodInfo>();
      for (const first of originalSlots[0]!) {
        for (const second of originalSlots[1]!) {
          for (const third of originalSlots[2]!) {
            for (let speed = 0; speed <= (first.itemId === 2 ? 3 : 0); speed++) {
              const selection = [
                speed === 0 ? first : {
                  ...first, resistanceAllocation: [{ stat: "SKS", baseParamId: speedId, value: speed }] as const,
                },
                second,
                third,
              ];
              for (const currentFood of foods) {
                const [afterFood] = getAttributeVector(
                  selection, currentFood, options.attributeIds, undefined, options.statIndexes,
                );
                if (afterFood! < min || afterFood! > max) continue;
                [first, second, third].forEach((candidate, index) => expectedSlots[index]!.add(candidate));
                expectedFoods.add(currentFood);
              }
            }
          }
        }
      }
      const projected = projectSingleGcdDomain(options)!;
      if (expectedFoods.size === 0) {
        expect(projected.options).toBeNull();
      } else {
        expect(projected.options?.foods).toEqual(foods.filter((choice) => expectedFoods.has(choice)));
        expect(projected.options?.slots).toEqual(originalSlots.map((slot, index) =>
          slot.filter((candidate) => expectedSlots[index]!.has(candidate))));
        expect(hasCanonicalEvaluatorCandidateUpperBound(projected.options!)).toBe(true);
        expect(projected.options?.constraints).toBe(options.constraints);
      }
    }
  });

  it("retains the original ring identity and lets the complete model enforce uniqueness", () => {
    const first = { ...gear(1, 3), ringSlotIndex: 0, isUnique: true } as const;
    const second = { ...gear(1, 3), ringSlotIndex: 1, isUnique: true } as const;
    const other = { ...gear(2, 6), ringSlotIndex: 1, isUnique: true } as const;
    const options = request([[first], [second, other]], [food(3)], 6, 6);
    const projected = projectSingleGcdDomain(options)?.options;
    expect(projected?.slots[0]?.[0]).toBe(first);
    expect(projected?.slots[1]?.[0]).toBe(second);
  });

  it("returns the original options when every alternative has support", () => {
    const options = request([[gear(1, 3), gear(2, 5), gear(3, 3)]], [food(4)], 3, 5);
    expect(projectSingleGcdDomain(options)?.options).toBe(options);
  });

  it("uses the original path for disabled policy, unsupported inputs and capacity exhaustion", () => {
    const alternatives = [[gear(1, 0), gear(2, 80_000)]];
    const foods = [food(3)];
    expect(projectSingleGcdDomain(request(alternatives, foods, 0, 80_000))).toBeUndefined();
    expect(projectSingleGcdDomain(request(alternatives, foods, 0, 10, {
      constraints: { gcdChoices: [2.49, 2.50] },
    }))).toBeUndefined();
    expect(() => projectSingleGcdDomain(request([[gear(1, -1)]], foods, 0, 10))).toThrow();
  });

  it("preserves unsupported and empty search inputs at the model boundary", () => {
    const slots = [[gear(1, 3)]];
    const foods = [food(2)];
    expect(projectSingleGcdDomain(request(slots, [], 0, 10))).toBeUndefined();
    expect(projectSingleGcdDomain(request([[]], foods, 0, 10))).toBeUndefined();
    expect(projectSingleGcdDomain(request(slots, foods, -1, 10))).toBeUndefined();
    expect(projectSingleGcdDomain(request(slots, foods, 0, 10, { gcdToSpeedRange: () => undefined }))).toBeUndefined();
    expect(() => projectSingleGcdDomain(request(
      [[gear(1, Number.MAX_SAFE_INTEGER)], [gear(2, 10)]], foods, 0, 10,
    ))).toThrow();
  });

  it("retains candidates using the general per-stat fallback and validates non-speed weapon metadata", () => {
    const variable = gear(1, 1);
    variable.resistanceWeaponAdjust = { stats: ["SKS", "CRT"], maxEachStat: 8, maxTotalStats: 8 };
    const noSpeed = gear(2, 1);
    noSpeed.resistanceWeaponAdjust = { stats: ["CRT"], maxEachStat: 8, maxTotalStats: 8 };
    const foods = [food(4, 10, 1)];
    const options = request([[variable, noSpeed]], foods, 10, 10);
    expect(projectSingleGcdDomain(options)?.options?.slots[0]).toEqual([variable]);
    const invalid = request([[variable, noSpeed]], foods, 10, 10, { statIndexes: new Map([["SKS", 0]]) });
    expect(() => projectSingleGcdDomain(invalid)).toThrow();
  });

  it.each([
    { stats: ["SKS", "SKS"] as const, maxEachStat: 5, maxTotalStats: 5 },
    { stats: ["SKS"] as const, maxEachStat: -1, maxTotalStats: 5 },
    { stats: ["SKS"] as const, maxEachStat: 5, maxTotalStats: -1 },
    { stats: ["SKS"] as const, maxEachStat: 5, maxTotalStats: 5, statMaximums: { SKS: -1 } },
  ])("leaves invalid allocation metadata to the original model", (adjustment) => {
    const invalid = { ...gear(1, 0), resistanceWeaponAdjust: { ...adjustment, stats: [...adjustment.stats] } };
    expect(() => projectSingleGcdDomain(request([[invalid]], [food(2)], 0, 10))).toThrow();
  });

  it.each([1_450, 2_000])("falls back when dense forward or backward transitions exceed the work limit", (cap) => {
    const first = { ...gear(1, 0), resistanceWeaponAdjust: {
      stats: ["SKS" as const], maxEachStat: cap, maxTotalStats: cap,
    } };
    const second = { ...first, itemId: 2, key: "2" };
    const options = request([[first], [second]], [food(3)], 5, cap * 2);
    expect(projectSingleGcdDomain(options)).toBeUndefined();
  });

  it("propagates cancellation while projecting", () => {
    const options = request([[gear(1, 0)]], [food(2)], 0, 0, { isCancelled: () => true });
    expect(() => projectSingleGcdDomain(options)).toThrow(expect.objectContaining({ name: "AbortError" }));
  });

  it("does not hide duplicate rows even when no speed could reach the chosen tier", () => {
    const first = food(2, 10, 10);
    first.baseParams.push(first.baseParams[0]!);
    expect(() => projectSingleGcdDomain(request([[gear(1, 10)]], [first], 0, 0))).toThrow("重复");
  });

  it("validates exact floor and cap arithmetic over the original raw domain of a removed food", () => {
    const fast = gear(1, 50);
    fast.baseParams.push({ baseParamId: 188, value: 1_000 });
    const unsupported = food(2, 20, 10);
    unsupported.baseParams.push({
      baseParamId: 188, baseValue: 6, multiplier: 1.1 - 2e-10, maxValue: 1_000,
    });
    const options = request([[fast, gear(3, 0)]], [unsupported, food(4)], 0, 0);
    expect(() => projectSingleGcdDomain(options)).toThrow("取整不一致");
  });

  it("validates non-speed allocations on removed gear over their original legal range", () => {
    const relic = gear(1, 10);
    relic.resistanceWeaponAdjust = { stats: ["CRT"], maxEachStat: 1000, maxTotalStats: 1 };
    const selectedFood = food(3);
    selectedFood.baseParams.push({ baseParamId: 188, baseValue: 6, multiplier: 1.1 - 2e-10, maxValue: 1000 });
    const options = request([[relic, gear(2, 0)]], [selectedFood], 0, 0);
    expect(projectSingleGcdDomain(options)?.options?.slots[0]?.length).toBe(1);
    relic.resistanceWeaponAdjust.statMaximums = { CRT: -1 };
    expect(() => projectSingleGcdDomain(options)).toThrow("分配上限无效");
  });
});
