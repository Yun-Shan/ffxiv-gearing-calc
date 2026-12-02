import type { JointSearchOptions } from "../exact-mip/joint-types.ts";
import type { ExactMipOptions, ExactMipResult } from "../exact-mip/types.ts";
import { findBestLoadoutExactMip } from "../loadout-finder-exact-mip.ts";
import { findImprovingJointFactorMip } from "../exact-mip/joint-search.ts";
import { inheritCanonicalEvaluatorCandidateUpperBound } from "../exact-mip-candidate-upper-bound.ts";
import { buildLinearAttributeModel, ringEquipmentIdentity } from "../exact-mip/attribute-model.ts";
import { hasRingPairProperty } from "../exact-mip/ring-domain.ts";
import { projectSingleGcdDomain } from "../exact-mip/single-gcd-domain.ts";
import { strategyEnabled } from "../strategies.ts";
import { partitionWorkerLimit } from "../baseline-worker-policy.ts";
import type { EquipInfo, SharedSlotProjection } from "../types.ts";
import { applyFood, buildRawAttributes } from "./attributes.ts";
import { compareRational, normalizedJobValue } from "./score.ts";
import { commonSlotIdentity } from "./shared-equipment.ts";
import { foodIdentityForOptional } from "./shared-foods.ts";
import { intersectSharedIdentities } from "./shared-identity-intersection.ts";
import { priceCoefficientSharedFoods, priceJointGcdCandidates } from "./coefficient-food-price.ts";
import type { CoefficientDomainOptimum, JobContext, JointLoadoutV3Options, MutableStatistics, Rational } from "./types.ts";

type Incumbent = { score: Rational; results: readonly ExactMipResult[] };

function resultsShare(
  contexts: readonly JobContext[],
  results: readonly ExactMipResult[],
  model: JointSearchOptions,
  projections: ReadonlyMap<string, SharedSlotProjection>,
): boolean {
  return model.commonSlots.every((name) => {
    const firstKey = commonSlotIdentity(contexts[0]!, results[0]!.selection, name, projections);
    return contexts.every((context, index) =>
      commonSlotIdentity(context, results[index]!.selection, name, projections) === firstKey);
  }) && (!model.sharedFood || results.every(({ food }) =>
    foodIdentityForOptional(food) === foodIdentityForOptional(results[0]!.food)));
}

function inCoefficientDomain(context: JobContext, domain: CoefficientDomainOptimum, result: ExactMipResult) {
  const constraints = domain.model.constraints;
  if (constraints === undefined) return true;
  const attributes = applyFood(buildRawAttributes(context, result.selection), result.food, context.attributeIndexes);
  const gcd = context.factorEvaluator(attributes)?.gcdCentiseconds;
  if (constraints.gcd !== undefined && Math.round(constraints.gcd * 100) !== gcd) return false;
  if (constraints.gcdChoices !== undefined &&
      !constraints.gcdChoices.some((choice) => Math.round(choice * 100) === gcd)) return false;
  if (constraints.speedMin === undefined && constraints.speedMax === undefined) return true;
  const speedId = context.job.options.speedAttributeId;
  const index = speedId === undefined ? undefined : context.attributeIndexes.get(speedId);
  if (index === undefined) return false;
  const speed = attributes[index]!;
  return (constraints.speedMin === undefined || speed >= constraints.speedMin) &&
    (constraints.speedMax === undefined || speed <= constraints.speedMax);
}

function projectSharedDomains(
  model: JointSearchOptions,
  checkActive: () => void,
): JointSearchOptions | undefined {
  if (model.commonSlotProjections?.length || !strategyEnabled(model.strategies, "speedFoodProjection")) return model;
  let changed = false;
  const jobs: JointSearchOptions["jobs"][number][] = [];
  for (const job of model.jobs) {
    if (job.options.constraints?.gcdChoices?.length !== 1) {
      jobs.push(job);
      continue;
    }
    checkActive();
    const attributes = buildLinearAttributeModel(job.options);
    if (attributes === undefined) return undefined;
    const projected = projectSingleGcdDomain(job.options, attributes, checkActive)?.options;
    if (projected === null) return undefined;
    const options = projected ?? job.options;
    changed ||= options !== job.options;
    jobs.push({ ...job, options });
  }
  if (!changed) return model;

  return intersectSharedIdentities(model, jobs);
}

