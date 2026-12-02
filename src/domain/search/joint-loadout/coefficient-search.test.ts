import { afterEach, expect, test, vi } from "vitest";
import type { ExactMipOptions, ExactMipResult } from "../exact-mip/types.ts";
import type { JointSearchOptions } from "../exact-mip/joint-types.ts";
import type { Stat } from "../../types.ts";
import type { EquipInfo, FoodInfo } from "../types.ts";
import { createDamageGcdVectorEvaluator, equippedSpeedRangeForGcd } from "../equipped-effects.ts";
import * as projection from "../exact-mip/single-gcd-domain.ts";
import * as singleJob from "../loadout-finder-exact-mip.ts";
import { createParallelBaselineExecutor } from "../parallel-baseline-executor.ts";
import { findBestJointLoadoutV3 } from "./coordinator.ts";
import { solveJointCoefficientPartitions } from "./coefficient-search.ts";
import type { JointLoadoutV3Options } from "./types.ts";
import { contextFor, equip, food, resultFor, statistics } from "./fixtures.helper.test.ts";
import { buildRawAttributes } from "./attributes.ts";

afterEach(() => vi.restoreAllMocks());

function fixture() {
  const first = equip(101, [100, 3000, 800, 300, 200, 100, 0]);
  const second = equip(102, [100, 3000, 400, 300, 600, 100, 0]);
  const removed = equip(103);
  const foods = [food(201, 3), food(202, 3), food(203, 3)];
  const contexts = [0, 1, 2].map((index) => {
    const context = contextFor([[first, second, removed]], ["body"], `job-${index}`);
    context.job.options = { ...context.job.options, foods, clanIndex: index };
    const result = resultFor(context, [index === 0 ? first : second], foods[index]);
    context.coefficientDomainOptima = [{
      model: { evaluationFunction: context.job.options.evaluationFunction, ...(index === 0 ? {
        constraints: { gcdChoices: [2.5] },
        gcdToSpeedRange: () => ({ min: 0, max: 100_000 }),
      } : {}) },
      result,
    }];
    return context;
  });
  const model: JointSearchOptions = {
    jobs: contexts.map((context) => ({
      ...context.job, baseline: context.factorEvaluator(buildRawAttributes(context, context.optimum.selection))!,
    })),
    commonSlots: ["body"], sharedFood: true, objective: "damage",
    equipmentIdentity: ({ key }) => key, foodIdentity: ({ key }) => key,
  };
  vi.spyOn(projection, "projectSingleGcdDomain").mockImplementation((options) => ({
    options: { ...options, slots: [options.slots[0]!.filter((item) => item !== removed)] }, work: 1,
  }));
  const calls: string[] = [];
  const solve = (options: ExactMipOptions): ExactMipResult | undefined => {
    const index = options.clanIndex;
    const chosenFood = options.foods[0]!;
    const choices = options.slots[0]!;
    calls.push(`${chosenFood.itemId}:${index}:${choices.map(({ itemId }) => itemId).join(",")}`);
    // The second food is infeasible for the fixed-GCD job. The first identity
    // side is infeasible for job 1, while the other side remains feasible.
    if (chosenFood === foods[1] && index === 0 || choices.length === 1 && choices[0] === first && index === 1)
      return undefined;
    const preferred = index === 0 ? first : second;
    return resultFor(contexts[index]!, [choices.includes(preferred) ? preferred : choices[0]!], chosenFood);
  };
  const local = vi.spyOn(singleJob, "findBestLoadoutExactMip").mockImplementation(async (options) => solve(options));
  const updates: number[][] = [];
  const mutable = statistics();
  const run = (
    baselineExecutor?: JointLoadoutV3Options["baselineExecutor"],
    assertWithinBudget = () => {},
    remainingTimeLimit = () => 4321,
  ) => solveJointCoefficientPartitions({
    contexts, model, projections: new Map(), incumbent: () => undefined,
    exactScore: () => ({ numerator: 1n, denominator: 1n }),
    updateBest: (_score, results) => updates.push(results.map(({ food }) => food!.itemId)),
    mutable, onProgress: undefined, baselineExecutor, baselineConcurrency: 2,
    remainingTimeLimit, assertWithinBudget,
  });
  return { calls, local, solve, run, updates, mutable, model };
}

