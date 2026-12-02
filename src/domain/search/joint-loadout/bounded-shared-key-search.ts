import { emitProfileEvent } from "../core/diagnostics.ts";
import { inheritCanonicalEvaluatorCandidateUpperBound } from "../exact-mip-candidate-upper-bound.ts";
import { buildLinearAttributeModel } from "../exact-mip/attribute-model.ts";
import { getAttributeVector } from "../exact-mip/attributes.ts";
import type { JointSearchOptions } from "../exact-mip/joint-types.ts";
import { hasRingPairProperty, hasUniqueRingConflict } from "../exact-mip/ring-domain.ts";
import { findBestLoadoutExactMip, type ExactMipOptions, type ExactMipResult } from "../loadout-finder-exact-mip.ts";
import { strategyEnabled } from "../strategies.ts";
import type { EquipInfo } from "../types.ts";
import { applyFood } from "./attributes.ts";
import { minimumTimeLimit } from "./job-options.ts";
import { containsResultCandidates } from "./maximum-tenacity-projection.ts";
import { addRational, compareRational, integerDamageProduct, rational } from "./score.ts";
import type { JobContext, Rational } from "./types.ts";

const MAX_SHARED_KEYS = 8;
const MAX_CARTESIAN_EVALUATIONS = 120_000;
const MAX_MODEL_CANDIDATES = 8_000;
const MAX_SLOTS = 16;
const ONE = rational(1n, 1n);

type JobDomain = {
  context: JobContext;
  options: ExactMipOptions;
  sharedIndex: number;
  sharedKeys: ReadonlyMap<EquipInfo, string>;
  model: NonNullable<ReturnType<typeof buildLinearAttributeModel>>;
};
type Witness = { result: ExactMipResult; score: Rational };
type ScoredSelection = Pick<ExactMipResult, "selection" | "food"> & { score: Rational };
type BoundProof = {
  results: ExactMipResult[] | undefined;
  sharedKeys: number;
  prunedKeys: number;
  innerSolves: number;
};

function selectionRatio(domain: JobDomain, attributes: readonly number[]): Rational | undefined {
  const { model, context, options } = domain;
  for (const [index, { min, max }] of model.ranges) {
    const value = attributes[index]!;
    if (min !== undefined && value < min || max !== undefined && value > max) return undefined;
  }
  if (model.gcdChoiceRanges.length > 0) {
    const speed = attributes[model.idToIndex.get(options.speedAttributeId!)!]!;
    if (!model.gcdChoiceRanges.some(({ min, max }) => speed >= min && speed <= max)) return undefined;
  }
  const factors = context.factorEvaluator(attributes);
  if (factors === undefined) return undefined;
  const gcd = factors.gcdCentiseconds;
  const constraints = options.constraints;
  if (!Number.isSafeInteger(gcd) || gcd <= 0 ||
      constraints?.gcd !== undefined && Math.round(constraints.gcd * 100) !== gcd ||
      constraints?.gcdChoices !== undefined && !constraints.gcdChoices.some((choice) => Math.round(choice * 100) === gcd))
    return undefined;
  const product = integerDamageProduct(factors);
  return options.objective === "dps"
    ? { numerator: product * BigInt(context.optimumGcd), denominator: BigInt(gcd) * context.optimumProduct }
    : { numerator: product, denominator: context.optimumProduct };
}

function evaluateWitness(domain: JobDomain, result: ExactMipResult): Witness | undefined {
  const { options } = domain;
  if (!containsResultCandidates(options, result) || hasUniqueRingConflict(result.selection)) return undefined;
  const attributes = getAttributeVector(result.selection, result.food, options.attributeIds, undefined, options.statIndexes);
  const score = selectionRatio(domain, attributes);
  if (score === undefined || compareRational(score, ONE) > 0) return undefined;
  const evaluation = options.evaluationFunction(attributes);
  if (evaluation === undefined || !Number.isFinite(evaluation.damage) || !Number.isFinite(evaluation.gcd)) return undefined;
  return { result: { ...result, damage: evaluation.damage }, score };
}

