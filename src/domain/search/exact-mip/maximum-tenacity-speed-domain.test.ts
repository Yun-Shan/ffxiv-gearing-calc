import { expect, test } from "vitest";
import type { EquipInfo, FoodInfo } from "../types.ts";
import { buildLinearAttributeModel } from "./attribute-model.ts";
import { projectMaximumTenacityDomain } from "./maximum-tenacity-domain.ts";
import { projectMaximumTenacitySpeedDomain } from "./maximum-tenacity-speed-domain.ts";
import type { ExactMipOptions } from "./types.ts";

const tenacityId = 22;
const speedId = 45;
const attributeIds = [tenacityId, speedId];
const gear = (itemId: number, tenacity: number, speed: number): EquipInfo => ({
  itemId, itemLevel: 750, key: String(itemId), PDMG: 0, MDMG: 0, DLY: 0,
  baseParams: [{ baseParamId: tenacityId, value: tenacity }, { baseParamId: speedId, value: speed }],
});
const food = (itemId: number, baseParams: FoodInfo["baseParams"] = []): FoodInfo => ({
  itemId, itemLevel: 750, key: String(itemId), baseParams,
});

function options(
  slots: ExactMipOptions["slots"], constraints: ExactMipOptions["constraints"], foods: FoodInfo[] = [],
): ExactMipOptions {
  return {
    job: "WAR", jobLevel: 100, objective: "damage", clanIndex: 0,
    attributeIds, statIndexes: new Map([["TEN", 0], ["SKS", 1]]),
    speedAttributeId: speedId, toughnessAttributeId: tenacityId, slots, foods, constraints,
    evaluationFunction: () => ({ damage: 1, gcd: 2.5 }),
  };
}

test("retains every feasible witness at or above a tenacity floor across food and separated speed intervals", () => {
  const weapon = {
    ...gear(1, 4, 2),
    resistanceWeaponAdjust: {
      stats: ["TEN", "SKS"], maxEachStat: 6, maxTotalStats: 7, statMaximums: { TEN: 5 },
    },
  } satisfies EquipInfo;
  const rings = (ringSlotIndex: 0 | 1) => [
    { ...gear(10, 8, 2), ringSlotIndex, isUnique: true },
    { ...gear(11, 2, 6), ringSlotIndex, isUnique: false },
    { ...gear(12, 3, 0), ringSlotIndex, isUnique: true },
  ];
  const lhs = rings(0);
  const rhs = rings(1);
  const alternate = gear(2, 1, 8);
  const foods = [
    food(20),
    food(21, [{ baseParamId: tenacityId, baseValue: 9, multiplier: 1.2, maxValue: 4 }]),
    food(22, [{ baseParamId: speedId, baseValue: 5, multiplier: 1.25, maxValue: 6 }]),
  ];
  const ranges = [{ min: 6, max: 9 }, { min: 15, max: 18 }];
  const request = options([[weapon, alternate], lhs, rhs], {
    maxToughnessMode: true, speedMin: 7, speedMax: 17, gcdChoices: [2.4, 2.5],
  }, foods);
  request.gcdToSpeedRange = gcd => ranges[gcd === 2.4 ? 0 : 1];
  const model = buildLinearAttributeModel(request)!;
  const witnesses: { first: EquipInfo; left: EquipInfo; right: EquipInfo; food: FoodInfo; tenacity: number }[] = [];
  for (const first of [weapon, alternate]) for (const [leftIndex, left] of lhs.entries()) {
    for (const right of rhs.slice(leftIndex)) {
      if (left.itemId === right.itemId && left.isUnique) continue;
      for (let t = 0; t <= (first === weapon ? 5 : 0); t++) for (let s = 0; s <= (first === weapon ? 6 : 0); s++) {
        if (s + t > 7) continue;
        const rawSpeed = first.baseParams[1]!.value + left.baseParams[1]!.value + right.baseParams[1]!.value + s;
        const rawTenacity = first.baseParams[0]!.value + left.baseParams[0]!.value + right.baseParams[0]!.value + t;
        for (const currentFood of foods) {
          const speed = rawSpeed + (currentFood.itemId === 22 ? Math.min(6, Math.floor((rawSpeed + 5) / 4)) : 0);
          if (speed < 7 || speed > 17 || !ranges.some(range => speed >= range.min && speed <= range.max)) continue;
          const tenacity = rawTenacity + (currentFood.itemId === 21 ? Math.min(4, Math.floor((rawTenacity + 9) / 5)) : 0);
          witnesses.push({ first, left, right, food: currentFood, tenacity });
        }
      }
    }
  }
  expect(witnesses.length).toBeGreaterThan(100);
  const maximum = Math.max(...witnesses.map(witness => witness.tenacity));
  for (let floor = 0; floor <= maximum; floor++) {
    const projected = projectMaximumTenacitySpeedDomain(request, model, floor, () => {});
    expect(projected).toBeDefined();
    for (const witness of witnesses) {
      if (witness.tenacity < floor) continue;
      expect(projected!.slots[0]).toContain(witness.first);
      expect(projected!.slots[1]).toContain(witness.left);
      expect(projected!.slots[2]).toContain(witness.right);
      expect(projected!.foods).toContain(witness.food);
    }
  }
});