test("batches food stages and complementary identity domains, preserving per-domain infeasibility and order", async () => {
  const f = fixture();
  const batches: string[][] = [];
  const executor: NonNullable<JointLoadoutV3Options["baselineExecutor"]> = async (tasks, control) => {
    expect(control.independentBaseline).toBe(true);
    expect(control.maxConcurrency).toBe(Math.min(2, tasks.length));
    expect(control.remainingMs()).toBe(4321);
    expect(control.isCancelled()).toBe(false);
    const start = f.calls.length;
    const results = tasks.map(f.solve);
    batches.push(f.calls.slice(start));
    return results;
  };
  await f.run(executor);
  expect(batches).toEqual([
    ["202:0:101,102", "203:0:101,102"],
    ["201:1:101,102", "201:2:101,102", "203:1:101,102"],
    ["201:0:102", "201:1:101", "201:2:101"],
    ["203:0:102", "203:1:101", "203:2:101"],
  ]);
  expect(f.updates).toEqual([[201, 201, 201], [203, 203, 203]]);
  expect(f.mutable.relaxedOptimaAttained).toBe(2);
  expect(f.mutable.parentResultReuses).toBeGreaterThan(0);
  expect(f.local).not.toHaveBeenCalled();
});

test("disabling parent reuse does not solve the fixed-GCD job twice in the same food domain", async () => {
  const f = fixture();
  f.model.strategies = { restrictedResultReuse: "off" };
  const batches: { food: number; job: number; foodCount: number }[][] = [];
  await f.run(async (tasks) => {
    batches.push(tasks.map((task) => ({ food: task.foods[0]!.itemId, job: task.clanIndex, foodCount: task.foods.length })));
    return tasks.map(f.solve);
  });
  expect(batches[0]).toEqual([
    { food: 201, job: 0, foodCount: 3 }, { food: 201, job: 1, foodCount: 3 }, { food: 201, job: 2, foodCount: 3 },
  ]);
  expect(batches[1]).toEqual([
    { food: 201, job: 0, foodCount: 1 }, { food: 202, job: 0, foodCount: 1 }, { food: 203, job: 0, foodCount: 1 },
  ]);
  expect(batches[2]).toEqual([
    { food: 201, job: 1, foodCount: 1 }, { food: 201, job: 2, foodCount: 1 },
    { food: 203, job: 1, foodCount: 1 }, { food: 203, job: 2, foodCount: 1 },
  ]);
  expect(f.mutable.parentResultReuses).toBe(0);
  expect(f.updates).toEqual([[201, 201, 201], [203, 203, 203]]);
});

test("an unspecified batch result falls back locally without discarding other feasible food domains", async () => {
  const f = fixture();
  let first = true;
  const executor: NonNullable<JointLoadoutV3Options["baselineExecutor"]> = async (tasks) => {
    if (first) {
      first = false;
      return undefined;
    }
    return tasks.map(f.solve);
  };
  await f.run(executor);
  expect(f.calls.slice(0, 2)).toEqual(["202:0:101,102", "203:0:101,102"]);
  expect(f.local).toHaveBeenCalledTimes(2);
  expect(f.local.mock.calls.every(([, independent]) => independent === true)).toBe(true);
  expect(f.updates).toEqual([[201, 201, 201], [203, 203, 203]]);
});

test("an unspecified identity batch still proves its feasible sibling and short-circuits the other", async () => {
  const f = fixture();
  let fallback = false;
  const executor: NonNullable<JointLoadoutV3Options["baselineExecutor"]> = async (tasks) => {
    if (!fallback && tasks.some(({ slots }) => slots[0]!.length === 1)) {
      fallback = true;
      return undefined;
    }
    return tasks.map(f.solve);
  };
  await f.run(executor);
  expect(fallback).toBe(true);
  expect(f.local).toHaveBeenCalledTimes(2);
  expect(f.updates).toEqual([[201, 201, 201], [203, 203, 203]]);
});