function enumerateJob(domain: JobDomain, checkActive: () => void): Map<string, Witness> | undefined {
  const { model, options, context, sharedIndex, sharedKeys } = domain;
  const { slots } = options;
  const startedAt = performance.now();
  const foods = options.foods.length === 0 ? [undefined] : options.foods;
  const selected = new Array<EquipInfo>(slots.length);
  const indexes = new Array<number>(slots.length);
  const attributes = new Array<number>(options.attributeIds.length).fill(0);
  const bestByKey = new Map<string, ScoredSelection>();
  const order = model.canonicalRingOrder;
  let visited = 0;
  const visit = (depth: number): boolean => {
    if ((visited++ & 1023) === 0) checkActive();
    if (depth === slots.length) {
      if (order !== undefined && order.firstRanks[indexes[order.firstSlotIndex]!]! > order.secondRanks[indexes[order.secondSlotIndex]!]! ||
          hasUniqueRingConflict(selected)) return true;
      const key = sharedKeys.get(selected[sharedIndex]!)!;
      for (const food of foods) {
        if ((visited++ & 1023) === 0) checkActive();
        const score = selectionRatio(domain, applyFood(attributes, food, context.attributeIndexes));
        if (score === undefined) continue;
        if (compareRational(score, ONE) > 0) return false;
        const best = bestByKey.get(key);
        if (best === undefined || compareRational(score, best.score) > 0) {
          bestByKey.set(key, { score, selection: [...selected], food });
        }
      }
      return true;
    }
    for (const [index, item] of slots[depth]!.entries()) {
      selected[depth] = item;
      indexes[depth] = index;
      const vector = model.fixedEquipmentAttributes[depth]![index]!;
      for (let axis = 0; axis < attributes.length; axis++) attributes[axis] += vector[axis]!;
      if (!visit(depth + 1)) return false;
      for (let axis = 0; axis < attributes.length; axis++) attributes[axis] -= vector[axis]!;
    }
    return true;
  };
  if (!visit(0)) return undefined;
  checkActive();
  const verifiedByKey = new Map<string, Witness>();
  for (const [key, { selection, food, score }] of bestByKey) {
    const verified = evaluateWitness(domain, { selection, food, damage: 0, statistics: {
      elapsedMs: performance.now() - startedAt, solverRuns: 0, excludedSignatures: 0, signatureBandChecks: 0,
      signatureBandElapsedMs: 0, signatureBandProof: false, variables: 0, constraints: 0,
      maximumSurrogate: 0, nextSurrogate: undefined, memoryUsage: {},
    } });
    if (verified === undefined || compareRational(verified.score, score) !== 0) return undefined;
    verifiedByKey.set(key, verified);
  }
  return verifiedByKey;
}

