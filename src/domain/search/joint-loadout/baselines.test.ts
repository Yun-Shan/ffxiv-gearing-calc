import { expect, test, vi } from "vitest";
import { solveBaselines } from "./baselines.ts";
import * as singleJob from "../loadout-finder-exact-mip.ts";
import { createSearchIntegerDamageFactorEvaluator, equippedSpeedRangeForGcd } from "../equipped-effects.ts";
import { buildRawAttributes } from "./attributes.ts";
import { factorsForResult, integerDamageProduct } from "./score.ts";
import type { JobContext, JointLoadoutV3Options } from "./types.ts";
import { contextFor, equip, optionsFor, resultFor, statistics } from "./fixtures.helper.test.ts";

function baselineFor(
  context: JobContext,
  overrides: Partial<JointLoadoutV3Options> = {},
  remainingTimeLimit = () => undefined as number | undefined,
  partitionForJointMip = false,
  assertWithinBudget = () => {},
  cancellationRequested = () => false,
) {
  const mutable = statistics();
  return {
    mutable,
    solve: () =>
      solveBaselines({
        options: { ...optionsFor([context]), ...overrides },
        contexts: [context],
        preserveCommonSlotIndexes: new Map([[context, new Set<number>()]]),
        objective: "damage",
        mutable,
        assertWithinBudget,
        remainingTimeLimit,
        remainingWorkerTimeLimit: () => 1000,
        timeLimitMs: 1000,
        cancellationRequested,
        baselineConcurrency: 2,
        partitionForJointMip,
      }),
  };
}

function coefficientContext(maximizeTenacity = false) {
  const slow = equip(41, [100, 3000, 400, 300, 200, 100, 0]);
  const reference = contextFor([[slow]]);
  const slowGcd = reference.factorEvaluator(buildRawAttributes(reference, [slow]))!.gcdCentiseconds / 100;
  const fastGcd = (Math.round(slowGcd * 100) - 1) / 100;
  const fastSpeed = equippedSpeedRangeForGcd("SAM", 100, fastGcd)!.min;
  const fast = equip(42, [100, 3000, 400, 300, 200, fastSpeed, 0]);
  const context = contextFor([[slow, fast]]);
  const constraints = { gcdChoices: [slowGcd, fastGcd], ...(maximizeTenacity ? { maxToughnessMode: true } : {}) };
  context.job.options = { ...context.job.options, constraints,
    gcdToSpeedRange: (gcd) => equippedSpeedRangeForGcd("SAM", 100, gcd),
    damageCoefficientGroups: [
      { gcdChoices: [slowGcd], critical: 1.5, directHit: 1 },
      { gcdChoices: [fastGcd], critical: 2, directHit: 1 },
    ],
  };
  context.factorEvaluator = createSearchIntegerDamageFactorEvaluator(context.job.options);
  context.constraints = constraints;
  return { context, slowGcd, fastGcd, slow, fast };
}

test.each([undefined, [undefined]])(
  "baseline infeasibility propagates without a completed optimum: %j",
  async (results) => {
    const context = contextFor();
    const baseline = baselineFor(context, {
      baselineExecutor: async () => results,
    });
    expect(await baseline.solve()).toBe(false);
    expect(baseline.mutable.innerSolves).toBe(1);
  },
);

test("baseline worker must return one result per job", async () => {
  const context = contextFor();
  await expect(
    baselineFor(context, { baselineExecutor: async () => [] }).solve(),
  ).rejects.toThrow(/职业数量不匹配/);
});

test("a sparse worker result is incomplete rather than proof of per-job infeasibility", async () => {
  const context = contextFor();
  await expect(baselineFor(context, { baselineExecutor: async (tasks) => new Array(tasks.length) }).solve())
    .rejects.toThrow(/职业数量不匹配/);
});

test("batch-level infeasibility retains its original meaning when every job has one domain", async () => {
  const contexts = [contextFor(), contextFor(undefined, undefined, "other")];
  const solve = vi.spyOn(singleJob, "findBestLoadoutExactMip");
  try {
    expect(await solveBaselines({
      options: { ...optionsFor(contexts), baselineExecutor: async () => undefined }, contexts,
      preserveCommonSlotIndexes: new Map(contexts.map((context) => [context, new Set<number>()])),
      objective: "damage", mutable: statistics(), assertWithinBudget: () => {},
      remainingTimeLimit: () => undefined, remainingWorkerTimeLimit: () => 1000, timeLimitMs: undefined,
      cancellationRequested: () => false, baselineConcurrency: 2, partitionForJointMip: true,
    })).toBe(false);
    expect(solve).not.toHaveBeenCalled();
  } finally {
    solve.mockRestore();
  }
});