test.each(["cancelled", "expired"] as const)("a %s batch cannot produce a proof or start the next stage", async (reason) => {
  const f = fixture();
  let cancelled = false;
  let remaining = 20;
  f.model.isCancelled = () => cancelled;
  const assertWithinBudget = () => {
    if (cancelled) throw new Error("cancelled");
    if (remaining <= 0) throw new Error("expired");
  };
  const executor: NonNullable<JointLoadoutV3Options["baselineExecutor"]> = vi.fn(async (tasks, control) => {
    expect(control.remainingMs()).toBe(20);
    expect(control.isCancelled()).toBe(false);
    if (reason === "cancelled") {
      cancelled = true;
      expect(control.isCancelled()).toBe(true);
    } else {
      remaining = 0;
      expect(control.remainingMs()).toBe(0);
    }
    return tasks.map(f.solve);
  });
  await expect(f.run(executor, assertWithinBudget, () => remaining)).rejects.toThrow(reason);
  expect(executor).toHaveBeenCalledTimes(1);
  expect(f.local).not.toHaveBeenCalled();
  expect(f.updates).toEqual([]);
});

test.each(["short", "sparse"])("an incomplete %s worker result is rejected instead of certifying a missing domain", async (kind) => {
  const f = fixture();
  await expect(f.run(async (tasks) => kind === "short" ? [] : new Array(tasks.length))).rejects.toThrow(/上界缺少完整结果/);
  expect(f.updates).toEqual([]);
});

test("without an executor, food and identity domains short-circuit in their original order", async () => {
  const f = fixture();
  await f.run();
  expect(f.calls).toEqual([
    "201:1:101,102", "201:2:101,102", "202:0:101,102", "203:0:101,102", "203:1:101,102",
    "201:0:102", "201:1:101", "203:0:102", "203:1:101",
  ]);
  expect(f.updates).toEqual([[201, 201, 201], [203, 203, 203]]);
});