/** Use a maximum-tenacity projection that has already preserved every legal input witness. */
export async function findBestBoundedSharedKeyLoadout(
  source: JointSearchOptions,
  contexts: readonly JobContext[],
  checkActive: () => void,
  remainingTimeLimit: () => number | undefined,
): Promise<BoundProof | undefined> {
  if (!strategyEnabled(source.strategies, "sharedStateSearch")) return undefined;
  const startedAt = performance.now();
  const name = source.commonSlots[0]!;
  const work: number[] = [];
  const domains: JobDomain[] = [];
  for (const [index, job] of source.jobs.entries()) {
    checkActive();
    const { options } = job;
    const context = contexts[index]!;
    const { slots } = options;
    if (!context.active || context.optimumProduct <= 0n || !Number.isSafeInteger(context.optimumGcd) || context.optimumGcd <= 0 ||
        options.objective !== source.objective || options.constraints?.maxToughnessMode === true ||
        options.equipmentAttributeExtractor !== undefined || options.damageCoefficientGroups?.length || slots.length > MAX_SLOTS ||
        slots.reduce((count, slot) => count + slot.length, options.foods.length) > MAX_MODEL_CANDIDATES ||
        slots.some((slot) => slot.length === 0 || slot.some((item) => hasRingPairProperty(item) ||
          item.resistanceWeaponAdjust !== undefined || item.resistanceAllocation !== undefined))) return undefined;
    const sharedIndex = job.slotNames.indexOf(name);
    const sharedKeys = new Map(slots[sharedIndex]!.map((item) => [item, source.equipmentIdentity(item)]));
    if (new Set(sharedKeys.values()).size > MAX_SHARED_KEYS) return undefined;
    work.push(slots.reduce((count, slot) => Math.min(MAX_CARTESIAN_EVALUATIONS + 1, count * slot.length),
      Math.max(1, options.foods.length)));
    const model = buildLinearAttributeModel(options, { allowLocalRingOrder: strategyEnabled(source.strategies, "ringSymmetry") });
    checkActive();
    if (model === undefined || model.fixedEquipmentAttributes.some((slot) => slot.some((vector) =>
      vector.some((value) => !Number.isSafeInteger(value) || value < 0)))) return undefined;
    domains.push({ context, options, sharedIndex, sharedKeys, model });
  }
  const cheapIndex = work[0]! <= work[1]! ? 0 : 1;
  if (work[cheapIndex]! > MAX_CARTESIAN_EVALUATIONS) return undefined;
  const cheap = domains[cheapIndex]!;
  const expensive = domains[1 - cheapIndex]!;
  const keyFor = (domain: JobDomain, witness: Witness) => domain.sharedKeys.get(witness.result.selection[domain.sharedIndex]!)!;
  const initial = source.initialResults;
  const cheapSeed = initial === undefined ? undefined : evaluateWitness(cheap, initial[cheapIndex]!);
  const expensiveSeed = initial === undefined ? undefined : evaluateWitness(expensive, initial[1 - cheapIndex]!);
  if (initial !== undefined && (cheapSeed === undefined || expensiveSeed === undefined ||
      keyFor(cheap, cheapSeed) !== keyFor(expensive, expensiveSeed))) return undefined;
  const cheapWinners = enumerateJob(cheap, checkActive);
  if (cheapWinners === undefined) return undefined;

  let best: { score: Rational; results: ExactMipResult[] } | undefined;
  const consider = (left: Witness, right: Witness) => {
    const score = addRational(left.score, right.score);
    if (best === undefined || compareRational(score, best.score) > 0) {
      const results = cheapIndex === 0 ? [left.result, right.result] : [right.result, left.result];
      best = { score, results };
    }
  };
  if (cheapSeed !== undefined && expensiveSeed !== undefined) {
    const cheapWinner = cheapWinners.get(keyFor(cheap, cheapSeed));
    if (cheapWinner === undefined || compareRational(cheapWinner.score, cheapSeed.score) < 0) return undefined;
    consider(cheapWinner, expensiveSeed);
  }
  const verifiedBaseline = evaluateWitness(expensive, expensive.context.optimum);
  const reuseBaseline = strategyEnabled(source.strategies, "restrictedResultReuse") &&
    verifiedBaseline !== undefined && compareRational(verifiedBaseline.score, ONE) === 0;
  const remaining = new Set(cheapWinners.keys());
  const sharedKeys = new Set(cheap.sharedKeys.values()).size;
  let prunedKeys = 0;
  let innerSolves = 0;
  const prune = (upper: Rational) => {
    if (best === undefined) return;
    for (const key of remaining) {
      if (compareRational(addRational(cheapWinners.get(key)!.score, upper), best.score) <= 0) {
        remaining.delete(key);
        prunedKeys++;
      }
    }
  };
  prune(ONE);
  while (remaining.size > 0) {
    checkActive();
    const seed = expensiveSeed !== undefined && remaining.has(keyFor(expensive, expensiveSeed)) ? expensiveSeed : undefined;
    const baseline = verifiedBaseline !== undefined && remaining.has(keyFor(expensive, verifiedBaseline)) ? verifiedBaseline : undefined;
    let optimum = reuseBaseline ? baseline : undefined;
    if (optimum === undefined) {
      const { options, sharedIndex } = expensive;
      const slots = [...options.slots];
      slots[sharedIndex] = slots[sharedIndex]!.filter((item) => remaining.has(expensive.sharedKeys.get(item)!));
      if (slots[sharedIndex]!.length === 0) return undefined;
      const maxSearchMs = minimumTimeLimit(remainingTimeLimit(), options.maxSearchMs);
      if (maxSearchMs !== undefined && maxSearchMs <= 0) return undefined;
      const deadline = maxSearchMs === undefined ? Infinity : performance.now() + maxSearchMs;
      innerSolves++;
      let result: ExactMipResult | undefined;
      try {
        result = await findBestLoadoutExactMip(inheritCanonicalEvaluatorCandidateUpperBound(options, {
          ...options, slots, maxSearchMs,
          onProgress: source.onProgress ?? options.onProgress,
          onSolverCallback: source.onSolverCallback ?? options.onSolverCallback,
          isCancelled: source.isCancelled === options.isCancelled ? source.isCancelled
            : () => source.isCancelled?.() === true || options.isCancelled?.() === true,
        }), true);
      } catch (error) {
        checkActive();
        if (performance.now() >= deadline) return undefined;
        throw error;
      }
      checkActive();
      if (performance.now() >= deadline) return undefined;
      if (result === undefined) {
        if (seed !== undefined || baseline !== undefined) return undefined;
        break;
      }
      optimum = evaluateWitness(expensive, result);
      if (optimum === undefined || seed !== undefined && compareRational(optimum.score, seed.score) < 0 ||
          baseline !== undefined && compareRational(optimum.score, baseline.score) < 0) return undefined;
    }
    const key = keyFor(expensive, optimum);
    if (!remaining.has(key)) return undefined;
    consider(cheapWinners.get(key)!, optimum);
    // The restricted optimum bounds every remaining key. The winning key
    // attains its sum, so this removes at least that key on every iteration.
    prune(optimum.score);
  }
  checkActive();
  emitProfileEvent(source.onSolverProgress, "HiGHS", "shared-key-search", "bounded-shared-key-search", {
    enumeratedJob: cheap.context.job.id, sharedKeys, feasibleKeys: cheapWinners.size, prunedKeys, innerSolves, elapsedMs: performance.now() - startedAt,
  });
  checkActive();
  return { results: best?.results, sharedKeys, prunedKeys, innerSolves };
}
