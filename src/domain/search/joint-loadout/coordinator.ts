import { findBestJointFactorMip, type ExactMipResult } from "../loadout-finder-exact-mip.ts";
import { inheritCanonicalEvaluatorCandidateUpperBound } from "../exact-mip-candidate-upper-bound.ts";
import type { EquipInfo, FoodInfo } from "../types.ts";
import { equipmentIdentity } from "../equipment-identity.ts";
import { getMemoryUsageSnapshot } from "../memory-usage.ts";
import { throwIfCancelled } from "../cancellation.ts";
import type { HighsCallbackTrace, LinearMipProgress } from "../linear-mip.ts";
import { baselineWorkerLimit } from "../baseline-worker-policy.ts";
import { candidateResourceSupportProfile as chooseCandidateResourceSupportProfile } from "../candidate-resource-support-policy.ts";
import type { CommonChoice, FoodChoice, JobContext, JointLoadoutJobResultV3, JointLoadoutV3Options, JointLoadoutV3Result, MutableStatistics, Rational } from "./types.ts";
import { commonSlotIdentity, commonSlotIndex, equipmentForCommonSlot, projectEquipment } from "./shared-equipment.ts";
import { compareRational, createExactScorer, factorsForResult, integerDamageProduct, rational } from "./score.ts";
import { pruneCommonChoices, pruneCommonRingChoices } from "./candidate-dominance.ts";
import { foodIdentity, foodIdentityForOptional, hasFoodVariants, pruneSharedFoods } from "./shared-foods.ts";
import { makeJobOptions, minimumTimeLimit } from "./job-options.ts";
import { statisticsSnapshot } from "./statistics.ts";
import { snapshotDamageCoefficientGroups, snapshotDamageCoefficients } from "../../damage-coefficients.ts";
import { damageCoefficientPartitions } from "../exact-mip/damage-coefficient-partitions.ts";
import { prepareCandidates } from "./candidate-preparation.ts";
import { solveBaselines } from "./baselines.ts";
import { shouldPartitionJointGcds } from "./gcd-partitions.ts";
import { createRestrictedSearch } from "./restricted-search.ts";
import { createEquivalentAnchorSeedChoice, createSeedResults } from "./warm-start.ts";
import { findBestSharedStateLoadout } from "./shared-state-search.ts";
import { solveJointCoefficientPartitions } from "./coefficient-search.ts";
import { projectJointMaximumTenacityDomain } from "./maximum-tenacity-projection.ts";
import { findBestBoundedSharedKeyLoadout } from "./bounded-shared-key-search.ts";
import { emitProfileEvent } from "../core/diagnostics.ts";
import { normalizeSearchStrategies, strategyEnabled } from "../strategies.ts";
import type { JointMipTermination } from "../exact-mip/joint-types.ts";

const MAX_ACCEPTANCE_SEARCH_MS = 235_000;

const RSS_LIMIT_BYTES = 3.5 * 1024 * 1024 * 1024;
const MAX_JOINT_COEFFICIENT_COMBINATIONS = 64;

const jointMipProofDescriptions: Record<JointMipTermination, {
  outerBound: string; numericalLimitation: string; terminationReason: string;
}> = {
  "remaining-domain-infeasible": {
    outerBound: "独立最优基线限制各职业归一化比例不超过 1；完整共享模型保留所有可能严格改进当前 BigInt 有理数总和的签名，逐次验证并排除已访问签名",
    numericalLimitation: "HiGHS 的 Infeasible 仅针对排除已访问签名后的剩余必要改进域；独立基线和该不可行判定仍依赖求解器可信，不构成原完整域无解或独立形式化证书",
    terminationReason: "HiGHS 报告剩余必要改进域 Infeasible；已访问签名的原约束与精确目标均已复核，因此不存在优于当前合法 incumbent 的解",
  },
  "ratio-envelope-bound": {
    outerBound: "独立最优基线归一化后构造保守比例包络；其剩余目标上界以精确整数或有理数与当前 BigInt incumbent 比较",
    numericalLimitation: "比例上界与原配装精确得分分别复核；独立基线及参与比例上界的 HiGHS 判定仍依赖求解器可信，未提供独立形式化证书",
    terminationReason: "剩余域的保守比例包络上界不高于当前精确 BigInt incumbent，已证明不存在严格改进解",
  },
  "ratio-dual-bound": {
    outerBound: "完整共享模型的比例上界由 HiGHS MIP 对偶界保守还原缩放单位并取整，再与原归一化总和的 BigInt 有理数 incumbent 比较",
    numericalLimitation: "终止依赖保守转换后的 HiGHS 浮点对偶界和独立最优基线可信；模型行与原配装均已复核，但不是独立形式化证书",
    terminationReason: "HiGHS MIP 比例对偶上界不高于当前精确 BigInt incumbent，已证明不存在严格改进解",
  },
  "theoretical-score": {
    outerBound: "各职业独立最优基线分别给出归一化比例上界 1；原约束复核后的合法共享配装已达到全部基线之和",
    numericalLimitation: "当前可行点经原约束和 BigInt 目标复核，完成性来自独立基线的理论上界；FeasibleSignature 本身不提供原生最优证明，基线仍依赖 HiGHS 判定可信",
    terminationReason: "已达到各职业单独最优基线之和这一全局上界；终止依据是精确理论得分，而非可行点状态本身",
  },
  "exact-signatures": {
    outerBound: "当前必要改进域的共享投影与全部保留因子签名已完整覆盖；原目标使用 BigInt 整数乘积或有理数界进行比较",
    numericalLimitation: "完成性来自算法对必要改进域的完整签名覆盖与精确上界，不来自 HiGHS 对原完整模型的 Optimal 或 Infeasible；独立基线仍依赖求解器可信",
    terminationReason: "已完整枚举必要改进域的因子签名并以精确 BigInt 上界排除严格改进；当前合法 incumbent 经原始约束复核",
  },
  "exact-attributes": {
    outerBound: "当前必要改进域的共享属性投影与全部保留属性状态已完整覆盖；原目标使用 BigInt 整数乘积或有理数界进行比较",
    numericalLimitation: "完成性来自算法对必要改进域的完整属性状态覆盖与精确上界，不来自 HiGHS 对原完整模型的 Optimal 或 Infeasible；独立基线仍依赖求解器可信",
    terminationReason: "已完整枚举必要改进域的属性状态并以精确 BigInt 上界排除严格改进；当前合法 incumbent 经原始约束复核",
  },
};

