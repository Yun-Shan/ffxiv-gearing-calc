import { prepareSignatureFeasibility } from "./signature-feasibility.ts";
import type { ExactMipOptions } from "./types.ts";
import type { ExactMipResult } from "./types.ts";
import { throwIfCancelled } from "../cancellation.ts";
import { inheritCanonicalEvaluatorCandidateUpperBound } from "../exact-mip-candidate-upper-bound.ts";
import { prepareFoodProductBound } from "./food-product-bound.ts";
import { hasCanonicalEvaluatorCandidateUpperBound } from "../exact-mip-candidate-upper-bound.ts";
import { shouldEnableCanonicalCandidateUpperBound } from "../exact-mip-candidate-upper-bound.ts";
import { emitProfileEvent, isProfileTimingEnabled } from "../core/diagnostics.ts";
import type { GreedyMipStart } from "./initial-solution.ts";
import type { ExactMipSearchStatistics } from "./types.ts";
import type { CandidateUpperBoundResult } from "./candidate-bounds.ts";
import type { EquipInfo } from "../types.ts";
import { prepareExactMipModel } from "./model-preparation.ts";
import { buildLinearAttributeModel } from "./attribute-model.ts";
import { greedyMipStart } from "./initial-solution.ts";
import { pruneCandidatesByIncumbentUpperBound } from "./candidate-bounds.ts";
import { createDamageGcdVectorEvaluator, createIntegerDamageFactorEvaluator, createSearchIntegerDamageFactorEvaluator } from "../equipped-effects.ts";
import { sparseMipStart } from "./initial-solution.ts";
import { prepareResourceBudgetCandidateBounds } from "./candidate-bounds.ts";
import { completeFeasibleMipStart } from "./initial-solution.ts";
import type { LoadoutSearchResult } from "../search-types.ts";
import type { IntegerDamageFactors } from "../equipped-effects.ts";
import type { LinearMipProgress, LinearMipSolution } from "../linear-mip.ts";
import { factorObjectiveLogScore } from "./factor-model.ts";
import { candidateUpperBoundCannotImproveIncumbent } from "../exact-mip-candidate-upper-bound.ts";
import { addRows } from "../core/model-builder.ts";
import { solveIntegerModel } from "../core/highs-solver.ts";
import { prepareMateriaFamilies, materiaModelFamilies } from "./materia-families.ts";
import type { MateriaFamilyProjectionStatistics } from "../core/materia-family-projection.ts";
import { validateMipSolution } from "../core/solution-validation.ts";
import { addRangeConstraint } from "./attribute-model.ts";
import { addTerm } from "../core/model-builder.ts";
import { SURROGATE_OBJECTIVE_SCALE } from "./model-preparation.ts";
import { hasStrictlyBetterFactorCombination } from "../signature-band.ts";
import type { FactorClass } from "./types.ts";
import { slotsForResultWithResistanceAllocations } from "./result-decoding.ts";
import { assertRequestedGcd, foodForResult } from "./result-decoding.ts";
import { getAttributeVector } from "./attributes.ts";
import { betterFactors } from "./factor-model.ts";
import { getMemoryUsageSnapshot } from "../memory-usage.ts";
import { assertClanIndex } from "../../clans.ts";
import { snapshotDamageCoefficients } from "../../damage-coefficients.ts";
import { normalizeSearchStrategies, strategyEnabled } from "../strategies.ts";
import { prepareStrictImprovementCover } from "./strict-improvement-cover.ts";
import { prepareMixedGcdSignatureBound, prepareSingleGcdSignatureBound } from "./single-gcd-signature-bound.ts";
import { projectSingleGcdDomain } from "./single-gcd-domain.ts";
import { projectAttainableTenacity, projectSingleGcdIncumbent, projectSingleGcdPricedIncumbent, type SingleJobProjection } from "./single-gcd-incumbent.ts";
import { DETAILED_PRICE_CANDIDATES } from "./single-gcd-price-projection.ts";
import { certifiedSingleGcdModel, improveSeedWithoutAllocations } from "./single-gcd-price-proof.ts";
import { certifySeparatedGcdTiers } from "./separated-gcd-proof.ts";
import { projectMaximumTenacityDomain } from "./maximum-tenacity-domain.ts";
import { pruneCoveredAllocations } from "./allocation-dominance.ts";
import { damageCoefficientPartitions } from "./damage-coefficient-partitions.ts";
import { canonicalBaselineDamageAttributes, pruneInnerSlots } from "../slot-dominance.ts";
import { isRingPairEquipInfo } from "../ring-pairs.ts";
import { createParallelBaselineExecutor } from "../parallel-baseline-executor.ts";
import { BaselineWorkerStartupError } from "../parallel-baseline-browser-adapter.ts";
import { baselineWorkerLimit } from "../baseline-worker-policy.ts";

/** A faster speed can replace a slower one once the scoring pair is fixed and the domain has only a lower bound. */
function pruneMonotoneSpeedPartition(options: ExactMipOptions): ExactMipOptions {
  const constraints = options.constraints;
  if (constraints?.speedMin === undefined || constraints.speedMax !== undefined ||
      constraints.gcd !== undefined || constraints.gcdChoices !== undefined ||
      !strategyEnabled(options.strategies, "candidateDominance")) return options;
  const context = {
    job: { options }, constraints,
    attributeIndexes: new Map(options.attributeIds.map((id, index) => [id, index])),
    equipAttributes: new WeakMap<EquipInfo, readonly number[]>(),
  };
  const dominanceAttributeIndexes = canonicalBaselineDamageAttributes(context);
  if (dominanceAttributeIndexes === undefined) return options;
  const preserveSlotIndexes = new Set(options.slots.flatMap((slot, index) =>
    slot.some(isRingPairEquipInfo) ? [index] : []));
  const slots = pruneInnerSlots(context, preserveSlotIndexes, options.slots, {
    maxDominanceChecks: 1_000_000,
    maxDurationMs: 100,
    dominanceAttributeIndexes,
  });
  return slots.some((slot, index) => slot.length !== options.slots[index]!.length)
    ? inheritCanonicalEvaluatorCandidateUpperBound(options, { ...options, slots })
    : options;
}

