import { expect, test } from "vitest";
import type { EquipInfo } from "../types.ts";
import { buildLinearAttributeModel } from "./attribute-model.ts";
import { pruneCoveredAllocations } from "./allocation-dominance.ts";
import type { ExactMipOptions } from "./types.ts";

function choice(id: number, det: number, crt: number, cap: number, budget: number): EquipInfo {
  return {
    itemId: id, itemLevel: 500, key: String(id), PDMG: 0, MDMG: 0, DLY: 0,
    baseParams: [{ baseParamId: 1, value: det }, { baseParamId: 2, value: crt }],
    ...(cap === 0 ? {} : { resistanceWeaponAdjust: { stats: ["DET", "CRT"], maxEachStat: cap, maxTotalStats: budget } }),
  };
}
function modelFor(slots: readonly (readonly EquipInfo[])[]) {
  const options: ExactMipOptions = {
    job: "WAR", jobLevel: 100, clanIndex: 0, slots, foods: [], attributeIds: [1, 2],
    statIndexes: new Map([["DET", 0], ["CRT", 1]]), objective: "damage", evaluationFunction: () => undefined,
  };
  return buildLinearAttributeModel(options)!;
}

function vectors(slot: readonly EquipInfo[]) {
  const result = new Set<string>();
  for (const item of slot) {
    const cap = item.resistanceWeaponAdjust?.maxEachStat ?? 0, budget = item.resistanceWeaponAdjust?.maxTotalStats ?? 0;
    for (let det = 0; det <= cap; det++) for (let crt = 0; crt <= cap && det + crt <= budget; crt++) {
      result.add([item.baseParams[0]!.value + det, item.baseParams[1]!.value + crt].join(","));
    }
  }
  return result;
}

test("pruning adjustable and fixed candidates preserves every attainable integer attribute vector", () => {
  const slot = [
    choice(1, 0, 0, 4, 5), choice(2, 1, 0, 3, 4), choice(3, 3, 2, 0, 0),
    choice(4, 3, 3, 0, 0), choice(5, 1, 0, 4, 4), choice(6, 0, 0, 4, 5),
  ];
  const mask = new Uint8Array(slot.length).fill(1);
  pruneCoveredAllocations([slot], modelFor([slot]), [mask], [slot[5]!], () => {});
  expect([...mask]).toEqual([0, 0, 0, 1, 1, 1]);
  expect(vectors(slot.filter((_, i) => mask[i]))).toEqual(vectors(slot));
});

test("a screened-out adjustable candidate cannot replace a retained item, and cancellation propagates", () => {
  const slot = [choice(1, 0, 0, 4, 5), choice(2, 2, 2, 0, 0), choice(3, 0, 1, 1, 1)];
  const masks = [Uint8Array.of(0, 1, 1)];
  const model = modelFor([slot]);
  pruneCoveredAllocations([slot], model, masks, [slot[2]!], () => {});
  expect([...masks[0]!]).toEqual([0, 1, 1]);
  expect(() => pruneCoveredAllocations([slot], model, masks, [slot[2]!], () => { throw Error("cancelled"); })).toThrow("cancelled");
});