test("real worker batches retain the sequential coefficient proof and exact normalized result", async () => {
  const attributeIds = [-2, -1, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  const makeEquipment = (itemId: number, values: Record<number, number>, extra: Partial<EquipInfo> = {}): EquipInfo => ({
    itemId, itemLevel: 795, key: String(itemId), PDMG: 0, MDMG: 0, DLY: 0,
    baseParams: Object.entries(values).map(([baseParamId, value]) => ({ baseParamId: Number(baseParamId), value })),
    ...extra,
  });
  const fastSpeed = equippedSpeedRangeForGcd("RDM", 100, 2.49)!.min;
  const firstRings = [
    makeEquipment(8680, { 2: 800 }, { ringSlotIndex: 0, isUnique: true }),
    makeEquipment(8681, { 4: 650 }, { ringSlotIndex: 0, isUnique: false }),
    makeEquipment(8682, { 2: 900, 4: 800, 5: fastSpeed }, { ringSlotIndex: 0, isUnique: false }),
  ];
  const secondRings = [
    makeEquipment(8680, { 2: 800 }, { ringSlotIndex: 1, isUnique: true }),
    makeEquipment(8683, { 2: 400, 4: 90 }, { ringSlotIndex: 1, isUnique: false }),
  ];
  const makeFood = (itemId: number, ids: readonly number[]): FoodInfo => ({
    itemId, itemLevel: 795, key: String(itemId),
    baseParams: ids.map((baseParamId) => ({ baseParamId, multiplier: 1.1, maxValue: 35 })),
  });
  const foods = [makeFood(8684, [2]), makeFood(8685, [4]), makeFood(8689, [2, 4]), {
    ...makeFood(8686, []),
    baseParams: [{ baseParamId: 5, multiplier: 1.1, baseValue: fastSpeed * 10, maxValue: fastSpeed }],
  }];
  const jobs = (["RDM", "PCT", "WHM"] as const).map((id, index) => {
    const statIndexes = new Map<Stat, number>([["MDMG", 1], [id === "WHM" ? "MND" : "INT", id === "WHM" ? 10 : 2],
      ["CRT", 3], ["DET", 4], ["DHT", 5], ["SPS", 6], ["TEN", 7]]);
    const damageCoefficients = id === "RDM" ? undefined : { critical: 0.5, directHit: id === "PCT" ? 7 : 1 };
    const damageCoefficientGroups = id === "RDM" ? [
      { gcdChoices: [2.50], critical: 8, directHit: 0 },
      { gcdChoices: [2.49], critical: 0, directHit: 0 },
    ] : undefined;
    return {
      id, slotNames: ["weapon", "ring", "ring2"], options: {
        clanIndex: 0, objective: "dps" as const, job: id, jobLevel: 100,
        attributeIds, statIndexes,
        slots: [[makeEquipment(8687 + index, { [-1]: 160, 1: 1700, 9: 1700, 2: 600, 4: 600 })], firstRings, secondRings],
        foods, damageCoefficients, damageCoefficientGroups,
        constraints: id === "RDM" ? { gcdChoices: [2.50, 2.49] } : undefined,
        speedAttributeId: 5, toughnessAttributeId: 6,
        gcdToSpeedRange: (gcd: number) => equippedSpeedRangeForGcd(id, 100, gcd),
        evaluationFunction: createDamageGcdVectorEvaluator(id, 100, statIndexes, undefined, 0,
          damageCoefficients, damageCoefficientGroups),
      },
    };
  });
  const base: JointLoadoutV3Options = {
    jobs, objective: "dps", foodStrategy: "shared", commonSlots: ["ring", "ring2"],
    strategies: { sharedStateSearch: "off", feasibleSeeds: "off", candidateDominance: "off" }, maxSearchMs: 20_000,
  };
  const serial = await findBestJointLoadoutV3(base);
  const noReuse = await findBestJointLoadoutV3({
    ...base, strategies: { ...base.strategies, restrictedResultReuse: "off" },
  });
  const executor = await createParallelBaselineExecutor();
  expect(executor).toBeDefined();
  const batches: { stage: string; count: number }[] = [];
  let stage = "baseline";
  let parallel;
  try {
    parallel = await findBestJointLoadoutV3({
      ...base,
      onProgress: (message) => { if (message.includes("V3：")) stage = message; },
      baselineExecutor: async (tasks, control) => {
        batches.push({ stage, count: tasks.length });
        return executor!(tasks, control);
      },
    });
  } finally {
    await executor?.dispose?.();
  }
  expect(serial).toBeDefined();
  expect(noReuse?.value).toEqual(serial!.value);
  expect(noReuse?.proof.complete).toBe(true);
  expect(noReuse?.proof.termination).toBe("coefficient-partitions");
  expect(noReuse?.statistics.parentResultReuses).toBe(0);
  expect(parallel?.value).toEqual(serial!.value);
  expect(parallel?.proof).toEqual(serial!.proof);
  expect(parallel?.proof.complete).toBe(true);
  expect(parallel?.proof.termination).toBe("coefficient-partitions");
  expect(parallel?.proof.innerSolverStatus).toBe("CoefficientPartitionProof");
  for (const { id } of jobs) {
    expect(parallel!.jobResults[id]!.selection.map(({ itemId }) => itemId))
      .toEqual(serial!.jobResults[id]!.selection.map(({ itemId }) => itemId));
    expect(parallel!.jobResults[id]!.food?.itemId).toBe(serial!.jobResults[id]!.food?.itemId);
    expect(parallel!.optima[id]!.selection.map(({ itemId }) => itemId))
      .toEqual(serial!.optima[id]!.selection.map(({ itemId }) => itemId));
  }
  expect(batches.some(({ stage: s, count }) => s.includes("共同食物分别证明分组上界") && count >= 2)).toBe(true);
  expect(batches.some(({ stage: s, count }) => s.includes("按未达成一致的共同装备身份") && count >= 2)).toBe(true);
});