export async function findBestLoadoutExactMip(
  options: ExactMipOptions,
  independentJob = false,
  parallelCoefficientPartitions = false,
): Promise<ExactMipResult | undefined> {
  if (!options.damageCoefficientGroups?.length)
    return findBestFixedCoefficientLoadout(options, independentJob);

  const startedAt = performance.now();
  options = inheritCanonicalEvaluatorCandidateUpperBound(options, {
    ...options, strategies: normalizeSearchStrategies(options.strategies),
  });
  const maxSearchMs = options.maxSearchMs;
  if (maxSearchMs !== undefined && (!Number.isFinite(maxSearchMs) || maxSearchMs <= 0))
    throw new RangeError("maxSearchMs 必须是正有限值");
  const remainingMs = () => maxSearchMs === undefined
    ? Number.MAX_SAFE_INTEGER : maxSearchMs - (performance.now() - startedAt);
  const remainingTime = () => {
    throwIfCancelled(options.isCancelled);
    if (maxSearchMs === undefined) return undefined;
    const remaining = remainingMs();
    if (remaining <= 0) throw new Error("精确 MIP 搜索达到时限，未完成最优性证明");
    return remaining;
  };
  remainingTime();
  const partitions = damageCoefficientPartitions(options);
  const evaluateFactors = createSearchIntegerDamageFactorEvaluator(options);
  const partitionCount = partitions.length;
  let workerResults: readonly (ExactMipResult | undefined)[] | undefined;
  if (parallelCoefficientPartitions && independentJob && partitionCount >= 2 && partitionCount <= 3 &&
      hasCanonicalEvaluatorCandidateUpperBound(options) && options.equipmentAttributeExtractor === undefined &&
      options.constraints?.gcdChoices !== undefined && (globalThis.navigator?.hardwareConcurrency ?? 0) >= 4) {
    const candidateCount = options.slots.reduce((total, slot) => total + slot.length, 0);
    // Avoid Worker setup for tiny domains and duplicated preparation for large ones.
    if (candidateCount >= 512 && candidateCount <= 2500) {
      const executor = await createParallelBaselineExecutor();
      if (executor !== undefined) {
        try {
          remainingTime();
          options.onProgress?.(`正在并行求解 ${partitionCount} 个 GCD 系数分组`);
          workerResults = await executor(partitions.map((partition) => inheritCanonicalEvaluatorCandidateUpperBound(partition, {
            ...partition,
            maxSearchMs: remainingMs(),
          })), {
            independentBaseline: true,
            remainingMs,
            isCancelled: () => options.isCancelled?.() === true,
            maxConcurrency: baselineWorkerLimit(partitionCount, candidateCount),
          });
          remainingTime();
          if (workerResults?.length !== partitionCount)
            throw new Error("单职业系数分组工作线程未返回完整结果");
        } catch (error) {
          remainingTime();
          if (!(error instanceof BaselineWorkerStartupError)) throw error;
        } finally {
          await executor.dispose?.();
        }
      }
    }
  }
  const maximumTenacity = options.constraints?.maxToughnessMode === true;
  let best: ExactMipResult | undefined;
  let bestFactors: IntegerDamageFactors | undefined;
  let solverRuns = 0;
  let excludedSignatures = 0;
  let signatureBandChecks = 0;
  let signatureBandElapsedMs = 0;
  let signatureBandProof = true;
  const recordProof = ({ statistics }: ExactMipResult) => {
    solverRuns += statistics.solverRuns;
    excludedSignatures += statistics.excludedSignatures;
    signatureBandChecks += statistics.signatureBandChecks;
    signatureBandElapsedMs += statistics.signatureBandElapsedMs;
    signatureBandProof &&= statistics.signatureBandProof;
  };
  for (const [index, partition] of partitions.entries()) {
    remainingTime();
    let result: ExactMipResult | undefined;
    if (workerResults !== undefined) result = workerResults[index];
    else {
      const model = independentJob ? pruneMonotoneSpeedPartition(partition) : partition;
      if (bestFactors && model.damageCoefficients === undefined && !maximumTenacity &&
          independentJob && parallelCoefficientPartitions && hasCanonicalEvaluatorCandidateUpperBound(options) &&
          options.equipmentAttributeExtractor === undefined && options.constraints?.gcdChoices !== undefined && model.gcdToSpeedRange &&
          strategyEnabled(options.strategies, "singleJobCandidateProjection") && remainingMs() >= 2_000) {
        // Every neutral tier belongs to this relaxed GCD domain. Its exact
        // optimum, compared at the common factor scale, can bound this tier.
        const optimistic = await findNeutralCoefficientUpperBound(options, model.gcdToSpeedRange, model.damageFactorScale);
        remainingTime();
        if (optimistic !== undefined) {
          const neutralFactors = createIntegerDamageFactorEvaluator(
            options.job, options.jobLevel, options.statIndexes, options.clanIndex, undefined, model.damageFactorScale,
          )(getAttributeVector(
            optimistic.selection, optimistic.food, options.attributeIds, undefined, options.statIndexes,
          ));
          if (neutralFactors && !betterFactors(neutralFactors, bestFactors, options.objective === "dps") &&
              optimistic.statistics.signatureBandProof) {
            recordProof(optimistic);
            options.onProgress?.("无修正全档最优上界已排除默认系数档");
            continue;
          }
        }
      }
      result = await findBestFixedCoefficientLoadout(inheritCanonicalEvaluatorCandidateUpperBound(model, {
        ...model,
        maxSearchMs: remainingTime(),
      }), independentJob);
    }
    remainingTime();
    if (result === undefined) continue;
    recordProof(result);
    if (maximumTenacity && result.maximumToughness === undefined)
      throw new Error("伤害系数分组缺少已证明的最高坚韧");
    const tenacityDifference = (result.maximumToughness ?? 0) - (best?.maximumToughness ?? 0);
    if (maximumTenacity && tenacityDifference < 0) continue;
    const attributes = getAttributeVector(
      result.selection, result.food, options.attributeIds, options.equipmentAttributeExtractor, options.statIndexes,
    );
    const factors = evaluateFactors(attributes);
    if (factors === undefined) throw new Error("无法复核伤害系数分组的整数伤害");
    if (best === undefined || (maximumTenacity && tenacityDifference > 0) ||
        betterFactors(factors, bestFactors, options.objective === "dps")) {
      best = result;
      bestFactors = factors;
    }
  }
  remainingTime();
  if (best === undefined) return undefined;
  return {
    ...best,
    statistics: {
      ...best.statistics,
      elapsedMs: performance.now() - startedAt,
      solverRuns,
      excludedSignatures,
      signatureBandChecks,
      signatureBandElapsedMs,
      signatureBandProof,
    },
  };
}

async function findNeutralCoefficientUpperBound(
  options: ExactMipOptions,
  gcdToSpeedRange: NonNullable<ExactMipOptions["gcdToSpeedRange"]>,
  scale: ExactMipOptions["damageFactorScale"],
) {
  const budgetEnd = performance.now() + 1_500;
  const expired = () => performance.now() >= budgetEnd;
  const budgetOptions = inheritCanonicalEvaluatorCandidateUpperBound(options, {
    ...options,
    gcdToSpeedRange,
    damageCoefficientGroups: undefined,
    damageFactorScale: scale,
    evaluationFunction: createDamageGcdVectorEvaluator(
      options.job, options.jobLevel, options.statIndexes, undefined, options.clanIndex,
    ),
    isCancelled: () => options.isCancelled?.() === true || expired(),
  });
  try {
    return await findBestFixedCoefficientLoadout(budgetOptions, true);
  } catch (error) {
    throwIfCancelled(options.isCancelled);
    if (!(error instanceof Error && error.name === "AbortError" && expired())) throw error;
  }
}