test("an upper speed bound excludes an excessive-speed candidate and retains tied witnesses without food", () => {
  const tied = [gear(2, 10, 0), gear(3, 10, 0)];
  const fixed = gear(4, 20, 0);
  const request = options([[gear(1, 100, 100), ...tied], [fixed]], { speedMax: 0 });
  const model = buildLinearAttributeModel(request)!;
  expect(projectMaximumTenacitySpeedDomain(request, model, 30, () => {})).toEqual({ slots: [tied, [fixed]], foods: [] });
  expect(projectMaximumTenacitySpeedDomain(request, model, 31, () => {})).toBeUndefined();
});

test("uses a speed lower bound when the tenacity-only pass leaves a wide domain", () => {
  const slow = Array.from({ length: 512 }, (_, index) => gear(index + 100, 101, 0));
  const fast = gear(2, 10, 20);
  const fixed = gear(3, 100, 0);
  const request = options([[...slow, fast], [fixed]], { speedMin: 20 });
  const model = buildLinearAttributeModel(request)!;
  expect(projectMaximumTenacityDomain(request, model, 110)).toEqual({ slots: [[fast], [fixed]], foods: [] });
});

test("forced projection also checks speed on a small domain", () => {
  const slow = gear(1, 101, 0), fast = gear(2, 10, 20), fixed = gear(3, 100, 0);
  const request = options([[slow, fast], [fixed]], { speedMin: 20 });
  const model = buildLinearAttributeModel(request)!;
  expect(projectMaximumTenacityDomain(request, model, 110)?.slots).toEqual(request.slots);
  const forced = { ...request, strategies: { singleJobCandidateProjection: "on" as const } };
  expect(projectMaximumTenacityDomain(forced, model, 110)?.slots).toEqual([[fast], [fixed]]);
});

test("preserves the original projection if the speed branch cap is exceeded", () => {
  const items = Array.from({ length: 512 }, (_, index) => gear(index + 100, 100, index));
  const eligible = items.slice(1);
  items[0]!.baseParams[0]!.value = 0;
  const foods = Array.from({ length: 65 }, (_, index) => food(index + 1));
  const request = options([items], { speedMin: 20 }, foods);
  const model = buildLinearAttributeModel(request)!;
  expect(projectMaximumTenacitySpeedDomain(request, model, 100, () => {})).toBeUndefined();
  expect(projectMaximumTenacityDomain(request, model, 100)).toEqual({ slots: [eligible], foods });
});

test("aborts incomplete or unsafe support scans and propagates cancellation", () => {
  const request = options([[gear(1, 100, 0), gear(2, 10, 20)]], { speedMin: 20 });
  const model = buildLinearAttributeModel(request)!;
  expect(projectMaximumTenacitySpeedDomain(request, model, 10, () => {}, 4)).toBeUndefined();
  const unsafe = { ...model, rawMaximums: [100, Number.MAX_SAFE_INTEGER] };
  expect(projectMaximumTenacitySpeedDomain(request, unsafe, 10, () => {})).toBeUndefined();
  const stop = new Error("cancelled");
  let checks = 0;
  expect(() => projectMaximumTenacitySpeedDomain(request, model, 10, () => {
    if (++checks === 8) throw stop;
  })).toThrow(stop);
});