function materializesCandidate(options: ExactMipOptions, candidate: EquipInfo, item: EquipInfo): boolean {
  const adjustment = candidate.resistanceWeaponAdjust;
  const allocations = item.resistanceAllocation;
  if (options.equipmentAttributeExtractor !== undefined || adjustment === undefined ||
      !Array.isArray(allocations) || allocations.length === 0 || !Array.isArray(adjustment.stats) ||
      adjustment.stats.length === 0 || new Set(adjustment.stats).size !== adjustment.stats.length ||
      !Number.isSafeInteger(adjustment.maxEachStat) || adjustment.maxEachStat < 0 ||
      !Number.isSafeInteger(adjustment.maxTotalStats) || adjustment.maxTotalStats < 0) return false;
  // Result decoding shallow-copies its exact source candidate and replaces only
  // the allocation. This also rejects equal identities with different caps.
  const sourceKeys = Reflect.ownKeys(candidate).filter((key) => key !== "resistanceAllocation");
  const resultKeys = Reflect.ownKeys(item).filter((key) => key !== "resistanceAllocation");
  if (sourceKeys.length !== resultKeys.length || sourceKeys.some((key) =>
    !Object.hasOwn(item, key) || Reflect.get(candidate, key) !== Reflect.get(item, key))) return false;
  const seen = new Set<string>();
  let total = 0;
  for (const allocation of allocations as NonNullable<EquipInfo["resistanceAllocation"]>) {
    if (allocation === null || typeof allocation !== "object") return false;
    const { stat, baseParamId, value } = allocation;
    const index = options.statIndexes.get(stat);
    const maximum = adjustment.statMaximums?.[stat] ?? adjustment.maxEachStat;
    if (!adjustment.stats.includes(stat) || seen.has(stat) || index === undefined ||
        options.attributeIds[index] !== baseParamId || !Number.isSafeInteger(maximum) || maximum < 0 ||
        !Number.isSafeInteger(value) || value <= 0 ||
        value > Math.min(adjustment.maxEachStat, adjustment.maxTotalStats, maximum)) return false;
    seen.add(stat);
    total += value;
    if (!Number.isSafeInteger(total) || total > adjustment.maxTotalStats) return false;
  }
  return true;
}

function belongsToModel(options: ExactMipOptions, result: ExactMipResult): boolean {
  return result.selection.length === options.slots.length && result.selection.every((item, index) =>
    options.slots[index]!.includes(item) || options.slots[index]!.some((candidate) => materializesCandidate(options, candidate, item))) &&
    (result.food === undefined ? options.foods.length === 0 : options.foods.includes(result.food));
}

function alignSharedRings(
  source: JointSearchOptions,
  contexts: readonly JobContext[],
  optima: readonly ExactMipResult[],
): ExactMipResult[] | undefined {
  if (!strategyEnabled(source.strategies, "ringSymmetry") || source.commonSlotProjections?.length || !source.commonSlots.includes("ring") ||
      !source.commonSlots.includes("ring2") || source.jobs.some(({ options }) => options.equipmentAttributeExtractor !== undefined)) return;
  const positions = source.jobs.map(({ slotNames }) => [slotNames.indexOf("ring"), slotNames.indexOf("ring2")] as const);
  for (const [anchor, { selection }] of optima.entries()) {
    const fixedKeys = positions[anchor]!.map((slot) => source.equipmentIdentity(selection[slot]!));
    const aligned = optima.map((optimum, index) => {
      const [firstSlot, secondSlot] = positions[index]!;
      const model = source.jobs[index]!.options;
      const first = model.slots[firstSlot]!.find((item) => source.equipmentIdentity(item) === fixedKeys[0]);
      const second = model.slots[secondSlot]!.find((item) => source.equipmentIdentity(item) === fixedKeys[1]);
      if (first === undefined || second === undefined || (first.itemId === second.itemId && (first.isUnique || second.isUnique)))
        return;
      const before = buildRawAttributes(contexts[index]!, [optimum.selection[firstSlot]!, optimum.selection[secondSlot]!]);
      const after = buildRawAttributes(contexts[index]!, [first, second]);
      if (before.some((value, coordinate) => value !== after[coordinate])) return;
      const selection = [...optimum.selection];
      selection[firstSlot] = first;
      selection[secondSlot] = second;
      return { ...optimum, selection };
    });
    if (aligned.every((result) => result !== undefined) && resultsShare(contexts, aligned, source, new Map())) return aligned;
  }
}