test("an undefined coefficient batch retries each domain with its remaining budget and keeps a feasible sibling", async () => {
  const { context, slowGcd, fastGcd, fast } = coefficientContext();
  context.job.options.maxSearchMs = 600;
  let remaining = 800;
  const result = resultFor(context, [fast]);
  const executor = vi.fn<NonNullable<JointLoadoutV3Options["baselineExecutor"]>>(async (tasks, control) => {
    expect(tasks.map((task) => task.constraints!.gcdChoices)).toEqual([[slowGcd], [fastGcd]]);
    expect(control.independentBaseline).toBe(true);
    expect(control.maxConcurrency).toBe(1);
    remaining = 450;
    return undefined;
  });
  const solve = vi.spyOn(singleJob, "findBestLoadoutExactMip").mockImplementation(async (task, independent) => {
    expect(independent).toBe(true);
    if (task.constraints?.gcdChoices?.[0] === slowGcd) {
      expect(task.maxSearchMs).toBe(450);
      remaining = 250;
      return undefined;
    }
    expect(task.constraints?.gcdChoices).toEqual([fastGcd]);
    expect(task.maxSearchMs).toBe(250);
    return result;
  });
  try {
    const baseline = baselineFor(context, { baselineExecutor: executor }, () => remaining, true);
    expect(await baseline.solve()).toBe(true);
    expect(solve).toHaveBeenCalledTimes(2);
    expect(context.optimum).toBe(result);
    expect(context.coefficientDomainOptima).toHaveLength(1);
    expect(context.coefficientDomainOptima![0]!.model.constraints?.gcdChoices).toEqual([fastGcd]);
    const factors = factorsForResult(context, result);
    expect(context.optimumProduct).toBe(integerDamageProduct(factors));
    expect(context.optimumGcd).toBe(factors.gcdCentiseconds);
    expect(baseline.mutable.innerSolves).toBe(4);
  } finally {
    solve.mockRestore();
  }
});

test("real coefficient-domain solvers recover a feasible baseline after a batch-level undefined", async () => {
  const { context, fastGcd, fast } = coefficientContext();
  context.solverSlots = [[fast]];
  context.job.options.slots = context.solverSlots;
  const baseline = baselineFor(context, { baselineExecutor: async () => undefined }, () => 20_000, true);
  expect(await baseline.solve()).toBe(true);
  expect(context.optimum.selection).toEqual([fast]);
  expect(context.coefficientDomainOptima).toHaveLength(1);
  expect(context.coefficientDomainOptima![0]!.model.constraints?.gcdChoices).toEqual([fastGcd]);
  expect(context.optimumProduct).toBe(integerDamageProduct(factorsForResult(context, context.optimum)));
});

test("coefficient batch fallback freezes the greatest full-domain tenacity before selecting the baseline", async () => {
  const { context, slowGcd, slow, fast } = coefficientContext(true);
  const weakerTenacity = { ...resultFor(context, [slow]), maximumToughness: 100 };
  const maximumTenacity = { ...resultFor(context, [fast]), maximumToughness: 200 };
  const solve = vi.spyOn(singleJob, "findBestLoadoutExactMip").mockImplementation(async (task) =>
    task.constraints?.gcdChoices?.[0] === slowGcd ? weakerTenacity : maximumTenacity);
  try {
    expect(await baselineFor(context, { baselineExecutor: async () => undefined }, () => 1000, true).solve()).toBe(true);
    expect(context.optimum).toBe(maximumTenacity);
    expect(context.coefficientDomainOptima).toHaveLength(1);
    expect(context.coefficientDomainOptima![0]!.result).toBe(maximumTenacity);
    expect(context.optimumProduct).toBe(integerDamageProduct(factorsForResult(context, maximumTenacity)));
  } finally {
    solve.mockRestore();
  }
});

test.each([true, false])("batch fallback handles other jobs when a split job has a feasible domain: %s", async (feasible) => {
  const { context: first, fast, fastGcd } = coefficientContext();
  const secondGear = equip(99, [100, 2900, 500, 300, 200, 100, 0]);
  const second = contextFor([[secondGear]], ["body"], "other");
  const contexts = [first, second];
  const expectedFirst = resultFor(first, [fast]);
  const expectedSecond = resultFor(second, [secondGear]);
  const executor = vi.fn<NonNullable<JointLoadoutV3Options["baselineExecutor"]>>(async (tasks) => {
    expect(tasks).toHaveLength(3);
    return undefined;
  });
  const solve = vi.spyOn(singleJob, "findBestLoadoutExactMip").mockImplementation(async (task) => {
    if (task.slots[0]![0] === secondGear) return expectedSecond;
    return feasible && task.constraints?.gcdChoices?.[0] === fastGcd ? expectedFirst : undefined;
  });
  try {
    const result = await solveBaselines({
      options: { ...optionsFor(contexts), baselineExecutor: executor }, contexts,
      preserveCommonSlotIndexes: new Map(contexts.map((context) => [context, new Set<number>()])),
      objective: "damage", mutable: statistics(), assertWithinBudget: () => {},
      remainingTimeLimit: () => 1000, remainingWorkerTimeLimit: () => 1000, timeLimitMs: 1000,
      cancellationRequested: () => false, baselineConcurrency: 2, partitionForJointMip: true,
    });
    expect(result).toBe(feasible);
    expect(solve).toHaveBeenCalledTimes(feasible ? 3 : 2);
    if (feasible) {
      expect(first.optimum).toBe(expectedFirst);
      expect(second.optimum).toBe(expectedSecond);
      expect(first.coefficientDomainOptima).toHaveLength(1);
      expect(second.coefficientDomainOptima).toHaveLength(1);
      expect(first.optimumProduct).toBe(integerDamageProduct(factorsForResult(first, expectedFirst)));
      expect(second.optimumProduct).toBe(integerDamageProduct(factorsForResult(second, expectedSecond)));
    }
  } finally {
    solve.mockRestore();
  }
});