async function findBestFixedCoefficientLoadout(
  options: ExactMipOptions,
  independentJob: boolean,
): Promise<ExactMipResult | undefined> {
  const startedAt = performance.now();
  options = inheritCanonicalEvaluatorCandidateUpperBound(options, {
    ...options, strategies: normalizeSearchStrategies(options.strategies),
    damageCoefficients: snapshotDamageCoefficients(options.damageCoefficients),
  });
  throwIfCancelled(options.isCancelled);
  assertClanIndex(options.clanIndex);
  if (options.objective !== "damage" && options.objective !== "dps")
    throw new TypeError("搜索目标必须为 damage 或 dps");
  const maxSearchMs = options.maxSearchMs;
  if (maxSearchMs !== undefined && (!Number.isFinite(maxSearchMs) || maxSearchMs <= 0)) {
    throw new RangeError("maxSearchMs 必须是正有限值");
  }
  const searchDeadline = maxSearchMs === undefined ? Number.POSITIVE_INFINITY : startedAt + maxSearchMs;
  const preparationBudgetBaseMs = maxSearchMs ?? 110_000;
  const timeLimitReached = () =>
    maxSearchMs !== undefined && performance.now() - startedAt >= maxSearchMs;
  const requireSearchActive = () => {
    throwIfCancelled(options.isCancelled);
    if (timeLimitReached()) throw new Error("精确 MIP 搜索达到时限，未完成最优性证明");
  };
  requireSearchActive();
  const modelPreparationStartedAt = performance.now();
  const canonicalCandidateUpperBoundTrusted = hasCanonicalEvaluatorCandidateUpperBound(options);
  const canonicalModel = canonicalCandidateUpperBoundTrusted && options.equipmentAttributeExtractor === undefined;
  const workLimited = independentJob && canonicalModel;
  const singleGcd = workLimited && options.constraints?.gcdChoices?.length === 1;
  // Explicit cancellation or a caller's overall timeout terminates the search.
  // Optional preparation for a standalone job spends work units.
  const checkPreparation = () => { requireSearchActive(); return false; };
  let originalModel: ReturnType<typeof buildLinearAttributeModel>;
  if (singleGcd && strategyEnabled(options.strategies, "speedFoodProjection")) {
    originalModel = buildLinearAttributeModel(options);
    requireSearchActive();
    if (originalModel === undefined) return undefined;
    const projection = projectSingleGcdDomain(options, originalModel, requireSearchActive);
    requireSearchActive();
    if (projection !== undefined) {
      const reduced = projection.options;
      emitProfileEvent(options.onSolverProgress, "HiGHS", `${options.job}:single_gcd_domain`, "single-gcd-domain", {
        candidatesBefore: options.slots.reduce((sum, slot) => sum + slot.length, 0),
        candidatesAfter: reduced?.slots.reduce((sum, slot) => sum + slot.length, 0) ?? 0,
        foodsBefore: options.foods.length, foodsAfter: reduced?.foods.length ?? 0, work: projection.work,
        elapsedMs: performance.now() - modelPreparationStartedAt,
      });
      if (reduced === null) {
        requireSearchActive();
        return undefined;
      }
      if (reduced !== options) originalModel = undefined;
      options = reduced;
    }
  }
  // Several independent allocation budgets interact in the pricing LP.
  // Remove contained domains first. With one adjustable slot, keep the
  // original physical seed for pricing and apply dominance to the survivors.
  if (workLimited && !options.constraints?.maxToughnessMode && strategyEnabled(options.strategies, "candidateDominance") &&
      strategyEnabled(options.strategies, "singleJobCandidateProjection") &&
      options.slots.filter(slot => slot.some(item => item.resistanceWeaponAdjust !== undefined)).length > 1) {
    originalModel ??= buildLinearAttributeModel(options);
    requireSearchActive();
    if (originalModel === undefined) return undefined;
    const masks = options.slots.map(slot => new Uint8Array(slot.length).fill(1));
    pruneCoveredAllocations(options.slots, originalModel, masks, [], requireSearchActive);
    const slots = options.slots.map((slot, i) => slot.filter((_, j) => masks[i]![j]));
    if (slots.some((slot, i) => slot.length < options.slots[i]!.length)) {
      options = inheritCanonicalEvaluatorCandidateUpperBound(options, { ...options, slots });
      originalModel = undefined;
    }
  }
  const candidateUpperBoundCandidateCount = options.slots.reduce((total, slot) => total + slot.length, 0);
  const candidateUpperBoundEnabled = shouldEnableCanonicalCandidateUpperBound(
    options,
    canonicalCandidateUpperBoundTrusted,
  );
  const primaryResourceSupportsEnabled = strategyEnabled(options.strategies, "resourceSupports", candidateUpperBoundEnabled);
  const seedHintsEnabled = strategyEnabled(options.strategies, "feasibleSeeds");
  if (isProfileTimingEnabled() && options.onSolverProgress !== undefined) {
    options.onSolverProgress({
      backend: "HiGHS",
      model: `${options.job}:candidate_upper_bound_gate`,
      kind: "log",
      message: `PROFILE ${JSON.stringify({
        phase: "candidate-upper-bound-gate",
        job: options.job,
        candidateCount: candidateUpperBoundCandidateCount,
        trustedCanonicalEvaluator: canonicalCandidateUpperBoundTrusted,
        enabled: candidateUpperBoundEnabled,
        resourceBudgetCandidateProfile: options.resourceBudgetCandidateProfile ?? "default",
      })}`,
    });
  }
  let modelOptions = options;
  let initialMipStart: GreedyMipStart | undefined;
  let candidateUpperBound: ExactMipSearchStatistics["candidateUpperBound"];
  let candidateUpperFactorsBySlot: CandidateUpperBoundResult["candidateUpperFactorsBySlot"] | undefined;
  const incumbentCandidateUpperBoundCuts = new Set<string>();
  const resourceBudgetCandidateUpperBoundCuts = new Set<string>();
  let resourceBudgetCandidateScoreUpperBySlot: readonly ReadonlyMap<EquipInfo, bigint>[] | undefined;
  let resourceBudgetCandidateBound: ExactMipSearchStatistics["resourceBudgetCandidateBound"];
  let foodProductBound: ExactMipSearchStatistics["foodProductBound"];
  let greedyMipStartMs = 0;
  let modelPreparationMs = 0;
  let pricedEnumeration: ExactMipSearchStatistics["singleGcdEnumeration"];
  let prepared: Awaited<ReturnType<typeof prepareExactMipModel>> | undefined;
  if (candidateUpperBoundEnabled) {
    let initialModel = originalModel ?? buildLinearAttributeModel(options);
    originalModel = undefined;
    requireSearchActive();
    if (initialModel === undefined) return undefined;
    const initialBuildMs = performance.now() - modelPreparationStartedAt;
    const greedyStartedAt = performance.now();
    const candidateUseDps = options.objective === "dps";
    const candidateGreedyStart = greedyMipStart(
      options,
      initialModel,
      candidateUseDps,
      workLimited ? { maxEvaluations: 50_000 } : Math.min(searchDeadline, performance.now() + 1_000),
      workLimited ? checkPreparation : () => options.isCancelled?.() === true || timeLimitReached(),
    );
    greedyMipStartMs = performance.now() - greedyStartedAt;
    let candidateBoundMs = 0;
    const remainingAfterGreedyMs = workLimited ? Infinity : searchDeadline - performance.now();
    if (candidateGreedyStart !== undefined && remainingAfterGreedyMs > 1_000) {
      const candidateBoundStartedAt = performance.now();
      const boundLimit = workLimited ? { maxWork: 2_000_000 } : Math.min(
        searchDeadline,
        performance.now() + Math.min(10_000, remainingAfterGreedyMs - 1_000),
      );
      let pruning: CandidateUpperBoundResult | undefined;
      try {
        pruning = pruneCandidatesByIncumbentUpperBound(
          options,
          initialModel,
          createIntegerDamageFactorEvaluator(
            options.job, options.jobLevel, options.statIndexes, options.clanIndex, options.damageCoefficients, options.damageFactorScale,
          ),
          candidateUseDps,
          candidateGreedyStart,
          boundLimit,
          workLimited ? checkPreparation : () => options.isCancelled?.() === true,
        );
      } catch {
        // 上界不确定只会错过一次优化；原始模型仍会证明结果。
        requireSearchActive();
      }
      candidateBoundMs = performance.now() - candidateBoundStartedAt;
      if (pruning !== undefined) {
        candidateUpperFactorsBySlot = pruning.candidateUpperFactorsBySlot;
        candidateUpperBound = {
          candidatesBefore: pruning.candidatesBefore,
          candidatesAfter: pruning.candidatesAfter,
          elapsedMs: pruning.elapsedMs,
        };
        if (pruning.candidatesAfter < pruning.candidatesBefore) {
          modelOptions = inheritCanonicalEvaluatorCandidateUpperBound(options, { ...options, slots: pruning.slots });
          initialModel = undefined;
        }
      }
    }
    const fullPreparationStartedAt = performance.now();
    prepared = await prepareExactMipModel(
      modelOptions,
      // 在较宽的规范基线中保留更强的主属性和加权资源支撑约束。
      primaryResourceSupportsEnabled,
      modelOptions === options ? initialModel : undefined,
    );
    const fullPreparationMs = performance.now() - fullPreparationStartedAt;
    modelPreparationMs = initialBuildMs + candidateBoundMs + fullPreparationMs;
    if (prepared !== undefined && modelOptions !== options && candidateGreedyStart !== undefined) {
      const hint = sparseMipStart(
        modelOptions.slots,
        modelOptions.foods,
        prepared.model.slotVariables,
        prepared.model.foodVariables,
        candidateGreedyStart.selection,
        candidateGreedyStart.food,
      );
      initialMipStart = hint === undefined
        ? undefined
        : { ...candidateGreedyStart, hint };
    } else {
      initialMipStart = candidateGreedyStart;
    }
  } else {
    prepared = await prepareExactMipModel(
      options,
      primaryResourceSupportsEnabled,
      originalModel,
    );
    modelPreparationMs = performance.now() - modelPreparationStartedAt;
  }
  throwIfCancelled(options.isCancelled);
  requireSearchActive();
  if (prepared === undefined) return undefined;
  const candidateProjectionEnabled = strategyEnabled(options.strategies, "singleJobCandidateProjection");
  const integerEnumerationEnabled = strategyEnabled(options.strategies, "singleJobIntegerEnumeration");
  if (workLimited && (candidateProjectionEnabled || integerEnumerationEnabled)) {
    const projectionStarted = performance.now();
    const fullOptions = modelOptions;
    const fullPrepared = prepared;
    let projectedDomain = false;
    if (candidateProjectionEnabled) {
      const applyProjection = async (projection: SingleJobProjection | undefined) => {
        if (!projection) return false;
        const reduced = await prepareExactMipModel(projection.options, primaryResourceSupportsEnabled, undefined, projection.factorValues);
        if (reduced !== undefined) {
          projection.addAllocationRows?.(reduced.model, requireSearchActive);
          modelOptions = projection.options;
          options = modelOptions;
          prepared = reduced;
          const { selection, food } = projection.start;
          const hint = sparseMipStart(options.slots, options.foods, reduced.model.slotVariables,
            reduced.model.foodVariables, selection, food);
          initialMipStart = hint === undefined ? undefined : { ...projection.start, hint };
        }
        return reduced !== undefined;
      };
      const count = (slots: ExactMipOptions["slots"]) => slots.reduce((sum, slot) => sum + slot.length, 0);
      if (modelOptions.constraints?.maxToughnessMode) {
        projectedDomain = await applyProjection(projectAttainableTenacity(modelOptions, prepared, requireSearchActive));
      }
      const supportFirst = options.strategies?.singleJobCandidateProjection === "on" ||
        (singleGcd ? [...fullPrepared.model.ranges.keys()].some(axis => axis !== fullPrepared.speedAttribute)
          : count(modelOptions.slots) * Math.max(1, modelOptions.foods.length) <= 16_000);
      if (supportFirst && !projectedDomain) projectedDomain = await applyProjection(
        projectSingleGcdIncumbent(modelOptions, prepared, requireSearchActive, initialMipStart, !singleGcd),
      );
      let priceDomainSize = count(modelOptions.slots);
      let pricedProjection = await projectSingleGcdPricedIncumbent(modelOptions, prepared, initialMipStart, requireSearchActive, !singleGcd);
      if (singleGcd && !supportFirst) {
        // If pricing already cut much of the domain, go directly to the
        // existing proof. Otherwise try the integer support on the full slots.
        const priced = pricedProjection?.options;
        if (!priced || (2 * priced.foods.length > modelOptions.foods.length && 3 * count(priced.slots) > 2 * count(modelOptions.slots))) {
          const support = projectSingleGcdIncumbent(modelOptions, prepared, requireSearchActive, initialMipStart);
          if (await applyProjection(support)) {
            projectedDomain = true;
            priceDomainSize = count(modelOptions.slots);
            pricedProjection = await projectSingleGcdPricedIncumbent(modelOptions, prepared, initialMipStart, requireSearchActive);
          }
        }
      }
      if (await applyProjection(pricedProjection)) {
        projectedDomain = true;
        if (priceDomainSize > DETAILED_PRICE_CANDIDATES && count(modelOptions.slots) <= DETAILED_PRICE_CANDIDATES) {
          await applyProjection(await projectSingleGcdPricedIncumbent(modelOptions, prepared, initialMipStart, requireSearchActive, !singleGcd));
        }
        const improved = await improveSeedWithoutAllocations(modelOptions, prepared, initialMipStart, requireSearchActive);
        if (improved) {
          initialMipStart = improved;
          await applyProjection(await projectSingleGcdPricedIncumbent(modelOptions, prepared, improved, requireSearchActive, !singleGcd));
        }
      }
    }
    if (integerEnumerationEnabled) {
      let certified = await certifiedSingleGcdModel(modelOptions, prepared, initialMipStart, fullOptions, fullPrepared,
        requireSearchActive, projectedDomain, !singleGcd);
      if (!certified && !singleGcd) certified = await certifySeparatedGcdTiers(fullOptions, fullPrepared, requireSearchActive);
      if (certified) {
        options = modelOptions = certified.options;
        prepared = certified.prepared;
        initialMipStart = certified.start;
        pricedEnumeration = certified.statistics;
      }
    }
    requireSearchActive();
    modelPreparationMs += performance.now() - projectionStarted;
  }
  const finalPrepared = prepared;
  const { model, groups, factorEvaluator, useDps, qByVariable,
    mainAttribute, weaponAttribute, detAttribute, tenAttribute, crtAttribute, dhtAttribute, speedAttribute } = finalPrepared;
  // Resource-budget bounds are an independent optional proof aid, not a child
  // of independent-coordinate pruning. In auto, retain the original size gate.
  const resourceBudgetAutomatic = candidateUpperBoundEnabled
    ? candidateUpperFactorsBySlot !== undefined
    : options.strategies?.candidateUpperBound === "off" && candidateUpperBoundCandidateCount >= 2_000;
  if (canonicalCandidateUpperBoundTrusted && options.equipmentAttributeExtractor === undefined &&
      options.constraints?.maxToughnessMode !== true && options.job !== "BLU" &&
      strategyEnabled(options.strategies, "resourceBudgetCandidateBounds", resourceBudgetAutomatic) &&
      (options.strategies?.resourceBudgetCandidateBounds === "on" || options.resourceBudgetCandidateProfile !== "disabled")) {
    const remainingAfterModelMs = workLimited ? Infinity : searchDeadline - performance.now() - 1_000;
    if (remainingAfterModelMs > 0) {
      const resourceBudgetStartedAt = performance.now();
      const resourceBudgetLimit = workLimited ? { maxWork: 2_000_000 } : Math.min(
        searchDeadline - 1_000,
        performance.now() + Math.min(250, Math.max(1, preparationBudgetBaseMs * 0.02)),
      );
      const resourceBudgetBounds = prepareResourceBudgetCandidateBounds(
        { ...modelOptions, slots: modelOptions.slots },
        model,
        groups,
        new Map([
          ["main", mainAttribute], ["weapon", weaponAttribute], ["det", detAttribute],
          ["ten", tenAttribute], ["crt", crtAttribute], ["dht", dhtAttribute], ["gcd", speedAttribute],
        ]),
        resourceBudgetLimit,
        workLimited ? checkPreparation : () => options.isCancelled?.() === true,
        options.strategies?.resourceBudgetCandidateBounds === "on",
      );
      const elapsedMs = performance.now() - resourceBudgetStartedAt;
      modelPreparationMs += elapsedMs;
      if (resourceBudgetBounds !== undefined) {
        resourceBudgetCandidateScoreUpperBySlot = resourceBudgetBounds.bySlot;
        resourceBudgetCandidateBound = {
          candidates: resourceBudgetBounds.candidateCount,
          supportCount: resourceBudgetBounds.supportCount,
          preparationMs: resourceBudgetBounds.elapsedMs,
        };
        if (isProfileTimingEnabled() && options.onSolverProgress !== undefined) {
          options.onSolverProgress({
            backend: "HiGHS",
            model: `${options.job}:resource_budget_candidate_bound`,
            kind: "log",
            message: `PROFILE ${JSON.stringify({
              phase: "resource-budget-candidate-upper-bound",
              job: options.job,
              profile: options.resourceBudgetCandidateProfile ?? "default",
              candidates: resourceBudgetBounds.candidateCount,
              supportCount: resourceBudgetBounds.supportCount,
              preparationMs: resourceBudgetBounds.elapsedMs,
            })}`,
          });
        }
      }
    }
  }
  if (!candidateUpperBoundEnabled && initialMipStart === undefined &&
      (seedHintsEnabled || strategyEnabled(options.strategies, "foodProductBound"))) {
    const greedyMipStartStartedAt = performance.now();
    initialMipStart = greedyMipStart(options, model, useDps,
      workLimited ? { maxEvaluations: 12_000 } : Math.min(searchDeadline, performance.now() + 100),
      workLimited ? checkPreparation : () => options.isCancelled?.() === true || timeLimitReached());
    greedyMipStartMs = performance.now() - greedyMipStartStartedAt;
  }
  let verifiedStart: { q: number; tenacity?: number; factors: IntegerDamageFactors } | undefined;
  if (initialMipStart !== undefined) {
    const completeHint = completeFeasibleMipStart(
      modelOptions,
      model,
      groups,
      factorEvaluator,
      initialMipStart,
      {
        main: mainAttribute,
        det: detAttribute,
        ten: tenAttribute,
        crt: crtAttribute,
        dht: dhtAttribute,
        gcd: speedAttribute,
      },
    );
    if (workLimited && completeHint !== initialMipStart.hint) {
      const factors = factorEvaluator(model.finalVariables.map(variable => completeHint.get(variable)!));
      if (factors) {
        const q = groups.reduce((sum, group) =>
          sum + group.classes.find(entry => completeHint.get(entry.variable) === 1)!.q, 0);
        const tenIndex = options.toughnessAttributeId === undefined ? undefined : model.idToIndex.get(options.toughnessAttributeId);
        verifiedStart = { q, factors, tenacity: tenIndex === undefined ? undefined : completeHint.get(model.finalVariables[tenIndex]!) };
      }
    }
    initialMipStart = { ...initialMipStart, hint: completeHint };
  }
  const optionalPreparationOptions = inheritCanonicalEvaluatorCandidateUpperBound(options,
    workLimited ? { ...modelOptions, isCancelled: checkPreparation } : modelOptions);
  const foodBound = prepareFoodProductBound(
    optionalPreparationOptions, prepared, initialMipStart,
    { deadline: workLimited ? Infinity : Math.min(searchDeadline, performance.now() + 500) },
  );
  foodProductBound = foodBound.statistics;
  modelPreparationMs += foodBound.statistics.elapsedMs;
  if (foodBound.rows.length > 0) model.rows.push(...foodBound.rows);
  if (isProfileTimingEnabled() && options.onSolverProgress !== undefined) {
    options.onSolverProgress({
      backend: "HiGHS", model: `${options.job}:food_product_bound`, kind: "log",
      message: `PROFILE ${JSON.stringify({ phase: "food-product-bound", job: options.job, ...foodProductBound })}`,
    });
  }
  const materiaPreparation = prepareMateriaFamilies(optionalPreparationOptions, workLimited ? { maxMs: Infinity } : undefined);
  modelPreparationMs += materiaPreparation.elapsedMs;
  const materiaFamilies = materiaModelFamilies(materiaPreparation, model);
  const materiaStatistics: NonNullable<ExactMipSearchStatistics["materiaFamilies"]> = {
    preparedFamilies: materiaFamilies.length, preparationPoints: materiaPreparation.points,
    rejectedGroups: materiaPreparation.rejectedGroups, preparationMs: materiaPreparation.elapsedMs, solveRequests: 0, requests: [],
  };
  if (isProfileTimingEnabled() && options.onSolverProgress !== undefined) options.onSolverProgress({
    backend: "HiGHS", model: `${options.job}:materia_families`, kind: "log",
    message: `PROFILE ${JSON.stringify({ phase: "materia-family-preparation", job: options.job,
      families: materiaFamilies.length, points: materiaPreparation.points, rejectedGroups: materiaPreparation.rejectedGroups,
      elapsedMs: materiaPreparation.elapsedMs, skipReason: materiaPreparation.skipReason })}`,
  });
  const initialStart = seedHintsEnabled ? initialMipStart?.hint : undefined;
  const { signatureBandGroups, isPossiblyFeasibleFactorTuple } =
    prepareSignatureFeasibility(options, prepared);
  const factorReachabilityEnabled = strategyEnabled(options.strategies, "factorReachability");
  const singleGcdBoundsEnabled = singleGcd && factorReachabilityEnabled;
  const mixedGcdBoundsEnabled = workLimited && candidateProjectionEnabled && factorReachabilityEnabled &&
    (modelOptions.constraints?.gcdChoices?.length ?? 0) > 1;
  let boundedBandGroups: typeof groups | undefined;
  const excludedBandClasses = new Set<string>();
  const excludedSignatures: string[][] = [];
  const toughnessIndex = options.toughnessAttributeId === undefined
    ? undefined
    : model.idToIndex.get(options.toughnessAttributeId);
  if (options.constraints?.maxToughnessMode === true && toughnessIndex === undefined) {
    throw new RangeError("最高坚韧模式需要配置坚韧属性 id");
  }
  throwIfCancelled(options.isCancelled);
  let solverRuns = 0;
  let solverWallMs = 0;
  let maximumSurrogate = Number.NEGATIVE_INFINITY;
  let nextSurrogate: number | undefined;
  let best: { result: LoadoutSearchResult; factors: IntegerDamageFactors; toughness?: number } | undefined;
  let maximumToughness: number | undefined;
  const solverName = "HiGHS";
  const solveModel = async (
    objective: Map<string, number>,
    phaseName: string,
    minimumSurrogate?: number,
  ): Promise<{ solution: LinearMipSolution; termination: "native-result" | "strict-improvement-infeasible" }> => {
    throwIfCancelled(options.isCancelled);
    const remainingMs = maxSearchMs === undefined
      ? undefined
      : maxSearchMs - (performance.now() - startedAt);
    if (remainingMs !== undefined && remainingMs <= 0) {
      throw new Error("精确 MIP 搜索达到时限，未完成最优性证明");
    }
    const rows = [...model.rows];
    const strictImprovementCandidateVariables = new Set<string>();
    if (phaseName === "exact_damage_band_feasibility" && best !== undefined &&
        options.job !== "BLU" && (candidateUpperFactorsBySlot !== undefined || resourceBudgetCandidateScoreUpperBySlot !== undefined)) {
      const incumbentLogScore = BigInt(factorObjectiveLogScore(best.factors, useDps));
      const roundingSlack = BigInt(groups.length);
      for (let slotIndex = 0; slotIndex < modelOptions.slots.length; slotIndex++) {
        const candidates = modelOptions.slots[slotIndex]!;
        const candidateBounds = candidateUpperFactorsBySlot?.[slotIndex];
        const resourceCandidateBounds = resourceBudgetCandidateScoreUpperBySlot?.[slotIndex];
        const variables = model.slotVariables[slotIndex]!;
        if (candidates.length !== variables.length) continue;
        for (let candidateIndex = 0; candidateIndex < candidates.length; candidateIndex++) {
          const candidate = candidates[candidateIndex]!;
          const upperFactors = candidateBounds?.get(candidate);
          const independentBoundProvesNoImprovement = upperFactors !== undefined &&
            candidateUpperBoundCannotImproveIncumbent(best.factors, upperFactors, useDps);
          const resourceScoreUpper = resourceCandidateBounds?.get(candidate);
          const resourceBoundProvesNoImprovement = resourceScoreUpper !== undefined &&
            resourceScoreUpper + roundingSlack < incumbentLogScore;
          if (!independentBoundProvesNoImprovement && !resourceBoundProvesNoImprovement) continue;
          strictImprovementCandidateVariables.add(variables[candidateIndex]!);
          if (resourceBoundProvesNoImprovement) {
            resourceBudgetCandidateUpperBoundCuts.add(variables[candidateIndex]!);
          }
        }
      }
      for (const variable of strictImprovementCandidateVariables) {
        incumbentCandidateUpperBoundCuts.add(variable);
      }
    }
    const solveBounds = strictImprovementCandidateVariables.size === 0 && excludedBandClasses.size === 0
      ? model.bounds
      : model.bounds.map((bound) => strictImprovementCandidateVariables.has(bound.name) || excludedBandClasses.has(bound.name)
        ? { ...bound, max: 0 }
        : bound);
    if (minimumSurrogate !== undefined) {
      const maximumOffset = groups.reduce((total, group) =>
        total + Math.max(...group.classes.map((factorClass) => factorClass.q)), 0);
      addRows(
        rows,
        "surrogate_band_cutoff",
        qByVariable,
        ">=",
        minimumSurrogate - maximumOffset,
      );
    }
    excludedSignatures.forEach((signature, index) => {
      addRows(rows, `nogood_${index}`, signature.map((variable) => [variable, 1] as const), "<=", signature.length - 1);
    });
    let hasStrictImprovementCover = false;
    if (phaseName === "exact_damage_band_feasibility" && best !== undefined &&
        firstSurrogate !== undefined && minimumSurrogate !== undefined &&
        canonicalCandidateUpperBoundTrusted && !useDps &&
        strategyEnabled(options.strategies, "factorReachability")) {
      const coverStartedAt = performance.now();
      const cover = prepareStrictImprovementCover({
        workOnly: workLimited,
        prepared: finalPrepared, rows, variables: solveBounds, incumbent: best.factors,
        gcdChoiceAttribute: options.speedAttributeId === undefined ? undefined : model.idToIndex.get(options.speedAttributeId),
        qMinimum: minimumSurrogate, qMaximum: firstSurrogate,
        checkActive: requireSearchActive,
      });
      signatureBandElapsedMs += performance.now() - coverStartedAt;
      requireSearchActive();
      if (cover.status === "covered" && cover.targetCount > 0) {
        rows.push(...cover.rows);
        hasStrictImprovementCover = true;
      }
    }
    throwIfCancelled(options.isCancelled);
    const solverCallStartedAt = performance.now();
    let materiaRequestStatistics: MateriaFamilyProjectionStatistics | undefined;
    requireSearchActive();
    const output = await solveIntegerModel({
      ...(workLimited ? { workLimitedPreparation: true } : {}),
      strategies: options.strategies,
      name: phaseName,
      objective,
      rows,
      variables: solveBounds,
      binaryVariables: model.binaryVars,
      integerVariables: model.generalVars,
      ...(materiaFamilies.length === 0 ? {} : { materiaFamilies,
        onMateriaFamilyProjection: (statistics: MateriaFamilyProjectionStatistics) => { materiaRequestStatistics = statistics; } }),
      isCancelled: options.isCancelled,
      timeLimitMs: maxSearchMs === undefined ? undefined : searchDeadline - performance.now(),
      ...(initialStart === undefined || excludedSignatures.length > 0
        ? {}
        : { solutionHint: initialStart }),
      ...(options.onSolverProgress === undefined
        ? {}
        : { onProgress: options.onSolverProgress }),
      ...(options.onSolverCallback === undefined ? {} : { onCallback: options.onSolverCallback }),
    });
    requireSearchActive();
    materiaStatistics.solveRequests++;
    if (materiaRequestStatistics !== undefined && materiaStatistics.requests.length < 64) materiaStatistics.requests.push(materiaRequestStatistics);
    solverWallMs += performance.now() - solverCallStartedAt;
    throwIfCancelled(options.isCancelled);
    solverRuns++;
    throwIfCancelled(options.isCancelled);
    if (output.Status === "Optimal") validateMipSolution(rows, solveBounds, output.Columns);
    options.onProgress?.(`${solverName} ${phaseName} 状态=${output.Status}；目标=${output.ObjectiveValue}`);
    requireSearchActive();
    return { solution: output, termination: hasStrictImprovementCover && output.Status === "Infeasible"
      ? "strict-improvement-infeasible" : "native-result" };
  };
  const setRange = (variable: string, minimum?: number, maximum?: number) => {
    addRangeConstraint(model.rows, `max_ten_${model.rows.length}`, variable, minimum, maximum);
  };

  if (options.constraints?.maxToughnessMode === true) {
    const tenVariable = model.finalVariables[toughnessIndex!]!;
    const { solution: phaseOne } = await solveModel(new Map([[tenVariable, 1]]), "maximum_tenacity");
    requireSearchActive();
    if (phaseOne.Status === "Infeasible") {
      if (verifiedStart) throw new Error("最高坚韧阶段的不可行报告与已核验配装矛盾");
      return undefined;
    }
    if (phaseOne.Status !== "Optimal") throw new Error(`最高坚韧阶段未证明最优：${phaseOne.Status}`);
    const maximumTenacity = phaseOne.Columns[tenVariable]?.Primal;
    if (!Number.isSafeInteger(maximumTenacity)) throw new Error("最高坚韧阶段返回了非整数解");
    if (verifiedStart?.tenacity !== undefined && maximumTenacity! < verifiedStart.tenacity) {
      throw new Error("求解器报告的最高坚韧低于已核验配装");
    }
    if (verifiedStart?.tenacity !== maximumTenacity) verifiedStart = undefined;
    if (workLimited) {
      const factors = factorEvaluator(model.finalVariables.map(variable => Math.round(phaseOne.Columns[variable]!.Primal)));
      if (!factors) throw new Error("最高坚韧阶段的配装无法计算伤害因子");
      let q = 0;
      for (const group of groups) {
        const chosen = group.classes.find(entry => (phaseOne.Columns[entry.variable]?.Primal ?? 0) > 0.5);
        if (!chosen) throw new Error(`最高坚韧阶段缺少因子组 ${group.name}`);
        q += chosen.q;
      }
      if (q !== factorObjectiveLogScore(factors, useDps)) throw new Error("最高坚韧阶段的选档代理分与正式因子不一致");
      verifiedStart = {
        q: Math.max(q, verifiedStart?.q ?? q),
        factors: verifiedStart && betterFactors(verifiedStart.factors, factors, useDps) ? verifiedStart.factors : factors,
        tenacity: maximumTenacity,
      };
    }
    maximumToughness = maximumTenacity;
    setRange(tenVariable, maximumTenacity, maximumTenacity);
    const candidateCount = modelOptions.slots.reduce((sum, slot) => sum + slot.length, 0);
    if (workLimited && verifiedStart && strategyEnabled(options.strategies, "singleJobCandidateProjection", candidateCount >= 512)) {
      const projectionStarted = performance.now();
      const projected = projectMaximumTenacityDomain(modelOptions, model, maximumTenacity!, requireSearchActive);
      modelPreparationMs += performance.now() - projectionStarted;
      const foodCount = modelOptions.foods.length;
      const retainedCount = projected?.slots.reduce((sum, slot) => sum + slot.length, 0) ?? candidateCount;
      const retainedFoodCount = projected?.foods.length ?? foodCount;
      const halved = (candidateCount > 0 && retainedCount * 2 <= candidateCount) ||
        (foodCount > 1 && retainedFoodCount * 2 <= foodCount);
      if (projected !== undefined && (retainedCount < candidateCount || retainedFoodCount < foodCount) &&
          strategyEnabled(options.strategies, "singleJobCandidateProjection", halved)) {
        for (const [slotIndex, variables] of model.slotVariables.entries()) {
          const chosen = variables.findIndex((variable) => (phaseOne.Columns[variable]?.Primal ?? 0) > 0.5);
          if (chosen < 0 || !projected.slots[slotIndex]!.includes(modelOptions.slots[slotIndex]![chosen]!)) {
            throw new Error("最高坚韧候选投影排除了已证明的装备见证");
          }
        }
        if (modelOptions.foods.length > 0) {
          const chosen = model.foodVariables.findIndex((variable) => (phaseOne.Columns[variable]?.Primal ?? 0) > 0.5);
          if (chosen < 0 || !projected.foods.includes(modelOptions.foods[chosen]!)) {
            throw new Error("最高坚韧候选投影排除了已证明的食物见证");
          }
        }
        requireSearchActive();
        emitProfileEvent(options.onSolverProgress, "HiGHS", `${options.job}:maximum_tenacity_domain`, "maximum-tenacity-domain", {
          candidatesBefore: candidateCount, candidatesAfter: retainedCount,
          foodsBefore: foodCount, foodsAfter: retainedFoodCount, maximumTenacity: maximumTenacity!,
        });
        const remainingMs = maxSearchMs === undefined ? undefined : searchDeadline - performance.now();
        if (remainingMs !== undefined && remainingMs <= 0) requireSearchActive();
        const childOptions = inheritCanonicalEvaluatorCandidateUpperBound(modelOptions, {
          ...modelOptions, ...projected,
          constraints: {
            ...modelOptions.constraints,
            maxToughnessMode: false,
            toughMin: Math.max(modelOptions.constraints?.toughMin ?? 0, maximumTenacity!),
          },
          ...(options.onSolverProgress === undefined ? {} : {
            onSolverProgress: (event: LinearMipProgress) => {
              if (event.model === `exact_search_${options.job}` &&
                  event.message?.startsWith('PROFILE {"phase":"exact-search-summary",')) return;
              options.onSolverProgress!(event);
            },
          }),
          ...(remainingMs === undefined ? {} : { maxSearchMs: remainingMs }),
        });
        const child = await findBestLoadoutExactMip(childOptions, true);
        requireSearchActive();
        if (child === undefined) throw new Error("最高坚韧投影后的搜索与已证明的可行见证矛盾");
        const finalAttributes = getAttributeVector(child.selection, child.food, options.attributeIds,
          options.equipmentAttributeExtractor, options.statIndexes);
        if (finalAttributes[toughnessIndex!] !== maximumTenacity) {
          throw new Error("最高坚韧投影后的配装与已证明的最大值不一致");
        }
        const childFactors = factorEvaluator(finalAttributes);
        if (childFactors === undefined) throw new Error("最高坚韧投影后的配装无法计算伤害因子");
        if (betterFactors(verifiedStart.factors, childFactors, useDps)) {
          throw new Error("最高坚韧投影后的精确目标低于原域已核验配装");
        }
        const childStatistics = child.statistics;
        solverRuns += childStatistics.solverRuns;
        modelPreparationMs += childStatistics.modelPreparationMs ?? 0;
        greedyMipStartMs += childStatistics.greedyMipStartMs ?? 0;
        solverWallMs += childStatistics.solverWallMs ?? 0;
        const childMateria = childStatistics.materiaFamilies;
        if (childMateria !== undefined) {
          materiaStatistics.preparedFamilies += childMateria.preparedFamilies;
          materiaStatistics.preparationPoints += childMateria.preparationPoints;
          materiaStatistics.rejectedGroups += childMateria.rejectedGroups;
          materiaStatistics.preparationMs += childMateria.preparationMs;
          materiaStatistics.solveRequests += childMateria.solveRequests;
          materiaStatistics.requests.push(...childMateria.requests.slice(0, 64 - materiaStatistics.requests.length));
        }
        // Compare unshifted, unscaled integer Q in both domains. The exact
        // winner and the highest-Q witness can be different loadouts.
        const minimumQ = Math.max(verifiedStart.q, factorObjectiveLogScore(childFactors, useDps));
        const childQ = childStatistics.maximumSurrogate;
        if (!Number.isSafeInteger(childQ) || childQ < minimumQ) {
          // Continue on the original fixed-tenacity model with both verified
          // lower bounds, which may come from different feasible points.
          verifiedStart = { q: minimumQ, factors: childFactors, tenacity: maximumTenacity };
        } else {
          const elapsedMs = performance.now() - startedAt;
          const statistics: ExactMipSearchStatistics = {
            ...childStatistics,
            elapsedMs,
            solverRuns,
            ...(isProfileTimingEnabled() ? {
              modelPreparationMs,
              greedyMipStartMs,
              solverWallMs,
              otherSearchMs: Math.max(0, elapsedMs - modelPreparationMs - greedyMipStartMs -
                solverWallMs - childStatistics.signatureBandElapsedMs),
            } : {}),
            materiaFamilies: materiaStatistics,
            memoryUsage: getMemoryUsageSnapshot(),
          };
          if (options.onSolverProgress !== undefined && isProfileTimingEnabled()) {
            options.onSolverProgress({
              backend: "HiGHS", model: `exact_search_${options.job}`, kind: "log",
              message: `PROFILE ${JSON.stringify({ phase: "exact-search-summary", job: options.job, ...statistics })}`,
            });
          }
          requireSearchActive();
          return { ...child, maximumToughness: maximumTenacity, statistics };
        }
      }
    }
  }

  const objective = new Map<string, number>();
  // q 是整数；采用二进制缩放可保持系数精确，并使目标步长为 1/65,536，
  // 其精度超过 HiGHS 默认 1e-6 MIP 容差的 15 倍。
  for (const [variable, coefficient] of qByVariable) {
    addTerm(objective, variable, coefficient / SURROGATE_OBJECTIVE_SCALE);
  }
  let firstSurrogate: number | undefined;
  let signatureBandChecks = 0;
  let signatureBandElapsedMs = 0;
  let signatureBandProof = false;
  let lastSignatureBandIncumbent: string | undefined;
  let lastSignatureBandMayContainBetter = true;
  // 得分是七个取整对数因子的总和，取整误差不超过因子数量。
  // 因此，签名得分若低于代理最优值超过此误差带，就不可能在精确因子比较中胜出。
  const errorBand = groups.length;
  while (true) {
    throwIfCancelled(options.isCancelled);
    if (firstSurrogate !== undefined && best !== undefined) {
      const incumbentKey = [
        best.factors.weaponDamage,
        best.factors.mainStat,
        best.factors.determination,
        best.factors.tenacity,
        best.factors.critical,
        best.factors.directHit,
        best.factors.gcdCentiseconds,
      ].join(":");
      if (incumbentKey !== lastSignatureBandIncumbent) {
        signatureBandChecks++;
        const bandStartedAt = performance.now();
        const incumbent = best.factors;
        const qMaximum = firstSurrogate;
        const qMinimum = qMaximum - errorBand;
        const checkBand = (remaining: typeof signatureBandGroups) => hasStrictlyBetterFactorCombination({
          groups: remaining,
          objective: useDps ? "dps" : "damage",
          incumbent,
          qMinimum,
          qMaximum,
          deadline: workLimited ? () => options.isCancelled?.() === true || timeLimitReached() : timeLimitReached,
          isPossiblyFeasible: isPossiblyFeasibleFactorTuple,
        });
        lastSignatureBandMayContainBetter = checkBand(boundedBandGroups ?? signatureBandGroups);
        if (lastSignatureBandMayContainBetter && singleGcdBoundsEnabled && signatureBandChecks === 1) {
          boundedBandGroups = prepareSingleGcdSignatureBound(modelOptions, prepared, qMinimum, requireSearchActive);
          if (boundedBandGroups !== undefined) {
            const retained = new Set(boundedBandGroups.flatMap((group) => group.classes.map((entry) => entry.variable)));
            for (const group of groups) for (const entry of group.classes) {
              if (!retained.has(entry.variable)) excludedBandClasses.add(entry.variable);
            }
            lastSignatureBandMayContainBetter = checkBand(boundedBandGroups);
          }
        }
        if (lastSignatureBandMayContainBetter && mixedGcdBoundsEnabled && signatureBandChecks === 1) {
          const pricedBand = prepareMixedGcdSignatureBound(modelOptions, prepared, qMinimum, requireSearchActive);
          const initialSignature = excludedSignatures[0]!;
          // The initial native optimum is a known in-band witness. A bound
          // that loses it cannot close the band.
          if (pricedBand?.every((group, index) => group.classes.some(entry => entry.variable === initialSignature[index]))) {
            lastSignatureBandMayContainBetter = checkBand(pricedBand);
          }
        }
        signatureBandElapsedMs += performance.now() - bandStartedAt;
        lastSignatureBandIncumbent = incumbentKey;
      }
      requireSearchActive();
      if (!lastSignatureBandMayContainBetter) {
        signatureBandProof = true;
        options.onProgress?.("签名带 BigInt 组合上界证明无更优伤害因子，跳过完整 MIP 带宽可行性求解");
        break;
      }
    }
    const { solution: output, termination } = firstSurrogate === undefined
      ? await solveModel(objective, "exact_damage_initial")
      : await solveModel(new Map(), "exact_damage_band_feasibility", firstSurrogate - errorBand);
    requireSearchActive();
    if (termination === "strict-improvement-infeasible") {
      // This proves only that the original constraints admit no strict damage
      // improvement in the band. It does not claim the whole band is infeasible.
      if (best === undefined || output.Status !== "Infeasible") throw new Error("严格改善覆盖缺少已核验下界或不可行证明");
      options.onProgress?.("严格改善因子覆盖在完整候选约束下不可行，已证明当前伤害最优");
      break;
    }
    if (output.Status === "Infeasible") {
      if (best === undefined) {
        if (workLimited && (verifiedStart || maximumToughness !== undefined)) {
          throw new Error("初始求解的不可行报告与已核验配装矛盾");
        }
        return undefined;
      }
      break;
    }
    if (output.Status !== "Optimal") throw new Error(`精确 MIP 搜索未证明最优：${output.Status}`);
    const selectedSignature: string[] = [];
    const selectedFactors: Partial<Record<keyof IntegerDamageFactors, number>> = {};
    let surrogate = 0;
    for (const group of groups) {
      let chosen: FactorClass | undefined;
      for (const factorClass of group.classes) {
        if ((output.Columns[factorClass.variable]?.Primal ?? 0) > 0.5) {
          chosen = factorClass;
          selectedSignature.push(factorClass.variable);
          break;
        }
      }
      if (chosen === undefined) throw new Error(`MIP 解缺少因子组 ${group.name}`);
      if (group.name === "weapon") selectedFactors.weaponDamage = chosen.value;
      if (group.name === "main") selectedFactors.mainStat = chosen.value;
      if (group.name === "det") selectedFactors.determination = chosen.value;
      if (group.name === "ten") selectedFactors.tenacity = chosen.value;
      if (group.name === "crt") selectedFactors.critical = chosen.value;
      if (group.name === "dht") selectedFactors.directHit = chosen.value;
      if (group.name === "gcd") selectedFactors.gcdCentiseconds = chosen.value;
      surrogate += chosen.q;
    }
    const selection = slotsForResultWithResistanceAllocations(
      modelOptions.slots,
      model.slotVariables,
      model.resistanceAllocationVariables,
      output.Columns,
    );
    const food = foodForResult(options.foods, model.foodVariables, output.Columns);
    const attributes = getAttributeVector(selection, food, options.attributeIds, options.equipmentAttributeExtractor, options.statIndexes);
    const rawAttributes = new Array<number>(options.attributeIds.length).fill(0);
    const attributeIndexes = new Map(options.attributeIds.map((id, index) => [id, index]));
    for (const equipment of selection) {
      const params = options.equipmentAttributeExtractor?.(equipment) ?? equipment.baseParams;
      for (const param of params) {
        const index = attributeIndexes.get(param.baseParamId);
        if (index !== undefined) rawAttributes[index] += param.value;
      }
      for (const allocation of equipment.resistanceAllocation ?? []) {
        const index = attributeIndexes.get(allocation.baseParamId);
        if (index !== undefined) rawAttributes[index] += allocation.value;
      }
    }
    for (let index = 0; index < options.attributeIds.length; index++) {
      const expectedRaw = rawAttributes[index]!;
      const expectedFinal = attributes[index]!;
      const mipRaw = Math.round(output.Columns[model.rawVariables[index]!]?.Primal ?? 0);
      const mipFinal = Math.round(output.Columns[model.finalVariables[index]!]?.Primal ?? 0);
      if (mipRaw !== expectedRaw || mipFinal !== expectedFinal) {
        throw new Error(
          `MIP 属性重建不一致：属性 ${options.attributeIds[index]}，装备=${mipRaw}/${expectedRaw}，含食物=${mipFinal}/${expectedFinal}`,
        );
      }
      const range = model.ranges.get(index);
      if (range !== undefined &&
          ((range.min !== undefined && expectedFinal < range.min) ||
           (range.max !== undefined && expectedFinal > range.max))) {
        throw new Error(`MIP 返回属性 ${options.attributeIds[index]}=${expectedFinal}，不满足约束范围`);
      }
    }
    const factors = factorEvaluator(attributes);
    if (factors === undefined) throw new Error("精确 MIP 返回的属性向量无法评估");
    for (const name of ["weaponDamage", "mainStat", "determination", "tenacity", "critical", "directHit", "gcdCentiseconds"] as const) {
      if (factors[name] !== selectedFactors[name]) {
        throw new Error(`MIP 因子与正式公式不一致：${name}=${selectedFactors[name]}，正式值=${factors[name]}`);
      }
    }
    const evaluation = options.evaluationFunction(attributes);
    if (evaluation === undefined || !Number.isFinite(evaluation.damage) || !Number.isFinite(evaluation.gcd)) {
      throw new Error("MIP 返回的配装无法计算伤害或 GCD");
    }
    assertRequestedGcd(factors.gcdCentiseconds, options.constraints, "精确 MIP");
    const candidate = { result: { selection, food, damage: evaluation.damage }, factors, toughness: toughnessIndex === undefined ? undefined : attributes[toughnessIndex] };
    if (maximumToughness !== undefined && candidate.toughness !== maximumToughness) {
      throw new Error(`最高坚韧阶段固定值不一致：${candidate.toughness}，预期 ${maximumToughness}`);
    }
    if (best === undefined || betterFactors(factors, best.factors, useDps)) best = candidate;
    if (firstSurrogate === undefined) {
      if (verifiedStart && surrogate < verifiedStart.q) {
        throw new Error("求解器报告的最优代理分低于已核验配装，无法确认最优性");
      }
      firstSurrogate = surrogate;
      maximumSurrogate = surrogate;
    } else {
      nextSurrogate = surrogate;
      if (surrogate > firstSurrogate || surrogate < firstSurrogate - errorBand) {
        throw new Error(`${solverName} 返回了不满足 surrogate 带宽约束的签名`);
      }
    }
    excludedSignatures.push(selectedSignature);
    options.onProgress?.(`精确候选已核验 ${excludedSignatures.length} 个；固定点上界=${surrogate}`);
    requireSearchActive();
  }
  requireSearchActive();
  if (best === undefined) return undefined;
  if (verifiedStart && betterFactors(verifiedStart.factors, best.factors, useDps)) {
    throw new Error("求解器报告的精确目标低于已核验配装，无法确认最优性");
  }
  const statistics = createStatistics();
  if (options.onSolverProgress !== undefined && isProfileTimingEnabled()) {
    options.onSolverProgress({
      backend: "HiGHS",
      model: `exact_search_${options.job}`,
      kind: "log",
      message: `PROFILE ${JSON.stringify({
        phase: "exact-search-summary",
        job: options.job,
        ...statistics,
      })}`,
    });
  }
  requireSearchActive();
  return {
    ...best.result,
    ...(options.constraints?.maxToughnessMode === true && best.toughness !== undefined
      ? { maximumToughness: best.toughness }
      : {}),
    statistics,
  };

  function createStatistics(): ExactMipSearchStatistics {
    const elapsedMs = performance.now() - startedAt;
    return {
      elapsedMs,
      ...(isProfileTimingEnabled() ? {
        modelPreparationMs,
        greedyMipStartMs,
        solverWallMs,
        otherSearchMs: Math.max(0,
          elapsedMs - modelPreparationMs - greedyMipStartMs - solverWallMs - signatureBandElapsedMs),
      } : {}),
      ...(candidateUpperBound === undefined ? {} : { candidateUpperBound }),
      ...(resourceBudgetCandidateBound === undefined ? {} : { resourceBudgetCandidateBound }),
      resourceBudgetCandidateCuts: resourceBudgetCandidateUpperBoundCuts.size,
      primaryResourceSupportsEnabled: prepared!.primaryResourceSupportsEnabled,
      ...(foodProductBound === undefined ? {} : { foodProductBound }),
      materiaFamilies: materiaStatistics,
      solverRuns,
      ...(pricedEnumeration && (singleGcd ? { singleGcdEnumeration: pricedEnumeration } : { variableGcdEnumeration: pricedEnumeration })),
      incumbentCandidateUpperBoundCuts: incumbentCandidateUpperBoundCuts.size,
      excludedSignatures: excludedSignatures.length,
      signatureBandChecks,
      signatureBandElapsedMs,
      signatureBandProof,
      ...(excludedBandClasses.size > 0 ? { singleGcdBandClassesRemoved: excludedBandClasses.size } : {}),
      variables: model!.bounds.length,
      constraints: model!.rows.length + excludedSignatures.length,
      reachableFactorClassesRemoved: prepared!.reachableFactorClassesRemoved,
      reachableAttributePruningSkipped: prepared!.reachableAttributePruningSkipped,
      reachableWeaponFactorClassesRemoved: prepared!.reachableWeaponFactorClassesRemoved,
      reachableWeaponPruningSkipped: prepared!.reachableWeaponPruningSkipped,
      maximumSurrogate: pricedEnumeration?.maximumQ ?? maximumSurrogate,
      nextSurrogate,
      memoryUsage: getMemoryUsageSnapshot(),
      ...(prepared!.conditionalResourceSupport === undefined
        ? {}
        : { conditionalResourceSupport: prepared!.conditionalResourceSupport }),
    };
  }
}