function fixSharedIdentity(source: JointSearchOptions, anchor: number, optimum: ExactMipResult): JointSearchOptions | undefined {
  if (source.commonSlotProjections?.length) return;
  const keys = source.commonSlots.map((name) =>
    source.equipmentIdentity(optimum.selection[source.jobs[anchor]!.slotNames.indexOf(name)]!));
  const foodKey = source.sharedFood && optimum.food !== undefined ? source.foodIdentity(optimum.food) : undefined;
  const jobs = source.jobs.map((job) => {
    const slots = [...job.options.slots];
    source.commonSlots.forEach((name, key) => {
      const slot = job.slotNames.indexOf(name);
      slots[slot] = slots[slot]!.filter((item) => source.equipmentIdentity(item) === keys[key]);
    });
    const foods = foodKey === undefined ? job.options.foods : job.options.foods.filter((food) => source.foodIdentity(food) === foodKey);
    return { ...job, options: inheritCanonicalEvaluatorCandidateUpperBound(job.options, { ...job.options, slots, foods }) };
  });
  if (jobs.some(({ options }) => options.slots.some((slot) => slot.length === 0) ||
      (source.sharedFood && (options.foods.length === 0) !== (optimum.food === undefined)))) return;
  return { ...source, jobs, canonicalSharedRingPair: false };
}

function strongestIndependentJob(contexts: readonly JobContext[], optima: readonly ExactMipResult[], objective: "damage" | "dps") {
  const caps = contexts.map((context, index) => normalizedJobValue(context, optima[index]!, objective));
  return caps.reduce((best, next, index) => compareRational(next, caps[best]!) > 0 ? index : best, 0);
}

function isStaticRingCandidate(item: EquipInfo, ringSlotIndex: 0 | 1): boolean {
  return item.ringSlotIndex === ringSlotIndex && Number.isSafeInteger(item.itemId) &&
    typeof item.isUnique === "boolean" && item.resistanceWeaponAdjust === undefined &&
    item.resistanceAllocation === undefined && !hasRingPairProperty(item);
}

function symmetricSharedRingOppositePositions(
  source: JointSearchOptions,
  name: string,
  positions: readonly number[],
  byIdentity: readonly ReadonlyMap<string, EquipInfo>[],
  complement: ReadonlySet<string>,
): number[] | undefined {
  const oppositeName = name === "ring" ? "ring2" : "ring";
  if (!source.commonSlots.includes(oppositeName) || !strategyEnabled(source.strategies, "ringSymmetry")) return;
  const ringSlotIndex = name === "ring" ? 0 : 1;
  const oppositeSlotIndex = ringSlotIndex === 0 ? 1 : 0;
  const oppositePositions: number[] = [];
  // Keep the complement routing conservative about the physical ranks used
  // by independent solves and the shared ranks used by the coupled model.
  let expectedOrder = source.canonicalSharedRingPair ? [...complement].sort() : undefined;
  for (const [jobIndex, { slotNames, options }] of source.jobs.entries()) {
    const position = slotNames.indexOf(oppositeName);
    const oppositeSlot = options.slots[position];
    const candidates = byIdentity[jobIndex]!;
    if (oppositeSlot === undefined || oppositeSlot.length !== candidates.size ||
        slotNames.lastIndexOf(oppositeName) !== position || slotNames.lastIndexOf(name) !== positions[jobIndex]) return;
    const oppositeByIdentity = new Map(oppositeSlot.map((item) => [source.equipmentIdentity(item), item]));
    if (oppositeByIdentity.size !== oppositeSlot.length) return;
    const keysByPhysicalIdentity = new Map<string, string>();
    for (const [key, item] of candidates) {
      const opposite = oppositeByIdentity.get(key);
      if (opposite === undefined || !isStaticRingCandidate(item, ringSlotIndex) ||
          !isStaticRingCandidate(opposite, oppositeSlotIndex) || item.isUnique !== opposite.isUnique) return;
      const identity = ringEquipmentIdentity(item);
      if (identity !== ringEquipmentIdentity(opposite) || keysByPhysicalIdentity.has(identity)) return;
      keysByPhysicalIdentity.set(identity, key);
    }
    const order = [...keysByPhysicalIdentity.keys()].filter((identity) => complement.has(keysByPhysicalIdentity.get(identity)!))
      .sort().map((identity) => keysByPhysicalIdentity.get(identity)!);
    if (expectedOrder?.some((key, index) => key !== order[index])) return;
    expectedOrder ??= order;
    oppositePositions.push(position);
  }
  return oppositePositions;
}

