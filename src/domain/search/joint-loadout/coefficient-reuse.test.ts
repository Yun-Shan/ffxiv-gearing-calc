import { afterEach, expect, test, vi } from "vitest";
import type { ExactMipOptions } from "../exact-mip/types.ts";
import type { JointSearchOptions } from "../exact-mip/joint-types.ts";
import type { EquipInfo } from "../types.ts";
import * as projection from "../exact-mip/single-gcd-domain.ts";
import * as jointSearch from "../exact-mip/joint-search.ts";
import * as singleJob from "../loadout-finder-exact-mip.ts";
import { buildRawAttributes, applyFood } from "./attributes.ts";
import { solveJointCoefficientPartitions } from "./coefficient-search.ts";
import { contextFor, equip, food, resultFor, statistics } from "./fixtures.helper.test.ts";
import { integerDamageProduct } from "./score.ts";

afterEach(() => vi.restoreAllMocks());

function fixture(mode: "on" | "off" = "on") {
  const a = equip(201, [0, 0, 100, 0, 0, 0, 0]);
  const b = equip(202, [0, 0, 0, 0, 100, 0, 0]);
  const removed = equip(203, [0, 0, 0, 0, 0, 200, 0]);
  const contexts = [0, 1, 2].map((index) => {
    const weapon = equip(1000 + index, [160, 3000, 400, 300, 200, 100, 0], {
      resistanceWeaponAdjust: { stats: ["CRT", "DET"], maxEachStat: 60, maxTotalStats: 80,
        statMaximums: { CRT: 50, DET: 60 } },
    });
    const materialized: EquipInfo = { ...weapon, resistanceAllocation: [{ stat: "CRT", baseParamId: 3, value: 40 }] };
    const context = contextFor([[weapon], [a, b, removed]], ["weapon", "body"], `job-${index}`);
    context.job.options = { ...context.job.options, objective: "damage" };
    const optimum = resultFor(context, [materialized, index === 0 ? a : b]);
    const factors = context.factorEvaluator(applyFood(buildRawAttributes(context, optimum.selection),
      optimum.food, context.attributeIndexes))!;
    context.optimum = optimum;
    context.optimumProduct = integerDamageProduct(factors);
    context.optimumGcd = factors.gcdCentiseconds;
    context.coefficientDomainOptima = [{ result: optimum, model: {
      evaluationFunction: context.job.options.evaluationFunction,
      ...(index === 0 ? { constraints: { gcdChoices: [2.5] },
        gcdToSpeedRange: () => ({ min: 0, max: 100_000 }) } : {}),
    } }];
    return context;
  });
  const model: JointSearchOptions = {
    jobs: contexts.map((context) => ({ ...context.job,
      baseline: context.factorEvaluator(buildRawAttributes(context, context.optimum.selection))! })),
    commonSlots: ["body"], sharedFood: false, objective: "damage",
    equipmentIdentity: ({ key }) => key, foodIdentity: ({ key }) => key,
    strategies: { restrictedResultReuse: mode },
  };
  vi.spyOn(projection, "projectSingleGcdDomain").mockImplementation((options) => ({
    options: { ...options, slots: [options.slots[0]!, options.slots[1]!.filter((item) => item !== removed)] }, work: 1,
  }));
  const local = vi.spyOn(singleJob, "findBestLoadoutExactMip").mockImplementation(async (options) => {
    const index = options.slots[0]![0]!.itemId - 1000;
    const context = contexts[index]!;
    const weapon = options.slots[0]![0]!;
    const item: EquipInfo = { ...weapon, resistanceAllocation: [{ stat: "CRT", baseParamId: 3, value: 40 }] };
    return resultFor(context, [item, options.slots[1]!.find((candidate) => candidate === (index === 0 ? a : b))!],
      options.foods[0]);
  });
  const joint = vi.spyOn(jointSearch, "findImprovingJointFactorMip").mockResolvedValue(undefined);
  const mutable = statistics();
  const batches: number[][] = [];
  const run = () => solveJointCoefficientPartitions({
    contexts, model, projections: new Map(), incumbent: () => undefined,
    exactScore: () => ({ numerator: 1n, denominator: 1n }), updateBest: () => {}, mutable,
    onProgress: undefined, baselineConcurrency: 2, remainingTimeLimit: () => 10_000, assertWithinBudget: () => {},
    baselineExecutor: async (tasks) => {
      batches.push(tasks.map((task) => task.slots[0]![0]!.itemId));
      return Promise.all(tasks.map((task) => singleJob.findBestLoadoutExactMip(task, true)));
    },
  });
  return { contexts, model, mutable, batches, local, joint, run };
}