/** 对给定的各职业候选执行精确联合搜索；超时时抛出错误，不返回未经证明的部分结果。 */
export async function findBestJointLoadoutV3(
  options: JointLoadoutV3Options,
): Promise<JointLoadoutV3Result | undefined> {
  const startedAt = performance.now();
  const strategies = normalizeSearchStrategies(options.strategies);
  const inputCandidateCount = options.jobs.reduce((total, job) => total +
    job.options.slots.reduce((slotTotal, slot) => slotTotal + slot.length, 0), 0);
  const candidateSupportProfile = chooseCandidateResourceSupportProfile(options.jobs.length, inputCandidateCount);
  // V3 领域自行持有职业包装对象，以便精确剪枝能释放完整候选数组，
  // 同时不修改调用方提供的对象。
  const ownedOptions: JointLoadoutV3Options = {
    ...options,
    strategies,
    jobs: options.jobs.map((job) => {
      const fullDomain = inheritCanonicalEvaluatorCandidateUpperBound(job.options, {
        ...job.options,
        damageCoefficientGroups: snapshotDamageCoefficientGroups(job.options.damageCoefficientGroups),
        damageCoefficients: snapshotDamageCoefficients(job.options.damageCoefficients),
        strategies,
        candidateResourceSupportProfile: job.options.candidateResourceSupportProfile ?? candidateSupportProfile,
      });
      if (!fullDomain.damageCoefficientGroups?.length) return { ...job, options: fullDomain };
      const partitions = damageCoefficientPartitions(fullDomain);
      return { ...job, options: partitions.length === 1 ? partitions[0]! : fullDomain };
    }),
  };
  options = ownedOptions;
  const requestedMs = options.maxSearchMs;
  if (requestedMs !== undefined && (!Number.isFinite(requestedMs) || requestedMs <= 0)) {
    throw new RangeError("V3 maxSearchMs 必须是正有限数");
  }
  const timeLimitMs = requestedMs === undefined
    ? undefined
    : requestedMs === Number.MAX_SAFE_INTEGER
      ? requestedMs
      : Math.min(requestedMs, MAX_ACCEPTANCE_SEARCH_MS);
  const deadline = timeLimitMs === undefined ? Number.POSITIVE_INFINITY : startedAt + timeLimitMs;
  const remainingTimeLimit = () =>
    timeLimitMs === undefined ? undefined : Math.floor(deadline - performance.now());
  const remainingWorkerTimeLimit = () => remainingTimeLimit() ?? Number.MAX_SAFE_INTEGER;
  const objective = options.objective;
  if (objective !== "damage" && objective !== "dps") {
    throw new RangeError("V3 objective 必须是 damage 或 dps");
  }
  if (options.foodStrategy !== "shared" && options.foodStrategy !== "independent") {
    throw new RangeError("V3 foodStrategy 必须是 shared 或 independent");
  }
  const requestedCacheLimit = options.cacheLimit ?? 2048;
  if (!Number.isSafeInteger(requestedCacheLimit) || requestedCacheLimit < 0 || requestedCacheLimit > 50_000) {
    throw new RangeError("V3 cacheLimit 必须是 0 到 50000 之间的整数");
  }
  const cacheLimit = strategyEnabled(strategies, "restrictedResultReuse") ? requestedCacheLimit : 0;
  if (options.jobs.length === 0) throw new RangeError("V3 至少需要一个职业");
  const baselineConcurrency = baselineWorkerLimit(options.jobs.length, inputCandidateCount);
  const cancellationRequested = () => options.isCancelled?.() === true ||
    options.jobs.some((job) => job.options.isCancelled?.() === true);

  const mutable: MutableStatistics = {
    outerNodes: 0,
    completeNodes: 0,
    upperBoundPrunes: 0,
    relaxedOptimaAttained: 0,
    innerSolves: 0,
    parentResultReuses: 0,
    cacheHits: 0,
    cacheMisses: 0,
    cacheEntries: 0,
  };
  const assertWithinBudget = (stage: string) => {
    throwIfCancelled(cancellationRequested);
    if (timeLimitMs !== undefined && performance.now() >= deadline) {
      throw new Error(`V3 搜索超过 ${timeLimitMs}ms，未完成最优性证明（${stage}）；未返回近似结果`);
    }
    const memory = getMemoryUsageSnapshot();
    if (memory.rssBytes !== undefined && memory.rssBytes > RSS_LIMIT_BYTES) {
      throw new Error(`V3 RSS 达到 3.5 GiB 限制（${stage}）；未返回近似结果`);
    }
  };

  const prepared = prepareCandidates(options, assertWithinBudget);
  if (prepared === undefined) {
    assertWithinBudget("候选准备");
    return undefined;
  }
  const { contexts, commonSlotProjections, preserveCommonSlotIndexes, commonChoicesByName, foodChoices } = prepared;
  const ambiguousSharedFoods = options.foodStrategy === "shared" && foodChoices.some(hasFoodVariants);
  const hasVaryingCoefficients = contexts.some(({ job }) => (job.options.damageCoefficientGroups?.length ?? 0) > 0);
  const nontrivialSharedSlots = options.commonSlots.filter((name) => commonChoicesByName.get(name)!.length > 1).length;
  const splitGcdChoices = !ambiguousSharedFoods && shouldPartitionJointGcds(options, nontrivialSharedSlots);
  const partitionForJointMip = (hasVaryingCoefficients || splitGcdChoices) && !ambiguousSharedFoods &&
    nontrivialSharedSlots > 0 &&
    contexts.every(({ job }) => job.options.maxSearchMs === undefined ||
      (timeLimitMs !== undefined && job.options.maxSearchMs >= timeLimitMs)) &&
    contexts.reduce((total, { job }) => total * damageCoefficientPartitions(job.options).length, 1) <=
      MAX_JOINT_COEFFICIENT_COMBINATIONS;

  if (!await solveBaselines({
    options, contexts, preserveCommonSlotIndexes, objective, mutable,
    assertWithinBudget, remainingTimeLimit, remainingWorkerTimeLimit, timeLimitMs,
    cancellationRequested, baselineConcurrency, partitionForJointMip, splitGcdChoices: splitGcdChoices && partitionForJointMip,
  })) {
    assertWithinBudget("单职业基线");
    return undefined;
  }

  if (strategyEnabled(strategies, "candidateDominance") && options.factorizedSharedRingPair) {
    const ringChoices = commonChoicesByName.get("ring");
    const ring2Choices = commonChoicesByName.get("ring2");
    if (ringChoices !== undefined && ring2Choices !== undefined) {
      const prunedRingChoices = pruneCommonRingChoices(
        ringChoices,
        ring2Choices,
        contexts,
        () => assertWithinBudget("共享戒指 Pareto 剪枝"),
      );
      const prunedRing2Choices = pruneCommonRingChoices(
        ring2Choices,
        ringChoices,
        contexts,
        () => assertWithinBudget("共享戒指 Pareto 剪枝"),
      );
      commonChoicesByName.set("ring", prunedRingChoices);
      commonChoicesByName.set("ring2", prunedRing2Choices);
      const candidateCountBefore = ringChoices.length + ring2Choices.length;
      const candidateCountAfter = prunedRingChoices.length + prunedRing2Choices.length;
      if (candidateCountAfter < candidateCountBefore) {
        options.onProgress?.(
          `V3：共享戒指 Pareto 剪枝 ${candidateCountBefore}→${candidateCountAfter} 个槽位候选`,
        );
      }
    }
  }
  for (const [name, choices] of commonChoicesByName) {
    if (!strategyEnabled(strategies, "candidateDominance")) break;
    if (options.factorizedSharedRingPair && (name === "ring" || name === "ring2")) continue;
    commonChoicesByName.set(name, pruneCommonChoices(
      name,
      choices,
      contexts,
      commonSlotProjections,
      () => assertWithinBudget("通用装备等价剪枝"),
    ));
  }
  if (options.foodStrategy === "shared") {
    if (strategyEnabled(strategies, "candidateDominance")) foodChoices.splice(0, foodChoices.length, ...pruneSharedFoods(
      foodChoices,
      contexts,
      () => assertWithinBudget("通用食物等价剪枝"),
    ));
    const matchingBaselineCount = (choice: FoodChoice) => contexts.reduce((count, context) =>
      count + Number(choice.key === foodIdentityForOptional(context.optimum.food)), 0);
    foodChoices.sort((left, right) => matchingBaselineCount(right) - matchingBaselineCount(left));
  }

  const slotOrder = [...options.commonSlots].sort((left, right) =>
    commonChoicesByName.get(left)!.length - commonChoicesByName.get(right)!.length ||
    options.commonSlots.indexOf(left) - options.commonSlots.indexOf(right));
  const slotOrderIndex = new Map(slotOrder.map((name, index) => [name, index]));
  for (const name of options.commonSlots) {
    const choices = commonChoicesByName.get(name)!;
    const baselineKeys = contexts.map((context) => commonSlotIdentity(
      context, context.optimum.selection, name, commonSlotProjections,
    ));
    choices.sort((left, right) => {
      const leftMatches = baselineKeys.reduce((count, key) => count + Number(left.key === key), 0);
      const rightMatches = baselineKeys.reduce((count, key) => count + Number(right.key === key), 0);
      return rightMatches - leftMatches;
    });
  }

  let best: {
    score: Rational;
    commonEquipments: Record<string, EquipInfo>;
    jobResults: Record<string, ExactMipResult>;
  } | undefined;
  let stopAtProvenCeiling = false;

  const { cache, refineSeedCandidates, refineSeedJobs } = createRestrictedSearch({
    options, contexts, commonSlotProjections, objective, mutable, cacheLimit,
    assertWithinBudget, remainingTimeLimit, remainingWorkerTimeLimit, timeLimitMs,
    cancellationRequested, baselineConcurrency,
    exactScore: (results) => exactScore(results),
    updateBest: (score, results) => updateBest(score, results),
    isAtProvenCeiling: () => stopAtProvenCeiling,
  });

  const exactScore = createExactScorer(contexts, objective);

  const updateBest = (
    score: Rational,
    results: readonly ExactMipResult[],
  ) => {
    for (let index = 0; index < contexts.length; index++) {
      const context = contexts[index]!;
      if (!context.active) continue;
      const factors = factorsForResult(context, results[index]!);
      const product = integerDamageProduct(factors);
      const exceedsBaseline = objective === "dps"
        ? product * BigInt(context.optimumGcd) > context.optimumProduct * BigInt(factors.gcdCentiseconds)
        : product > context.optimumProduct;
      if (exceedsBaseline) {
        throw new Error(`职业 ${context.job.id} 的可行目标超过独立最优基线；未返回未经证明的联合结果`);
      }
    }
    if (best !== undefined && compareRational(score, best.score) <= 0) return;
    if (options.foodStrategy === "shared" && results.some(({ food }) =>
      foodIdentityForOptional(food) !== foodIdentityForOptional(results[0]!.food))) {
      throw new Error("内部错误：各职业候选结果的共享食物不一致");
    }
    const commonEquipments: Record<string, EquipInfo> = {};
    for (const name of options.commonSlots) {
      const firstContext = contexts[0]!;
      const selected = equipmentForCommonSlot(firstContext, results[0]!.selection, name, commonSlotProjections);
      const selectedKey = equipmentIdentity(selected);
      for (let index = 1; index < contexts.length; index++) {
        const context = contexts[index]!;
        const other = equipmentForCommonSlot(context, results[index]!.selection, name, commonSlotProjections);
        if (equipmentIdentity(other) !== selectedKey) {
          throw new Error(`内部错误：共享槽位 ${name} 在候选结果中不一致`);
        }
      }
      commonEquipments[name] = selected;
    }
    best = {
      score,
      commonEquipments,
      jobResults: Object.fromEntries(contexts.map((context, index) => [context.job.id, results[index]!])),
    };
    const activeCount = contexts.reduce((count, context) => count + Number(context.active), 0);
    const ceiling = rational(BigInt(activeCount), 1n);
    if (options.onProgress !== undefined) {
      const approximate = Number(score.numerator) / Number(score.denominator);
      const scoreLabel = Number.isFinite(approximate)
        ? approximate.toPrecision(10)
        : `${score.numerator}/${score.denominator}`;
      options.onProgress(
        `V3 incumbent 更新：归一化目标=${scoreLabel}；外层节点=${mutable.outerNodes}；内层 MIP=${mutable.innerSolves}；耗时=${Math.round(performance.now() - startedAt)}ms`,
      );
    }
    if (compareRational(score, ceiling) === 0) stopAtProvenCeiling = true;
  };

  const seedResultsFor = createSeedResults({
    options, contexts, commonSlotProjections,
  });
  const scoreSeed = (
    fixed: ReadonlyMap<string, CommonChoice>,
    foodChoice: FoodChoice | undefined,
  ): Rational | undefined => {
    const results = seedResultsFor(fixed, foodChoice);
    return results === undefined ? undefined : exactScore(results);
  };

  let jointFactorProof = false;
  let jointInnerSolverStatus: JointLoadoutV3Result["proof"]["innerSolverStatus"] = "Optimal";
  let jointMipTermination: JointMipTermination | undefined;
  let exactSharedDomainProof = false;
  let exactStateProof = false;
  let coefficientPartitionProof = false;
  const sharedStates = await findBestSharedStateLoadout({
    // State search currently models one effect per physical key. Ambiguous key
    // domains use the complete restricted branch search below instead.
    options: ambiguousSharedFoods
      ? { ...options, strategies: { ...strategies, sharedStateSearch: "off" } }
      : options,
    contexts, commonChoicesByName, foodChoices, projections: commonSlotProjections,
    assertWithinBudget, remainingTimeLimit,
  });
  emitProfileEvent(contexts[0]?.job.options.onSolverProgress, "HiGHS", "joint:shared-state-search",
    "exact-shared-state-search", {
      ...Object.fromEntries(Object.entries(sharedStates.statistics)
        .filter((entry): entry is [string, string | number] => typeof entry[1] === "string" || typeof entry[1] === "number")),
      resourcePriceDiagnostics: JSON.stringify(sharedStates.statistics.resourcePriceDiagnostics),
    });
  assertWithinBudget("共享状态搜索复核");
  mutable.exactSharedStateSearch = sharedStates.statistics;
  mutable.outerNodes += sharedStates.statistics.states;
  mutable.upperBoundPrunes += sharedStates.statistics.resourcePrunes;
  if (sharedStates.results !== undefined) updateBest(exactScore(sharedStates.results), sharedStates.results);
  if (sharedStates.status === "complete-infeasible") return undefined;
  if (sharedStates.status === "complete-feasible") {
    if (sharedStates.results === undefined) throw new Error("完整共享状态证明缺少可行见证");
    exactStateProof = true;
    jointInnerSolverStatus = "ExactStateEnumeration";
    mutable.completeNodes++;
  }
  const hasOnlyOneCommonAssignment = options.commonSlots.length > 0 &&
    options.commonSlots.every((name) => commonChoicesByName.get(name)!.length === 1);
  if (exactStateProof) {
    // The bounded attempt completed its whole domain (or reached the certified
    // independent-baseline ceiling), so no floating joint MIP is required.
  } else if ((!hasVaryingCoefficients || partitionForJointMip) && !ambiguousSharedFoods &&
    contexts.every((context) => context.active) && options.commonSlots.length > 0 &&
    !hasOnlyOneCommonAssignment) {
    const seedCandidates: {
      key: string;
      fixed: Map<string, CommonChoice>;
      foodChoice: FoodChoice | undefined;
      score: Rational | undefined;
      anchorId: string;
    }[] = [];
    const seedCandidateKeys = new Set<string>();
    const addSeedCandidate = (
      fixed: Map<string, CommonChoice>,
      foodChoice: FoodChoice | undefined,
      anchorId: string,
    ) => {
      const key = `${[...fixed].map(([name, choice]) => `${name}=${choice.key}`).join(";")}` +
        `|food=${foodChoice?.key ?? "independent"}`;
      if (seedCandidateKeys.has(key)) return;
      seedCandidateKeys.add(key);
      seedCandidates.push({ key, fixed, foodChoice, score: scoreSeed(fixed, foodChoice), anchorId });
    };
    const equivalentAnchorSeedChoice = createEquivalentAnchorSeedChoice({
      options, contexts, commonChoicesByName, commonSlotProjections,
      checkBudget: () => assertWithinBudget("联合热启动同属性候选"),
    });
    for (const anchor of contexts) {
      if (!strategyEnabled(strategies, "feasibleSeeds")) break;
      assertWithinBudget("联合热启动评分");
      const initialFixed = new Map<string, CommonChoice>();
      for (const name of options.commonSlots) {
        const key = commonSlotIdentity(anchor, anchor.optimum.selection, name, commonSlotProjections);
        const choices = commonChoicesByName.get(name)!;
        initialFixed.set(name, choices.find((choice) => choice.key === key) ??
          equivalentAnchorSeedChoice?.(anchor, name, initialFixed) ?? choices[0]!);
      }
      const initialFood = foodChoices.find((choice) =>
        choice.key === foodIdentityForOptional(anchor.optimum.food)) ?? foodChoices[0];
      const foodChoice = options.foodStrategy === "shared" ? initialFood : undefined;
      if (partitionForJointMip) {
        const transferred = seedResultsFor(initialFixed, foodChoice, anchor);
        if (transferred !== undefined) updateBest(exactScore(transferred), transferred);
        if (stopAtProvenCeiling) break;
      }
      addSeedCandidate(initialFixed, foodChoice, anchor.job.id);
    }
    const fullSeedCandidateCount = options.commonSlots.reduce((product, name) =>
      product * BigInt(commonChoicesByName.get(name)!.length), 1n) *
      BigInt(options.foodStrategy === "shared" ? foodChoices.length : 1);
    const fullSeedCandidateLimit = 5_000n;
    if (!stopAtProvenCeiling && strategyEnabled(strategies, "feasibleSeeds") && fullSeedCandidateCount <= fullSeedCandidateLimit) {
      const current = new Map<string, CommonChoice>();
      let visited = 0;
      const visitSharedChoices = (slotIndex: number) => {
        if ((visited++ & 255) === 0) assertWithinBudget("联合热启动枚举");
        if (slotIndex === options.commonSlots.length) {
          const foods = options.foodStrategy === "shared" ? foodChoices : [undefined];
          for (const foodChoice of foods) addSeedCandidate(currentCopy(), foodChoice, "shared-choice-enumeration");
          return;
        }
        const name = options.commonSlots[slotIndex]!;
        for (const choice of commonChoicesByName.get(name)!) {
          current.set(name, choice);
          visitSharedChoices(slotIndex + 1);
        }
        current.delete(name);
      };
      const currentCopy = () => new Map(current);
      visitSharedChoices(0);
    }
    seedCandidates.sort((left, right) => {
      if (left.score !== undefined && right.score === undefined) return -1;
      if (left.score === undefined && right.score !== undefined) return 1;
      if (left.score !== undefined && right.score !== undefined) {
        const comparison = compareRational(right.score, left.score);
        if (comparison !== 0) return comparison;
      }
      return left.anchorId.localeCompare(right.anchorId);
    });
    const exactSharedAssignmentLimit = 8n;
    const canProveBySharedEnumeration = fullSeedCandidateCount <= exactSharedAssignmentLimit &&
      BigInt(seedCandidates.length) === fullSeedCandidateCount;
    const seedLimit = canProveBySharedEnumeration
      ? seedCandidates.length
      : Math.min(seedCandidates.length, 2);
    options.onProgress?.(
      `V3：共享候选组合估分 ${fullSeedCandidateCount.toString()} 个（枚举上限 ${fullSeedCandidateLimit}）；` +
      `热启动候选 ${seedCandidates.length} 个，精确尝试 ${seedLimit} 个` +
      (canProveBySharedEnumeration ? "；组合数较少，逐个精确求解并完成外层证明" : ""),
    );
    if (canProveBySharedEnumeration) {
      for (const seed of seedCandidates) {
        if (stopAtProvenCeiling) break;
        mutable.outerNodes++;
        const directResults = seedResultsFor(seed.fixed, seed.foodChoice);
        if (directResults !== undefined) updateBest(exactScore(directResults), directResults);
        if (!stopAtProvenCeiling) {
          const candidateResults = await refineSeedJobs(
            directResults,
            seed.fixed,
            seed.foodChoice,
            contexts.map((_, index) => index),
          );
          if (directResults !== undefined && candidateResults.some((result) => result === undefined)) {
            throw new Error("共享热启动与受限精确子问题的可行性不一致");
          }
          mutable.completeNodes++;
          if (candidateResults.every((result): result is ExactMipResult => result !== undefined)) {
            updateBest(exactScore(candidateResults), candidateResults);
          }
        }
      }
      exactSharedDomainProof = true;
    } else {
      const useDirectJointWarmStart = contexts.length >= 4;
      if (useDirectJointWarmStart) {
        for (const seed of seedCandidates.slice(0, seedLimit)) {
          const directResults = seedResultsFor(seed.fixed, seed.foodChoice);
          if (directResults !== undefined) {
            updateBest(exactScore(directResults), directResults);
            const weakestJobs = contexts.map((context, index) => {
              const factors = factorsForResult(context, directResults[index]!);
              const product = integerDamageProduct(factors);
              const ratio = objective === "dps"
                ? rational(product * BigInt(context.optimumGcd),
                    BigInt(factors.gcdCentiseconds) * context.optimumProduct)
                : rational(product, context.optimumProduct);
              return { context, index, ratio };
            }).sort((left, right) => compareRational(left.ratio, right.ratio));
            const refineCount = Math.min(4, contexts.length);
            if (!stopAtProvenCeiling) {
              const refinedResults = await refineSeedJobs(
                directResults,
                seed.fixed,
                seed.foodChoice,
                weakestJobs.slice(0, refineCount).map(({ index }) => index),
              );
              if (refinedResults.every((result): result is ExactMipResult => result !== undefined)) {
                updateBest(exactScore(refinedResults), refinedResults);
              }
            }
            continue;
          }
          const candidateResults = await refineSeedJobs(
            undefined,
            seed.fixed,
            seed.foodChoice,
            contexts.map((_, index) => index),
          );
          if (candidateResults.every((result): result is ExactMipResult => result !== undefined)) {
            updateBest(exactScore(candidateResults), candidateResults);
          }
          if (stopAtProvenCeiling) break;
        }
      } else {
        const seedsToRefine: {
          seed: (typeof seedCandidates)[number];
          directResults: ExactMipResult[] | undefined;
        }[] = [];
        for (const seed of seedCandidates.slice(0, seedLimit)) {
          const directResults = seedResultsFor(seed.fixed, seed.foodChoice);
          if (directResults !== undefined) updateBest(exactScore(directResults), directResults);
          seedsToRefine.push({ seed, directResults });
          if (stopAtProvenCeiling) break;
        }
        if (!stopAtProvenCeiling && seedsToRefine.length > 0) {
          const refinedBySeed = await refineSeedCandidates(seedsToRefine.map(({ seed, directResults }) => ({
            initialResults: directResults,
            fixed: seed.fixed,
            foodChoice: seed.foodChoice,
            jobIndexes: contexts.map((_, index) => index),
          })));
          for (const refinedResults of refinedBySeed) {
            if (refinedResults.every((result): result is ExactMipResult => result !== undefined)) {
              updateBest(exactScore(refinedResults), refinedResults);
            }
          }
        }
      }
    }
    const initialResults = best === undefined ? [] : contexts.map((context) => best!.jobResults[context.job.id]!);
    const remainingMs = remainingTimeLimit();
    const onSolverProgress = contexts[0]!.job.options.onSolverProgress;
    const onSolverCallback = options.onSolverCallback ?? contexts[0]!.job.options.onSolverCallback;
    const jointOptions = {
      jobs: contexts.map((context) => {
        const jobOptions = makeJobOptions(
          context, new Map(), commonSlotProjections, undefined, remainingMs, objective, cancellationRequested,
        );
        const slots = [...jobOptions.slots];
        for (const name of options.commonSlots) {
          const slotIndex = commonSlotIndex(context, name, commonSlotProjections);
          const slotCandidates = slots[slotIndex]!;
          const completeRingPairSlot = commonSlotProjections.get(name) === undefined &&
            slotCandidates.length > 0 &&
            slotCandidates.every((equipment) =>
              Array.isArray((equipment as EquipInfo & { ringEquips?: readonly EquipInfo[] }).ringEquips));
          // 联合 MIP 可以将完整戒指对笛卡尔候选域拆分为两个单选槽位。
          // 保留完整输入域，使验证能先确认候选完整，再添加唯一物品约束行。
          if (completeRingPairSlot) continue;
          const allowedKeys = new Set(commonChoicesByName.get(name)!.map((choice) => choice.key));
          slots[slotIndex] = slotCandidates.filter((equipment) =>
            allowedKeys.has(equipmentIdentity(projectEquipment(equipment, commonSlotProjections.get(name)))));
        }
        const jointJobOptions = inheritCanonicalEvaluatorCandidateUpperBound(jobOptions, {
          ...jobOptions,
          slots,
          foods: options.foodStrategy === "shared"
            ? foodChoices.map((choice) => choice.foods.get(context.job.id)).filter((food): food is FoodInfo => food !== undefined)
            : jobOptions.foods,
        });
        return {
          id: context.job.id,
          slotNames: context.job.slotNames,
          baseline: factorsForResult(context, context.optimum),
          options: jointJobOptions,
        };
      }),
      commonSlots: options.commonSlots,
      ...(options.commonSlotProjections === undefined
        ? {}
        : { commonSlotProjections: options.commonSlotProjections }),
      sharedFood: options.foodStrategy === "shared",
      equipmentIdentity,
      foodIdentity,
      objective,
      strategies,
      ...(options.factorizedSharedRingPair ? { canonicalSharedRingPair: true } : {}),
      ...(options.ratioUpperPairPolicy === undefined
        ? {}
        : { ratioUpperPairPolicy: options.ratioUpperPairPolicy }),
      ...(initialResults.length === contexts.length ? { initialResults } : {}),
      maxSearchMs: remainingMs,
      ...(onSolverProgress === undefined ? {} : {
        onSolverProgress: (event: LinearMipProgress) => onSolverProgress({ ...event, model: `joint:${event.model}` }),
      }),
      ...(onSolverCallback === undefined ? {} : {
        onSolverCallback: (event: HighsCallbackTrace) => onSolverCallback({ ...event, model: `joint:${event.model}` }),
      }),
      ...(options.onProgress === undefined ? {} : { onProgress: options.onProgress }),
      isCancelled: cancellationRequested,
    };
    const requiresJointSolve = !stopAtProvenCeiling && !exactSharedDomainProof;
    if (requiresJointSolve && partitionForJointMip) {
      await solveJointCoefficientPartitions({
        model: jointOptions, contexts, projections: commonSlotProjections, exactScore, updateBest, mutable,
        incumbent: () => best && { score: best.score, results: contexts.map(({ job }) => best!.jobResults[job.id]!) },
        onProgress: options.onProgress, baselineExecutor: options.baselineExecutor, baselineConcurrency, splitGcdChoices,
        remainingTimeLimit, assertWithinBudget,
      });
      coefficientPartitionProof = true;
    } else {
      let joint: Awaited<ReturnType<typeof findBestJointFactorMip>>;
      if (requiresJointSolve) {
        const projected = projectJointMaximumTenacityDomain(jointOptions, contexts,
          () => assertWithinBudget("联合最高坚韧投影"));
        assertWithinBudget("联合最高坚韧投影");
        const keyed = projected === undefined ? undefined : await findBestBoundedSharedKeyLoadout(projected, contexts,
          () => assertWithinBudget("共享装备身份条件证明"), remainingTimeLimit);
        if (keyed === undefined) {
          const remaining = remainingTimeLimit();
          joint = await findBestJointFactorMip({
            ...(projected ?? jointOptions),
            maxSearchMs: minimumTimeLimit(jointOptions.maxSearchMs, remaining),
          });
        } else {
          exactSharedDomainProof = true;
          mutable.outerNodes += keyed.sharedKeys;
          mutable.upperBoundPrunes += keyed.prunedKeys;
          mutable.innerSolves += keyed.innerSolves;
          mutable.completeNodes++;
          if (keyed.results !== undefined) updateBest(exactScore(keyed.results), keyed.results);
        }
      }
      assertWithinBudget("联合因子模型复核");
      if (requiresJointSolve && !exactSharedDomainProof && joint === undefined && best !== undefined) {
        throw new Error("联合因子模型未找到解，与已有可行配装矛盾");
      }
      if (joint !== undefined) {
        jointInnerSolverStatus = joint.innerSolverStatus;
        jointMipTermination = joint.termination;
        mutable.innerSolves += joint.solverRuns;
        mutable.completeNodes++;
        updateBest(exactScore(joint.results), joint.results);
      }
      jointFactorProof = joint !== undefined;
    }
  } else {
    for (const foodChoice of foodChoices) {
      if (stopAtProvenCeiling) break;
      const fixed = hasOnlyOneCommonAssignment
        ? new Map(options.commonSlots.map((name) => [name, commonChoicesByName.get(name)![0]!]))
        : new Map<string, CommonChoice>();
      await visit(fixed, foodChoice);
    }
  }

  assertWithinBudget("结果整理");
  if (best === undefined) return undefined;
  const partitionDescription = splitGcdChoices ? "GCD 档位组合" : "GCD 系数组合";
  const mipProof = jointMipTermination === undefined ? undefined : jointMipProofDescriptions[jointMipTermination];
  const termination: JointLoadoutV3Result["proof"]["termination"] = jointMipTermination ??
    (stopAtProvenCeiling ? "baseline-ceiling" : exactStateProof ? "shared-state-enumeration" :
      exactSharedDomainProof ? "shared-domain-enumeration" :
      coefficientPartitionProof ? (splitGcdChoices ? "gcd-partitions" : "coefficient-partitions") : "outer-branch-bound");
  const withMetrics = (context: JobContext, result: ExactMipResult): JointLoadoutJobResultV3 => {
    const factors = factorsForResult(context, result);
    const gcd = factors.gcdCentiseconds / 100;
    return {
      ...result,
      ...(context.optimum.maximumToughness === undefined ? {} : {
        maximumToughness: context.optimum.maximumToughness,
      }),
      gcd,
      damagePerSecond: gcd > 0 ? result.damage / gcd : 0,
    };
  };
  const result: JointLoadoutV3Result = {
    value: {
      numerator: best.score.numerator.toString(),
      denominator: best.score.denominator.toString(),
      approximate: Number(best.score.numerator) / Number(best.score.denominator),
    },
    commonEquipments: best.commonEquipments,
    jobResults: Object.fromEntries(contexts.map((context) => [
      context.job.id,
      withMetrics(context, best!.jobResults[context.job.id]!),
    ])),
    optima: Object.fromEntries(contexts.map((context) => [context.job.id, withMetrics(context, context.optimum)])),
    proof: {
      complete: true,
      objective,
      optimalityScope: "传入的每职业槽位候选（含两个独立戒指槽及跨槽 unique 约束）、完整装备身份交集、食物列表和约束范围",
      outerBound: exactStateProof
        ? sharedStates.statistics.termination === "baseline-ceiling"
          ? "每个独立最优基线给出其职业归一化目标的上界；已恢复的合法共同装备和食物同时达到全部职业上界"
          : "共享完整属性状态逐层精确合并；每个食物/共享速度上下文以全部合法私有状态独立最大化各职业目标，使用 BigInt 有理数比较原归一化总和"
        : stopAtProvenCeiling
        ? "每个独立最优基线给出其职业归一化目标的上界；已恢复的合法共同装备和食物同时达到全部职业上界"
        : jointFactorProof
        ? mipProof!.outerBound
        : exactSharedDomainProof
        ? "按完整共享装备与食物身份覆盖可行域，求各职业条件最优并以 BigInt 有理数比较原归一化总和，可用已证明的上界排除多个组合"
        : coefficientPartitionProof
        ? `每个 ${partitionDescription}的独立职业最优值给出联合上界，保留全域归一化分母与最高坚韧，按 BigInt 有理数比较各已证明的组合`
        : objective === "dps"
        ? "每个外层节点以各职业在已固定通用装备下独立重优化的 DPS 上界求和；product/GCD 归一化分数用 BigInt 有理数比较"
        : "每个外层节点以各职业在已固定通用装备下独立重优化的伤害上界求和；归一化分数用 BigInt 有理数比较",
      innerSolverStatus: coefficientPartitionProof ? (splitGcdChoices ? "GcdPartitionProof" : "CoefficientPartitionProof") : jointInnerSolverStatus,
      formalCertificate: false,
      numericalLimitation: exactStateProof
        ? "共享状态与私有包络已用完整整数属性和 BigInt 目标完成；独立最优基线仍依赖 HiGHS 最优状态可信，未提供独立形式化基线证书"
        : mipProof?.numericalLimitation ??
          "独立最优基线和各受限子问题的完成性仍依赖 HiGHS 判定可信；外层分支、共享组合及 BigInt 有理数上界按实际终止来源复核，未提供独立形式化证书",
      termination,
      terminationReason: exactStateProof
        ? sharedStates.statistics.termination === "baseline-ceiling"
          ? "合法共享状态已达到所有独立最优基线之和；逐职业基线界均已复核"
          : "已完整穷尽必要条件保留的共享状态/食物/速度上下文，并完成全部真实私有包络与原候选恢复"
        : stopAtProvenCeiling
        ? "已达到各职业单独最优基线之和这一全局上界"
        : jointFactorProof
        ? mipProof!.terminationReason
        : exactSharedDomainProof
        ? "全部共享组合的精确条件最优或上界均已复核，BigInt 有理数比较排除了严格改进"
        : coefficientPartitionProof
        ? `已精确求解或用独立分组上界排除全部允许的 ${partitionDescription}`
        : "所有未剪枝通用装备分支均已完成，剩余分支由精确有理数上界剪除",
    },
    statistics: statisticsSnapshot(mutable, startedAt, timeLimitMs, cacheLimit, cache.size),
  };
  assertWithinBudget("结果返回");
  return result;

  async function visit(
    fixed: Map<string, CommonChoice>,
    foodChoice: FoodChoice,
    parentResults?: readonly ExactMipResult[],
  ): Promise<void> {
    if (stopAtProvenCeiling) return;
    assertWithinBudget("外层分支定界");
    mutable.outerNodes++;
    if ((mutable.outerNodes & 31) === 0) {
      assertWithinBudget("外层分支定界");
      mutable.cacheEntries = cache.size;
      if (options.onProgress !== undefined) {
        const score = best === undefined
          ? "无 incumbent"
          : (() => {
              const approximate = Number(best.score.numerator) / Number(best.score.denominator);
              return Number.isFinite(approximate)
                ? approximate.toPrecision(10)
                : `${best.score.numerator}/${best.score.denominator}`;
            })();
        options.onProgress(
          `V3 搜索进度：外层节点=${mutable.outerNodes}；完成=${mutable.completeNodes}；上界剪枝=${mutable.upperBoundPrunes}；内层 MIP=${mutable.innerSolves}；父结果复用=${mutable.parentResultReuses}；incumbent=${score}；耗时=${Math.round(performance.now() - startedAt)}ms`,
        );
      }
    }

    const results = await refineSeedJobs(
      undefined,
      fixed,
      options.foodStrategy === "shared" ? foodChoice : undefined,
      contexts.map((_, index) => index),
      parentResults,
    );
    if (results.some((result) => result === undefined)) return;
    const completeResults = results as ExactMipResult[];
    const upperBound = exactScore(completeResults);
    if (best !== undefined && compareRational(upperBound, best.score) <= 0) {
      mutable.upperBoundPrunes++;
      return;
    }

    let allSharedChoicesAgree = true;
    for (const name of options.commonSlots) {
      const firstContext = contexts[0]!;
      const firstKey = commonSlotIdentity(firstContext, completeResults[0]!.selection, name, commonSlotProjections);
      for (let index = 1; index < contexts.length; index++) {
        const context = contexts[index]!;
        if (commonSlotIdentity(context, completeResults[index]!.selection, name, commonSlotProjections) !== firstKey) {
          allSharedChoicesAgree = false;
          break;
        }
      }
      if (!allSharedChoicesAgree) break;
    }
    if (allSharedChoicesAgree) {
      mutable.completeNodes++;
      mutable.relaxedOptimaAttained++;
      updateBest(upperBound, completeResults);
      return;
    }

    const relaxedKeysBySlot = new Map<string, string[]>();
    for (const name of options.commonSlots) {
      if (fixed.has(name)) continue;
      relaxedKeysBySlot.set(name, contexts.map((context, index) =>
        commonSlotIdentity(context, completeResults[index]!.selection, name, commonSlotProjections),
      ));
    }
    const disagreeingSlots = [...relaxedKeysBySlot.entries()]
      .filter(([, keys]) => keys.some((key) => key !== keys[0]))
      .sort(([left], [right]) =>
        commonChoicesByName.get(left)!.length - commonChoicesByName.get(right)!.length ||
        slotOrderIndex.get(left)! - slotOrderIndex.get(right)!);
    const branchSlot = disagreeingSlots[0]?.[0];
    if (branchSlot === undefined) {
      throw new Error("内部错误：松弛最优装备不一致，但没有可分支的通用槽位");
    }
    const relaxedKeys = relaxedKeysBySlot.get(branchSlot)!;
    const branchChoices = commonChoicesByName.get(branchSlot)!
      .map((choice, index) => ({
        choice,
        index,
        matches: relaxedKeys.reduce((count, key) => count + Number(choice.key === key), 0),
      }))
      .sort((left, right) => right.matches - left.matches || left.index - right.index);
    for (const { choice } of branchChoices) {
      fixed.set(branchSlot, choice);
      await visit(fixed, foodChoice, completeResults);
      fixed.delete(branchSlot);
      if (stopAtProvenCeiling) return;
    }
  }
}