/** @internal Used only within the coefficient partition proof. */
export function splitConflictingIdentity(
  source: JointSearchOptions,
  contexts: readonly JobContext[],
  independentOptima: readonly ExactMipResult[],
): JointSearchOptions[] {
  if (source.commonSlotProjections?.length || source.jobs.some(({ options }) => options.equipmentAttributeExtractor !== undefined))
    return [];
  const candidates = source.commonSlots.flatMap((name) => {
    const ring = name === "ring" || name === "ring2";
    const positions = source.jobs.map(({ slotNames }) => slotNames.indexOf(name));
    const chosen = independentOptima.map(({ selection }, job) => source.equipmentIdentity(selection[positions[job]!]!));
    if (chosen.every((key) => key === chosen[0])) return [];
    return [{ name, positions, chosen, ring, size: source.jobs[0]!.options.slots[positions[0]!]!.length }];
  }).sort((left, right) => Number(left.ring) - Number(right.ring) || left.size - right.size);
  const conflict = candidates[0];
  if (conflict === undefined) return [];

  const slots = source.jobs.map(({ options }, index) => options.slots[conflict.positions[index]!]!);
  if (slots.some((slot) => slot.some((item) => item.resistanceWeaponAdjust !== undefined || item.resistanceAllocation !== undefined ||
      Array.isArray((item as { ringEquips?: unknown }).ringEquips)))) return [];
  const byIdentity = slots.map((slot) => new Map(slot.map((item) => [source.equipmentIdentity(item), item])));
  if (byIdentity.some((items, index) => items.size !== slots[index]!.length)) return [];
  const shared = [...byIdentity[0]!.keys()].filter((key) => byIdentity.every((items) => items.has(key)));
  if (shared.length < 2 || conflict.chosen.some((key) => !shared.includes(key))) return [];
  const selected = new Set(conflict.chosen);
  let best: { order: string[]; cut: number; balance: number } | undefined;
  const consider = (order: string[], splitDiffers: (left: string, right: string) => boolean) => {
    let seen = 0;
    for (let cut = 1; cut < order.length; cut++) {
      if (selected.has(order[cut - 1]!)) seen++;
      if (seen === 0 || seen === selected.size || !splitDiffers(order[cut - 1]!, order[cut]!)) continue;
      const balance = Math.min(cut, order.length - cut);
      if (best === undefined || balance > best.balance) best = { order, cut, balance };
    }
  };
  for (const [job, context] of contexts.entries()) {
    const vectors = new Map(shared.map((key) => [key, buildRawAttributes(context, [byIdentity[job]!.get(key)!])]));
    for (let coordinate = 0; coordinate < context.job.options.attributeIds.length; coordinate++) {
      const value = (key: string) => vectors.get(key)![coordinate]!;
      const order = [...shared].sort((a, b) => value(a) - value(b) || a.localeCompare(b));
      consider(order, (a, b) => value(a) !== value(b));
    }
  }
  if (best === undefined) consider([...shared].sort(), () => true);
  if (best === undefined) return [];
  const anchor = strongestIndependentJob(contexts, independentOptima, source.objective);
  const anchorVectors = new Map(shared.map((key) => [key, buildRawAttributes(contexts[anchor]!, [byIdentity[anchor]!.get(key)!])]));
  const anchorValue = anchorVectors.get(conflict.chosen[anchor]!)!;
  const preferred = new Set(shared.filter((key) => anchorVectors.get(key)!.every((value, index) => value === anchorValue[index])));
  const halves: readonly [ReadonlySet<string>, ReadonlySet<string>] = conflict.ring && conflict.chosen.some((key) => !preferred.has(key))
    ? [preferred, new Set(shared.filter((key) => !preferred.has(key)))]
    : [new Set(best.order.slice(0, best.cut)), new Set(best.order.slice(best.cut))];
  const symmetricOppositePositions = conflict.ring && strategyEnabled(source.strategies, "ringSymmetry")
    ? symmetricSharedRingOppositePositions(source, conflict.name, conflict.positions, byIdentity, halves[1])
    : undefined;
  return halves.map((allowed, halfIndex) => {
    // If both slots can swap across every job, any (B, A) selection has a
    // representative in the first branch (A, *). Only (B, B) remains.
    const oppositePositions = halfIndex === 1 ? symmetricOppositePositions : undefined;
    const keep = (item: EquipInfo) => allowed.has(source.equipmentIdentity(item));
    return {
      ...source,
      canonicalSharedRingPair: !conflict.ring || oppositePositions !== undefined ? source.canonicalSharedRingPair : false,
      jobs: source.jobs.map((job, jobIndex) => {
        const slot = conflict.positions[jobIndex]!;
        const slots = [...job.options.slots];
        slots[slot] = slots[slot]!.filter(keep);
        if (oppositePositions !== undefined) {
          const opposite = oppositePositions[jobIndex]!;
          slots[opposite] = slots[opposite]!.filter(keep);
        }
        return { ...job, options: inheritCanonicalEvaluatorCandidateUpperBound(job.options, { ...job.options, slots }) };
      }),
    };
  });
}