test("cancellation after an undefined batch stops before any local retry", async () => {
  const { context } = coefficientContext();
  const cancelled = new Error("cancelled");
  let isCancelled = false;
  const solve = vi.spyOn(singleJob, "findBestLoadoutExactMip");
  try {
    const baseline = baselineFor(context, { baselineExecutor: async () => { isCancelled = true; return undefined; } },
      () => 1000, true, () => { if (isCancelled) throw cancelled; }, () => isCancelled);
    await expect(baseline.solve()).rejects.toBe(cancelled);
    expect(solve).not.toHaveBeenCalled();
  } finally {
    solve.mockRestore();
  }
});

test("expiration during a local retry cannot return a baseline or start another domain", async () => {
  const { context } = coefficientContext();
  const expired = new Error("expired");
  let remaining = 1000;
  const solve = vi.spyOn(singleJob, "findBestLoadoutExactMip").mockImplementation(async () => {
    remaining = 0;
    return undefined;
  });
  try {
    const baseline = baselineFor(context, { baselineExecutor: async () => undefined }, () => remaining, true,
      () => { if (remaining <= 0) throw expired; });
    await expect(baseline.solve()).rejects.toBe(expired);
    expect(solve).toHaveBeenCalledTimes(1);
  } finally {
    solve.mockRestore();
  }
});

test("serial baselines use the same independent-job entry as a standalone search", async () => {
  const context = contextFor();
  const solve = vi.spyOn(singleJob, "findBestLoadoutExactMip").mockResolvedValue(context.optimum);
  try {
    expect(await baselineFor(context).solve()).toBe(true);
    expect(solve).toHaveBeenCalledWith(expect.objectContaining({ job: context.job.options.job }), true);
  } finally {
    solve.mockRestore();
  }
});

test("baseline worker receives a finite shared deadline and prefixed progress callbacks", async () => {
  const context = contextFor();
  const progress = vi.fn();
  const solverProgress = vi.fn();
  const solverCallback = vi.fn();
  context.job.options.onSolverProgress = solverProgress;
  const executor: NonNullable<
    JointLoadoutV3Options["baselineExecutor"]
  > = async (tasks, lifecycle) => {
    expect(tasks[0]!.maxSearchMs).toBe(Number.MAX_SAFE_INTEGER);
    expect(lifecycle.independentBaseline).toBe(true);
    expect(lifecycle.maxConcurrency).toBe(1);
    expect(lifecycle.remainingMs()).toBe(1000);
    expect(lifecycle.isCancelled()).toBe(false);
    tasks[0]!.onProgress?.("solver");
    tasks[0]!.onSolverProgress?.({ model: "baseline" } as Parameters<
      NonNullable<(typeof tasks)[0]["onSolverProgress"]>
    >[0]);
    tasks[0]!.onSolverCallback?.({ model: "baseline" } as Parameters<
      NonNullable<(typeof tasks)[0]["onSolverCallback"]>
    >[0]);
    return [context.optimum];
  };
  expect(
    await baselineFor(context, {
      baselineExecutor: executor,
      onProgress: progress,
      onSolverCallback: solverCallback,
    }).solve(),
  ).toBe(true);
  expect(progress).toHaveBeenCalledWith("SAM: solver");
  expect(solverProgress).toHaveBeenCalledWith({ model: "SAM:baseline" });
  expect(solverCallback).toHaveBeenCalledWith({ model: "SAM:baseline" });
});

test.each(["before", "after"])(
  "baseline timeout %s candidate pruning never runs the executor",
  async (stage) => {
    const context = contextFor();
    let reads = 0;
    const executor = vi.fn(async () => [context.optimum]);
    const baseline = baselineFor(context, { baselineExecutor: executor }, () =>
      stage === "before" || reads++ > 0 ? 0 : 100,
    );
    await expect(baseline.solve()).rejects.toThrow(/未完成最优性证明/);
    expect(executor).not.toHaveBeenCalled();
  },
);

test("a baseline with invalid GCD is rejected before ratio normalization", async () => {
  const context = contextFor();
  const factors = context.factorEvaluator([100, 3000, 400, 300, 200, 100, 0])!;
  context.factorEvaluator = () => ({ ...factors, gcdCentiseconds: 0 });
  await expect(
    baselineFor(context, {
      baselineExecutor: async () => [context.optimum],
    }).solve(),
  ).rejects.toThrow(/伤害基线无效/);
});
