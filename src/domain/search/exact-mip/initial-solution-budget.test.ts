import { expect, test, vi } from "vitest";
import type { EquipInfo, FoodInfo } from "../types.ts";
import { buildLinearAttributeModel } from "./attribute-model.ts";
import { greedyMipStart } from "./initial-solution.ts";
import type { ExactMipOptions } from "./types.ts";

function fixture() {
  const equipment = (itemId: number, value: number): EquipInfo => ({
    itemId, itemLevel: 795, MDMG: 0, PDMG: 0, DLY: 0,
    key: String(itemId), baseParams: [{ baseParamId: 1, value }],
  });
  const plain: FoodInfo = { itemId: 10, itemLevel: 795, key: "plain", baseParams: [] };
  const bonus: FoodInfo = {
    itemId: 11, itemLevel: 795, key: "bonus", baseParams: [{ baseParamId: 1, multiplier: 1.5, maxValue: 50 }],
  };
  const evaluate = vi.fn((attributes: readonly number[]) => ({ damage: attributes[0]!, gcd: 2.5 }));
  const options: ExactMipOptions = {
    job: "RDM", jobLevel: 100, clanIndex: 0, objective: "damage",
    attributeIds: [1], statIndexes: new Map(), evaluationFunction: evaluate,
    slots: [[equipment(1, 10), equipment(2, 20)]], foods: [plain, bonus],
  };
  const model = buildLinearAttributeModel(options)!;
  return { options, model, evaluate };
}

test.each([1, 2, 3, 4, 5])("counts exactly %d available equipment and food evaluations", (maxEvaluations) => {
  const { options, model, evaluate } = fixture();
  const clock = vi.spyOn(performance, "now").mockImplementation(() => {
    throw new Error("the seed must not consult the local clock with an evaluation budget");
  });
  try {
    const start = greedyMipStart(options, model, false, { maxEvaluations }, () => false);
    expect(evaluate).toHaveBeenCalledTimes(maxEvaluations);
    expect(start?.selection[0]).toBe(options.slots[0]![maxEvaluations >= 3 ? 1 : 0]);
    expect(start?.food).toBe(options.foods[maxEvaluations >= 5 ? 1 : 0]);
  } finally {
    clock.mockRestore();
  }
});

test("a missing or exhausted budget yields no unverified seed", () => {
  const { options, model, evaluate } = fixture();
  options.constraints = { speedMin: 11 };
  model.ranges.set(0, { min: 11 });
  expect(greedyMipStart(options, model, false, { maxEvaluations: -1 }, () => false)).toBeUndefined();
  expect(evaluate).not.toHaveBeenCalled();
  expect(greedyMipStart(options, model, false, { maxEvaluations: 1 }, () => false)).toBeUndefined();
  expect(evaluate).toHaveBeenCalledOnce();
});

test("propagates the caller's cancellation check independently of the local evaluation count", () => {
  const { options, model, evaluate } = fixture();
  expect(greedyMipStart(options, model, false, { maxEvaluations: 50 }, () => true)).toBeUndefined();
  expect(evaluate).not.toHaveBeenCalled();
  let checks = 0;
  expect(() => greedyMipStart(options, model, false, { maxEvaluations: 1 }, () => {
    if (++checks === 2) throw new Error("explicit caller deadline");
    return false;
  })).toThrow("explicit caller deadline");
});