/** Each branch keeps the original normalization and hard tenacity target. */
export async function solveJointCoefficientPartitions({
  contexts, model, projections, incumbent, exactScore, updateBest, mutable, onProgress,
  baselineExecutor, baselineConcurrency, remainingTimeLimit, assertWithinBudget, splitGcdChoices = false,
}: {
  contexts: readonly JobContext[];
  model: JointSearchOptions;
  projections: ReadonlyMap<string, SharedSlotProjection>;
  incumbent: () => Incumbent | undefined;
  exactScore: (results: readonly ExactMipResult[]) => Rational;
  updateBest: (value: Rational, results: readonly ExactMipResult[]) => void;
  mutable: MutableStatistics;
  onProgress: ((message: string) => void) | undefined;
  baselineExecutor: JointLoadoutV3Options["baselineExecutor"];
  baselineConcurrency: number;
  remainingTimeLimit: () => number | undefined;
  assertWithinBudget: (stage: string) => void;
  splitGcdChoices?: boolean;
}): Promise<void> {
  const combinations = contexts.reduce<CoefficientDomainOptimum[][]>(
    (prefixes, context) => prefixes.flatMap((prefix) =>
      context.coefficientDomainOptima!.map((domain) => [...prefix, domain])),
    [[]],
  ).map((domains) => {
    const results = domains.map(({ result }) => result);
    return { domains, results, upper: exactScore(results) };
  }).sort((left, right) => compareRational(right.upper, left.upper));

  const checkActive = () => assertWithinBudget("GCD 系数组合证明");
  const sharedOptimum = combinations.find(({ results }) => resultsShare(contexts, results, model, projections));
  if (sharedOptimum !== undefined) {
    updateBest(sharedOptimum.upper, sharedOptimum.results);
    mutable.relaxedOptimaAttained++;
  }

  for (const [index, branch] of combinations.entries()) {
    checkActive();
    const best = incumbent();
    if (best !== undefined && compareRational(branch.upper, best.score) <= 0) {
      mutable.upperBoundPrunes += combinations.length - index;
      break;
    }
    mutable.outerNodes++;
    onProgress?.(`V3：证明第 ${index + 1}/${combinations.length} 个职业 GCD 分组组合`);
    const partition = {
      ...model,
      jobs: model.jobs.map((job, index) => {
        const domain = branch.domains[index]!.model;
        const constraints = domain.constraints?.maxToughnessMode === true
          ? { ...domain.constraints, maxToughnessMode: false, toughMin: job.options.constraints!.toughMin }
          : domain.constraints;
        return {
          ...job,
          options: inheritCanonicalEvaluatorCandidateUpperBound(job.options, {
            ...job.options,
            ...domain,
            constraints,
            damageCoefficientGroups: undefined,
          }),
        };
      }),
    };
    const projected = projectSharedDomains(partition, checkActive);
    if (projected === undefined) {
      mutable.completeNodes++;
      continue;
    }
    let independentOptima = branch.results;
    if (projected !== partition) {
      const tightened = await tightenUpperBound(projected, branch.results);
      if (tightened === undefined) {
        mutable.completeNodes++;
        continue;
      }
      const upper = exactScore(tightened);
      if (compareRational(upper, branch.upper) > 0) throw new Error("固定档公共域超过原分组上界");
      if (best !== undefined && compareRational(upper, best.score) <= 0) {
        mutable.upperBoundPrunes++;
        continue;
      }
      if (resultsShare(contexts, tightened, model, projections)) {
        updateBest(upper, tightened);
        mutable.relaxedOptimaAttained++;
        mutable.completeNodes++;
        continue;
      }
      independentOptima = tightened;
    }
    const splitSharedDecisions = splitGcdChoices || (projected !== partition && contexts.length >= 3);
    if (splitGcdChoices && index === 0 && projected.sharedFood && strategyEnabled(model.strategies, "feasibleSeeds")) {
      const anchor = strongestIndependentJob(contexts, independentOptima, model.objective);
      const fixed = fixSharedIdentity(projected, anchor, independentOptima[anchor]!);
      if (fixed !== undefined) {
        const seed = await tightenUpperBound(fixed, independentOptima);
        if (seed !== undefined && resultsShare(contexts, seed, model, projections)) updateBest(exactScore(seed), seed);
      }
    }
    const priced = splitGcdChoices ? await priceJointGcdCandidates({
      source: projected, contexts, independentOptima, incumbent: incumbent()?.score, remainingTimeLimit, checkActive,
    }) : projected;
    if (priced === undefined) {
      mutable.upperBoundPrunes++;
      continue;
    }
    if (priced !== projected) {
      const tightened = await tightenUpperBound(priced, independentOptima);
      if (tightened === undefined) {
        mutable.completeNodes++;
        continue;
      }
      independentOptima = tightened;
    }
    const openDomains = splitSharedDecisions
      ? await splitSharedFoods(priced, independentOptima)
      : [{ model: priced, independentOptima }];
    const conflictSplitBudget = splitSharedDecisions ? 20 : 0;
    let remainingConflictSplits = conflictSplitBudget;
    let remainingConflictSeeds = 2;
    while (openDomains.length > 0) {
      const domain = openDomains.shift()!;
      checkActive();
      const incumbentBeforeSolve = incumbent();
      const upper = exactScore(domain.independentOptima);
      if (incumbentBeforeSolve !== undefined && compareRational(upper, incumbentBeforeSolve.score) <= 0) {
        mutable.upperBoundPrunes++;
        continue;
      }
      if (resultsShare(contexts, domain.independentOptima, model, projections)) {
        updateBest(upper, domain.independentOptima);
        mutable.relaxedOptimaAttained++;
        mutable.completeNodes++;
        continue;
      }
      if (remainingConflictSplits > 0 && domain.model.sharedFood && domain.model.jobs[0]!.options.foods.length === 1) {
        const aligned = alignSharedRings(domain.model, contexts, domain.independentOptima);
        if (aligned !== undefined) {
          updateBest(upper, aligned);
          mutable.relaxedOptimaAttained++;
          mutable.completeNodes++;
          continue;
        }
        if (remainingConflictSeeds > 0 && strategyEnabled(model.strategies, "feasibleSeeds") &&
            (conflictSplitBudget - remainingConflictSplits) % 3 === 2) {
          remainingConflictSeeds--;
          const anchor = strongestIndependentJob(contexts, domain.independentOptima, model.objective);
          const fixed = fixSharedIdentity(domain.model, anchor, domain.independentOptima[anchor]!);
          if (fixed !== undefined) {
            const seed = await tightenUpperBound(fixed, domain.independentOptima);
            if (seed !== undefined && resultsShare(contexts, seed, model, projections)) {
              updateBest(exactScore(seed), seed);
              if (compareRational(upper, incumbent()!.score) <= 0) {
                mutable.upperBoundPrunes++;
                continue;
              }
            }
          }
        }
        const subdomains = splitConflictingIdentity(domain.model, contexts, domain.independentOptima);
        if (subdomains.length > 0) {
          remainingConflictSplits--;
          onProgress?.("V3：按未达成一致的共同装备身份继续证明分组");
          const tightenedDomains = await tightenUpperBounds(subdomains.map((narrowed) => ({
            narrowed, original: domain.independentOptima,
          })));
          subdomains.forEach((subdomain, index) => {
            const tightened = tightenedDomains[index];
            if (tightened !== undefined) openDomains.push({ model: subdomain, independentOptima: tightened });
          });
          mutable.outerNodes++;
          openDomains.sort((left, right) => compareRational(exactScore(right.independentOptima), exactScore(left.independentOptima)));
          continue;
        }
      }
      const initialResults = incumbentBeforeSolve !== undefined && contexts.every((context, index) =>
        inCoefficientDomain(context, branch.domains[index]!, incumbentBeforeSolve.results[index]!) &&
        belongsToModel(domain.model.jobs[index]!.options, incumbentBeforeSolve.results[index]!))
        ? incumbentBeforeSolve.results : undefined;
      const certifiedRatioUpperBounds = contexts.map((context, index) =>
        normalizedJobValue(context, domain.independentOptima[index]!, model.objective));
      if (onProgress !== undefined) {
        const formatRatio = ({ numerator, denominator }: Rational) => (Number(numerator) / Number(denominator)).toFixed(8);
        const caps = certifiedRatioUpperBounds.map((cap, index) => `${contexts[index]!.job.id} ${formatRatio(cap)}`).join("、");
        const threshold = incumbentBeforeSolve === undefined ? "无" : formatRatio(incumbentBeforeSolve.score);
        onProgress(`V3：该组合独立上界 ${caps}；已知共同方案 ${threshold}`);
      }
      const result = await findImprovingJointFactorMip({
        ...domain.model,
        initialResults,
        maxSearchMs: remainingTimeLimit(),
      }, { improvementThreshold: incumbentBeforeSolve?.score, certifiedRatioUpperBounds });
      checkActive();
      mutable.completeNodes++;
      if (result === undefined) continue;
      mutable.innerSolves += result.solverRuns;
      const value = exactScore(result.results);
      if (compareRational(value, upper) > 0) throw new Error("GCD 系数组合超过独立分组上界");
      updateBest(value, result.results);
    }
  }

  async function splitSharedFoods(
    source: JointSearchOptions,
    original: ExactMipResult[],
  ): Promise<{ model: JointSearchOptions; independentOptima: ExactMipResult[] }[]> {
    const originalFoods = source.jobs[0]!.options.foods;
    const fixedGcdJob = source.jobs.findIndex(({ options }) => options.constraints?.gcdChoices?.length === 1);
    if (!source.sharedFood || fixedGcdJob < 0 || originalFoods.length <= 1 || originalFoods.length > 20)
      return [{ model: source, independentOptima: original }];
    const foods = await priceCoefficientSharedFoods({
      source, contexts, independentOptima: original, incumbent: incumbent()?.score,
      fixedGcdJob, remainingTimeLimit, checkActive,
    });
    if (foods.length < originalFoods.length) {
      const excluded = new Set(originalFoods.map(source.foodIdentity)).size - new Set(foods.map(source.foodIdentity)).size;
      mutable.upperBoundPrunes += excluded;
      onProgress?.(`V3：严格改进必要上界排除了 ${excluded} 种共同食物`);
    }
    onProgress?.(`V3：对 ${foods.length} 种共同食物分别证明分组上界`);
    const surviving: { model: JointSearchOptions; independentOptima: ExactMipResult[] }[] = [];
    const fixedFoodFor = (food: typeof foods[number]) => {
      const key = source.foodIdentity(food);
      const fixedFood = { ...source, jobs: source.jobs.map((job) => ({
        ...job,
        options: inheritCanonicalEvaluatorCandidateUpperBound(job.options, {
          ...job.options,
          foods: job.options.foods.filter((candidate) => source.foodIdentity(candidate) === key),
        }),
      })) };
      return fixedFood.jobs.some(({ options }) => options.foods.length === 0) ? undefined : fixedFood;
    };
    // Testing the fixed-GCD job alone can exclude entire food domains before
    // re-solving either of the wider private speed ranges.
    const batchSize = baselineExecutor !== undefined &&
      source.jobs.every(({ options }) => options.equipmentAttributeExtractor === undefined) ? foods.length : 1;
    for (let start = 0; start < foods.length; start += batchSize) {
      const domains: JointSearchOptions[] = [];
      for (const food of foods.slice(start, start + batchSize)) {
        checkActive();
        const fixedFood = fixedFoodFor(food);
        if (fixedFood !== undefined) domains.push(fixedFood);
      }
      const partials = await tightenUpperBounds(domains.map((narrowed) => ({
        narrowed, original, onlyJobIndex: fixedGcdJob,
      })));
      const candidates: { model: JointSearchOptions; partial: ExactMipResult[]; best: Incumbent | undefined }[] = [];
      domains.forEach((fixedFood, index) => {
        const partial = partials[index];
        if (partial === undefined) return;
        const best = incumbent();
        if (best !== undefined && compareRational(exactScore(partial), best.score) <= 0) {
          mutable.upperBoundPrunes++;
          return;
        }
        candidates.push({ model: fixedFood, partial, best });
      });
      const completes = await tightenUpperBounds(candidates.map(({ model: narrowed, partial }) => ({
        narrowed, original: partial, alreadySolvedJobIndex: fixedGcdJob,
      })));
      candidates.forEach(({ model: fixedFood, best }, index) => {
        const complete = completes[index];
        if (complete === undefined) return;
        if (best !== undefined && compareRational(exactScore(complete), best.score) <= 0) {
          mutable.upperBoundPrunes++;
          return;
        }
        surviving.push({ model: fixedFood, independentOptima: complete });
      });
    }
    return surviving.sort((left, right) => compareRational(exactScore(right.independentOptima), exactScore(left.independentOptima)));
  }

  async function tightenUpperBound(
    narrowed: JointSearchOptions,
    original: readonly ExactMipResult[],
    onlyJobIndex?: number,
  ): Promise<ExactMipResult[] | undefined> {
    const [result] = await tightenUpperBounds([{ narrowed, original, onlyJobIndex }]);
    return result;
  }

  async function tightenUpperBounds(
    requests: readonly { narrowed: JointSearchOptions; original: readonly ExactMipResult[];
      onlyJobIndex?: number; alreadySolvedJobIndex?: number }[],
  ): Promise<(ExactMipResult[] | undefined)[]> {
    const groups = requests.map(({ narrowed, original, onlyJobIndex, alreadySolvedJobIndex }) => ({
      results: [...original] as (ExactMipResult | undefined)[],
      pending: narrowed.jobs.flatMap(({ options }, index) => {
        if ((onlyJobIndex !== undefined && onlyJobIndex !== index) || alreadySolvedJobIndex === index) return [];
        if (strategyEnabled(narrowed.strategies, "restrictedResultReuse") && belongsToModel(options, original[index]!)) {
          mutable.parentResultReuses++;
          return [];
        }
        return [{ options, index }];
      }),
    }));
    const pending = groups.flatMap((group, groupIndex) =>
      group.pending.map((task) => ({ ...task, groupIndex })));
    if (pending.length === 0) return groups.map(({ results }) => results as ExactMipResult[]);
    if (baselineExecutor !== undefined && pending.every(({ options }) => options.equipmentAttributeExtractor === undefined)) {
      mutable.innerSolves += pending.length;
      mutable.cacheMisses += pending.length;
      checkActive();
      const solved = await baselineExecutor(pending.map(({ options }) => options), {
        independentBaseline: true,
        remainingMs: () => remainingTimeLimit() ?? Number.MAX_SAFE_INTEGER,
        isCancelled: () => requests.some(({ narrowed }) => narrowed.isCancelled?.() === true),
        maxConcurrency: splitGcdChoices ? partitionWorkerLimit(pending.map(({ options }) => options)) :
          Math.min(baselineConcurrency, pending.length),
      });
      checkActive();
      if (solved !== undefined) {
        if (solved.length !== pending.length || pending.some((_, index) => !Object.hasOwn(solved, index)))
          throw new Error("固定档公共域上界缺少完整结果");
        pending.forEach(({ groupIndex, index }, task) => { groups[groupIndex]!.results[index] = solved[task]; });
        return groups.map(({ results }) => results.every((result): result is ExactMipResult => result !== undefined)
          ? results : undefined);
      }
      // A batch-level undefined does not identify which domain was infeasible.
      // Resolve each domain locally before allowing any of them to be discarded.
    }
    const resultsByGroup: (ExactMipResult[] | undefined)[] = [];
    for (const group of groups) {
      let feasible = true;
      for (const { options, index } of group.pending) {
        checkActive();
        const task = inheritCanonicalEvaluatorCandidateUpperBound(options, { ...options, maxSearchMs: remainingTimeLimit() });
        mutable.innerSolves++;
        mutable.cacheMisses++;
        group.results[index] = await findBestLoadoutExactMip(task, true);
        if (group.results[index] === undefined) {
          feasible = false;
          break;
        }
      }
      if (feasible) checkActive();
      resultsByGroup.push(feasible ? group.results as ExactMipResult[] : undefined);
    }
    return resultsByGroup;
  }
}
