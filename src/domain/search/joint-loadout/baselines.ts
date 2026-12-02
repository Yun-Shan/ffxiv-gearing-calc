import { findBestLoadoutExactMip, type ExactMipOptions, type ExactMipResult } from "../loadout-finder-exact-mip.ts";
import { inheritCanonicalEvaluatorCandidateUpperBound } from "../exact-mip-candidate-upper-bound.ts";
import type { CoefficientDomainOptimum, JobContext, JointLoadoutV3Options, MutableStatistics } from "./types.ts";
import { canonicalBaselineDamageAttributes, dedupeEquivalentBaselineRingCandidates, pruneInnerSlots } from "./candidate-dominance.ts";
import { factorsForResult, integerDamageProduct } from "./score.ts";
import { minimumTimeLimit } from "./job-options.ts";
import { strategyEnabled } from "../strategies.ts";
import { damageCoefficientPartitions } from "../exact-mip/damage-coefficient-partitions.ts";
import { fixedJointGcdDomains } from "./gcd-partitions.ts";
import { partitionWorkerLimit } from "../baseline-worker-policy.ts";
import { betterFactors } from "../exact-mip/factor-model.ts";

/** Complete the independent optima before shared pruning or restricted solving. */
export async function solveBaselines({
  options, contexts, preserveCommonSlotIndexes, objective, mutable,
  assertWithinBudget, remainingTimeLimit, remainingWorkerTimeLimit, timeLimitMs,
  cancellationRequested, baselineConcurrency, partitionForJointMip, splitGcdChoices = false,
}: {
  options: JointLoadoutV3Options;
  contexts: readonly JobContext[];
  preserveCommonSlotIndexes: ReadonlyMap<JobContext, ReadonlySet<number>>;
  objective: "damage" | "dps";
  mutable: MutableStatistics;
  assertWithinBudget: (stage: string) => void;
  remainingTimeLimit: () => number | undefined;
  remainingWorkerTimeLimit: () => number;
  timeLimitMs: number | undefined;
  cancellationRequested: () => boolean;
  baselineConcurrency: number;
  partitionForJointMip: boolean;
  splitGcdChoices?: boolean;
}): Promise<boolean> {
  assertWithinBudget("单职业最优基线");
  const pending: { context: JobContext; model: ExactMipOptions }[] = [];
  const domainResults = new Map<JobContext, CoefficientDomainOptimum[]>();
  const canParallelizeBaselines = options.baselineExecutor !== undefined &&
    contexts.every((context) => context.job.options.equipmentAttributeExtractor === undefined);
  const assignBaseline = (context: JobContext, optimum: ExactMipResult | undefined): boolean => {
    assertWithinBudget("单职业最优基线");
    if (optimum === undefined) return false;
    context.optimum = optimum;
    const optimumFactors = factorsForResult(context, optimum);
    context.optimumProduct = integerDamageProduct(optimumFactors);
    context.optimumGcd = optimumFactors.gcdCentiseconds;
    context.active = optimum.damage > 0;
    if (context.optimumProduct <= 0n || context.optimumGcd <= 0) {
      throw new Error(`职业 ${context.job.id} 的伤害基线无效`);
    }
    return true;
  };
  const acceptDomain = (context: JobContext, model: ExactMipOptions, result: ExactMipResult | undefined) => {
    if (result === undefined) return;
    const { constraints, gcdToSpeedRange, damageCoefficients, damageFactorScale, evaluationFunction } = model;
    domainResults.get(context)!.push({
      model: { constraints, gcdToSpeedRange, damageCoefficients, damageFactorScale, evaluationFunction },
      result,
    });
  };
  const solveDomainLocally = async (context: JobContext, model: ExactMipOptions) => {
    assertWithinBudget("单职业最优基线");
    const remaining = minimumTimeLimit(remainingTimeLimit(), context.job.options.maxSearchMs);
    if (remaining !== undefined && remaining <= 0) {
      throw new Error(`V3 搜索超过 ${timeLimitMs}ms，未完成最优性证明（单职业最优基线）；未返回近似结果`);
    }
    const search = remaining === undefined ? model : inheritCanonicalEvaluatorCandidateUpperBound(
      model, { ...model, maxSearchMs: remaining },
    );
    const optimum = await findBestLoadoutExactMip(search, true);
    assertWithinBudget("单职业最优基线");
    return optimum;
  };
  for (const context of contexts) {
    const remainingMs = remainingTimeLimit();
    if (remainingMs !== undefined && remainingMs <= 0) {
      throw new Error(`V3 搜索超过 ${timeLimitMs}ms，未完成最优性证明（单职业最优基线）；未返回近似结果`);
    }
    options.onProgress?.(`V3：正在计算 ${context.job.id} 的单职业最优伤害基线`);
    const onSolverCallback = options.onSolverCallback ?? context.job.options.onSolverCallback;
    // solverSlots 中的非共享槽位已经具有精确的帕累托前沿。
    // 直接复用它，只剪枝共享槽位；这些槽位的身份为联合交集而保留，
    // 但可能已被单职业基线剪掉。
    const commonIndexes = preserveCommonSlotIndexes.get(context)!;
    const preserveBaselineIndexes = new Set(context.solverSlots.flatMap((_, index) =>
      !commonIndexes.has(index) ? [index] : []));
    let baselineSlots = context.solverSlots;
    if (strategyEnabled(options.strategies, "candidateDominance") && options.factorizedSharedRingPair) {
      baselineSlots = dedupeEquivalentBaselineRingCandidates(context, baselineSlots);
    }
    if (strategyEnabled(options.strategies, "candidateDominance") && commonIndexes.size > 0) {
      baselineSlots = pruneInnerSlots(context, preserveBaselineIndexes, baselineSlots,
        options.factorizedSharedRingPair
          ? {
              maxDominanceChecks: 2_000_000,
              maxDurationMs: 500,
              ...(canonicalBaselineDamageAttributes(context) === undefined ? {} : {
                dominanceAttributeIndexes: canonicalBaselineDamageAttributes(context)!,
              }),
            }
          : undefined);
    }
    assertWithinBudget("单职业基线候选剪枝");
    const remainingAfterPruningMs = remainingTimeLimit();
    if (remainingAfterPruningMs !== undefined && remainingAfterPruningMs <= 0) {
      throw new Error(`V3 搜索超过 ${timeLimitMs}ms，未完成最优性证明（单职业最优基线）；未返回近似结果`);
    }
    const exactMipTimeLimit = minimumTimeLimit(remainingAfterPruningMs, context.job.options.maxSearchMs);
    const baselineTaskTimeLimit = exactMipTimeLimit ??
      (canParallelizeBaselines ? Number.MAX_SAFE_INTEGER : undefined);
    const baselineOptions = inheritCanonicalEvaluatorCandidateUpperBound(context.job.options, {
      ...context.job.options,
      strategies: options.strategies ?? context.job.options.strategies,
      slots: baselineSlots,
      objective,
      ...(baselineTaskTimeLimit === undefined ? {} : { maxSearchMs: baselineTaskTimeLimit }),
      isCancelled: cancellationRequested,
      onProgress: options.onProgress === undefined
        ? context.job.options.onProgress
        : (message) => options.onProgress?.(`${context.job.id}: ${message}`),
      ...(context.job.options.onSolverProgress === undefined ? {} : {
        onSolverProgress: (event) => context.job.options.onSolverProgress?.({
          ...event,
          model: `${context.job.id}:${event.model}`,
        }),
      }),
      ...(onSolverCallback === undefined ? {} : {
        onSolverCallback: (event) => onSolverCallback({
          ...event,
          model: `${context.job.id}:${event.model}`,
        }),
      }),
    } satisfies ExactMipOptions);
    const models = splitGcdChoices ? fixedJointGcdDomains(baselineOptions) :
      partitionForJointMip ? damageCoefficientPartitions(baselineOptions) : [baselineOptions];
    if (models.length === 0) return false;
    domainResults.set(context, []);
    for (const model of models) {
      mutable.innerSolves++;
      mutable.cacheMisses++;
      if (canParallelizeBaselines) {
        pending.push({ context, model });
      } else {
        const optimum = await solveDomainLocally(context, model);
        acceptDomain(context, model, optimum);
      }
    }
    if (!canParallelizeBaselines && domainResults.get(context)!.length === 0) return false;
  }
  if (canParallelizeBaselines) {
    const baselineResults = await options.baselineExecutor!(pending.map(({ model }) => model), {
      independentBaseline: true,
      remainingMs: remainingWorkerTimeLimit,
      isCancelled: cancellationRequested,
      maxConcurrency: splitGcdChoices ? partitionWorkerLimit(pending.map(({ model }) => model)) :
        Math.min(baselineConcurrency, contexts.length),
    });
    assertWithinBudget("单职业最优基线");
    if (baselineResults === undefined) {
      // A batch-level infeasibility does not identify which coefficient domain
      // failed. A different domain of the same job may still be feasible.
      if (pending.length === contexts.length) return false;
      for (const [index, { context, model }] of pending.entries()) {
        mutable.innerSolves++;
        mutable.cacheMisses++;
        acceptDomain(context, model, await solveDomainLocally(context, model));
        if (pending[index + 1]?.context !== context && domainResults.get(context)!.length === 0) return false;
      }
    } else {
      if (baselineResults.length !== pending.length || pending.some((_, index) => !Object.hasOwn(baselineResults, index))) {
        throw new Error("并发基线工作线程返回的职业数量不匹配");
      }
      for (const [index, { context, model }] of pending.entries()) {
        acceptDomain(context, model, baselineResults[index]);
      }
    }
  }

  for (const context of contexts) {
    const domains = domainResults.get(context)!;
    const maximizeTenacity = context.constraints?.maxToughnessMode === true;
    let optimum: ExactMipResult | undefined;
    let optimumFactors: ReturnType<typeof factorsForResult> | undefined;
    for (const { result } of domains) {
      if (maximizeTenacity && result.maximumToughness === undefined) {
        throw new Error(`职业 ${context.job.id} 的最高坚韧基线缺少最大值`);
      }
      const difference = (result.maximumToughness ?? 0) - (optimum?.maximumToughness ?? 0);
      if (optimum !== undefined && maximizeTenacity && difference < 0) continue;
      const factors = factorsForResult(context, result);
      if (optimum === undefined || (maximizeTenacity && difference > 0) ||
          betterFactors(factors, optimumFactors, objective === "dps")) {
        optimum = result;
        optimumFactors = factors;
      }
    }
    if (!assignBaseline(context, optimum)) return false;
    if (partitionForJointMip) {
      context.coefficientDomainOptima = maximizeTenacity
        ? domains.filter(({ result }) => result.maximumToughness === optimum!.maximumToughness)
        : domains;
    }
  }
  return true;
}