test.each(["on", "off"] as const)("restrictedResultReuse %s controls source-verified weapon reuse and its counter", async (mode) => {
  const f = fixture(mode);
  await f.run();
  expect(f.batches).toEqual(mode === "on" ? [] : [[1000, 1001, 1002]]);
  expect(f.mutable.parentResultReuses).toBe(mode === "on" ? 3 : 0);
  expect(f.local).toHaveBeenCalledTimes(mode === "on" ? 0 : 3);
  expect(f.joint).toHaveBeenCalledTimes(1);
});

test.each([
  "different source", "different caps", "unknown stat", "wrong attribute", "exceeds stat cap",
  "exceeds total cap", "duplicate stat", "fractional", "nonpositive", "different food",
] as const)("a materialized result with %s is re-solved instead of reused", async (reason) => {
  const f = fixture();
  const original = f.contexts[0]!.coefficientDomainOptima![0]!.result;
  const item = original.selection[0]!;
  let modified: EquipInfo = item;
  if (reason === "different source") modified = { ...item, baseParams: item.baseParams.map((entry) => ({ ...entry })) };
  if (reason === "different caps") modified = { ...item, resistanceWeaponAdjust: {
    ...item.resistanceWeaponAdjust!, statMaximums: { CRT: 35, DET: 60 },
  } };
  if (reason === "unknown stat") modified = { ...item, resistanceAllocation: [{ stat: "TEN", baseParamId: 7, value: 1 }] };
  if (reason === "wrong attribute") modified = { ...item, resistanceAllocation: [{ stat: "CRT", baseParamId: 4, value: 40 }] };
  if (reason === "exceeds stat cap") modified = { ...item, resistanceAllocation: [{ stat: "CRT", baseParamId: 3, value: 51 }] };
  if (reason === "exceeds total cap") modified = { ...item, resistanceAllocation: [
    { stat: "CRT", baseParamId: 3, value: 50 }, { stat: "DET", baseParamId: 4, value: 40 },
  ] };
  if (reason === "duplicate stat") modified = { ...item, resistanceAllocation: [
    { stat: "CRT", baseParamId: 3, value: 20 }, { stat: "CRT", baseParamId: 3, value: 20 },
  ] };
  if (reason === "fractional") modified = { ...item, resistanceAllocation: [{ stat: "CRT", baseParamId: 3, value: 1.5 }] };
  if (reason === "nonpositive") modified = { ...item, resistanceAllocation: [{ stat: "CRT", baseParamId: 3, value: 0 }] };
  f.contexts[0]!.coefficientDomainOptima![0]!.result = {
    ...original, selection: [modified, original.selection[1]!],
    ...(reason === "different food" ? { food: food(901, 3) } : {}),
  };
  await f.run();
  expect(f.batches).toEqual([[1000]]);
  expect(f.mutable.parentResultReuses).toBe(2);
  expect(f.local).toHaveBeenCalledTimes(1);
  expect(f.joint).toHaveBeenCalledTimes(1);
});

test("a custom extractor declines materialized reuse while preserving other jobs' parent results", async () => {
  const f = fixture();
  f.contexts[0]!.job.options.equipmentAttributeExtractor = (item) => item.baseParams;
  await f.run();
  expect(f.batches).toEqual([]);
  expect(f.local).toHaveBeenCalledTimes(1);
  expect(f.local.mock.calls[0]![0].equipmentAttributeExtractor).toBeDefined();
  expect(f.mutable.parentResultReuses).toBe(2);
});

test("a different food variant with the same physical identity is re-solved", async () => {
  const f = fixture();
  const available = { ...food(901, 3), physicalKey: "same-food" };
  const otherVariant = { ...available, baseParams: [{ ...available.baseParams[0]!, maxValue: 1 }] };
  f.contexts[0]!.job.options.foods = [available];
  const original = f.contexts[0]!.coefficientDomainOptima![0]!.result;
  f.contexts[0]!.coefficientDomainOptima![0]!.result = { ...original, food: otherVariant };
  await f.run();
  expect(f.batches).toEqual([[1000]]);
  expect(f.mutable.parentResultReuses).toBe(2);
  expect(f.local).toHaveBeenCalledTimes(1);
});
