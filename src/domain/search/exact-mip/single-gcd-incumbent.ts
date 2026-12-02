import { inheritCanonicalEvaluatorCandidateUpperBound } from "../exact-mip-candidate-upper-bound.ts";
import { emitProfileEvent } from "../core/diagnostics.ts";
import { strategyEnabled } from "../strategies.ts";
import { completeFeasibleMipStart, greedyMipStart, sparseMipStart, type GreedyMipStart } from "./initial-solution.ts";
import { prepareExactMipModel } from "./model-preparation.ts";
import { prepareSingleGcdIncumbentBound } from "./single-gcd-signature-bound.ts";
import { improveBroadSingleGcdHint, improveSingleGcdHint, improveReducedSingleGcdHint } from "./single-gcd-hint.ts";
import { improveRestartedSingleGcdHint } from "./single-gcd-restart.ts";
import { improveResistanceSingleGcdHint } from "./single-gcd-resistance-hint.ts";
import { proposeSpeedRangeSeed } from "./single-gcd-speed-seed.ts";
import { DETAILED_PRICE_CANDIDATES, projectSingleGcdPrices, supportsSingleGcdPricing } from "./single-gcd-price-projection.ts";
import type { ExactMipOptions } from "./types.ts";
import { pruneCoveredAllocations } from "./allocation-dominance.ts";
import { bindAllocationPriceRows } from "./allocation-price-bounds.ts";
import { projectMaximumTenacityDomain } from "./maximum-tenacity-domain.ts";
import { fixedWeaponPriceGroups } from "./fixed-weapon-price-groups.ts";

type Prepared = NonNullable<Awaited<ReturnType<typeof prepareExactMipModel>>>;
type Bound = NonNullable<ReturnType<typeof prepareSingleGcdIncumbentBound>>;
export type SingleJobProjection = {
  options: ExactMipOptions;
  start: GreedyMipStart;
  factorValues?: ReadonlyMap<string, ReadonlySet<number>>;
  addAllocationRows?: (model: Prepared["model"], checkActive: () => void) => void;
};
type Projection = SingleJobProjection & Required<Pick<SingleJobProjection, "factorValues">>;

function verifiedSingleGcdHint(options: ExactMipOptions, prepared: Prepared, seed: GreedyMipStart): Map<string, number> | undefined {
  const { model, groups, factorEvaluator } = prepared;
  const indexes = { main: prepared.mainAttribute, det: prepared.detAttribute, ten: prepared.tenAttribute,
    crt: prepared.crtAttribute, dht: prepared.dhtAttribute, gcd: prepared.speedAttribute };
  // A sparse hint can guide a solver, but only a complete witness that passes
  // every original row can supply the cutoff for removing physical choices.
  const hint = completeFeasibleMipStart(options, model, groups, factorEvaluator, seed, indexes);
  return hint !== seed.hint && hint.size === model.bounds.length ? hint : undefined;
}

export function verifiedSingleGcdScore(options: ExactMipOptions, prepared: Prepared, seed: GreedyMipStart): number | undefined {
  const hint = verifiedSingleGcdHint(options, prepared, seed);
  if (!hint) return;
  let q = 0;
  for (const group of prepared.groups) {
    const chosen = group.classes.filter(entry => hint.get(entry.variable) === 1);
    if (chosen.length !== 1) return;
    q += chosen[0]!.q;
  }
  return Number.isSafeInteger(q) ? q : undefined;
}

function intersectBounds(first: Bound, second: Bound): Bound {
  return {
    slotMasks: first.slotMasks.map((mask, slot) => mask.map((flag, index) => flag & second.slotMasks[slot]![index]!)),
    foodMask: first.foodMask.map((flag, index) => flag & second.foodMask[index]!),
    groups: first.groups.map((group, index) => {
      const other = new Set(second.groups[index]!.classes);
      return { ...group, classes: group.classes.filter(entry => other.has(entry)) };
    }),
  };
}

/** Remove choices only when all their tuples fall below a verified legal incumbent's Q band. */
export function projectSingleGcdIncumbent(
  options: ExactMipOptions, prepared: Prepared, checkActive: () => void, existing?: GreedyMipStart, variableGcd = false,
): Projection | undefined {
  const { model } = prepared;
  if (options.constraints?.maxToughnessMode || (!variableGcd && model.gcdChoiceRanges.length !== 1)) return;
  const forced = options.strategies?.singleJobCandidateProjection === "on";
  const count = options.slots.reduce((sum, slot) => sum + slot.length, 0);
  if (!strategyEnabled(options.strategies, "singleJobCandidateProjection", count >= 256)) return;
  // Six coordinate sweeps are bounded on smaller domains. Wide domains can
  // still use the full support bound with an already available physical seed.
  const searchSeed = count <= DETAILED_PRICE_CANDIDATES;
  const maxEvaluations = 1 + 6 * (count + options.foods.length);
  const start = searchSeed ? greedyMipStart(options, model, prepared.useDps, { maxEvaluations }, () => {
    checkActive();
    return false;
  }) : existing;
  if (!start) return;
  let seed = start;
  if (searchSeed) seed = variableGcd
    ? improveRestartedSingleGcdHint(options, prepared, start, checkActive, true, true, 600_000)
    : improveSingleGcdHint(options, prepared, start, checkActive);
  let q = verifiedSingleGcdScore(options, prepared, seed);
  if (q === undefined && seed !== start) {
    seed = start;
    q = verifiedSingleGcdScore(options, prepared, seed);
  }
  if (q === undefined) return;
  const searchFixedHint = searchSeed && !variableGcd;
  const broadSeed = searchFixedHint ? improveBroadSingleGcdHint(options, prepared, seed, checkActive) : seed;
  if (broadSeed !== seed) {
    const better = verifiedSingleGcdScore(options, prepared, broadSeed);
    if (better !== undefined && better > q) {
      seed = broadSeed;
      q = better;
    }
  }
  let bound = prepareSingleGcdIncumbentBound(options, prepared, q - prepared.groups.length, checkActive, variableGcd);
  if (!bound) return;
  const improved = searchFixedHint ? improveReducedSingleGcdHint(options, prepared, seed, bound, checkActive) : seed;
  if (improved !== seed) {
    const better = verifiedSingleGcdScore(options, prepared, improved);
    if (better !== undefined && better > q) {
      const tighter = prepareSingleGcdIncumbentBound(options, prepared, better - prepared.groups.length, checkActive);
      if (tighter) bound = intersectBounds(bound, tighter);
      seed = improved;
      q = better;
    }
  }
  const { groups, slotMasks, foodMask } = bound;
  const slots = options.slots.map((slot, i) => slot.filter((_, k) => slotMasks[i]![k] === 1));
  const foods = options.foods.filter((_, k) => foodMask[k] === 1);
  const retained = slots.reduce((sum, slot) => sum + slot.length, 0);
  const factorChanged = groups.some((group, index) => group.classes.length < prepared.groups[index]!.classes.length);
  if (retained === count && foods.length === options.foods.length && !factorChanged) return;
  // Removing most food choices also removes their coupled bonus rows, even
  // when many of the same pieces of gear remain possible under one food.
  if (!forced && retained * 3 > count * 2 && foods.length * 2 > options.foods.length) return;
  if (!slots.every((slot, i) => slot.includes(seed.selection[i]!)) || !seed.food || !foods.includes(seed.food)) return;
  emitProfileEvent(options.onSolverProgress, "HiGHS", options.job + ":single_gcd_incumbent", "single-gcd-incumbent", {
    candidatesBefore: count, candidatesAfter: retained, foodsBefore: options.foods.length, foodsAfter: foods.length, seedQ: q,
  });
  checkActive();
  // Rebuilding changes column names and can clip endpoint intervals. Integer
  // factor values identify the surviving classes in the new physical domain.
  const factorValues = new Map(groups.map(group => [group.name, new Set(group.classes.map(entry => entry.value))]));
  return { options: inheritCanonicalEvaluatorCandidateUpperBound(options, { ...options, slots, foods }), start: seed, factorValues };
}

function remapSeed(options: ExactMipOptions, prepared: Prepared, seed: GreedyMipStart) {
  const hint = sparseMipStart(options.slots, options.foods, prepared.model.slotVariables, prepared.model.foodVariables,
    seed.selection, seed.food);
  return hint && { ...seed, hint };
}

/** A verified achievable tenacity bounds the first phase before its optimum is known. */
export function projectAttainableTenacity(
  options: ExactMipOptions, prepared: Prepared, checkActive: () => void,
): SingleJobProjection | undefined {
  const count = options.slots.reduce((total, slot) => total + slot.length, 0);
  const axis = prepared.tenAttribute;
  if (!options.constraints?.maxToughnessMode || axis === undefined || options.attributeIds[axis] !== options.toughnessAttributeId ||
      !strategyEnabled(options.strategies, "singleJobCandidateProjection", count >= 512)) return;
  const finalTenacity = prepared.model.finalVariables[axis]!;
  let verified: { start: GreedyMipStart; tenacity: number } | undefined;
  const start = proposeSpeedRangeSeed(options, prepared, checkActive, seed => {
    const tenacity = verifiedSingleGcdHint(options, prepared, seed)?.get(finalTenacity);
    if (tenacity === undefined || !Number.isSafeInteger(tenacity) || tenacity < 0) return;
    verified = { start: seed, tenacity };
    return tenacity;
  });
  if (!start || verified?.start !== start) return;
  const minimum = verified.tenacity;
  const domain = projectMaximumTenacityDomain(options, prepared.model, minimum, checkActive);
  if (!domain || !domain.slots.every((slot, i) => slot.includes(start.selection[i]!)) ||
      (start.food !== undefined && !domain.foods.includes(start.food))) return;
  const retained = domain.slots.reduce((total, slot) => total + slot.length, 0);
  if (retained === count && domain.foods.length === options.foods.length) return;
  const halved = retained * 2 <= count || (options.foods.length > 1 && domain.foods.length * 2 <= options.foods.length);
  if (!strategyEnabled(options.strategies, "singleJobCandidateProjection", halved)) return;
  emitProfileEvent(options.onSolverProgress, "HiGHS", options.job + ":attainable_tenacity_domain", "attainable-tenacity-domain", {
    candidatesBefore: count, candidatesAfter: retained, foodsBefore: options.foods.length, foodsAfter: domain.foods.length, minimum,
  });
  return { start, options: inheritCanonicalEvaluatorCandidateUpperBound(options, {
    ...options, ...domain, constraints: { ...options.constraints, toughMin: Math.max(options.constraints.toughMin ?? 0, minimum) },
  }) };
}

/** Search a small high-main-stat neighborhood for a witness. Pricing still sees every original option. */
async function improveWideDomainSeed(
  options: ExactMipOptions, prepared: Prepared, seed: GreedyMipStart, checkActive: () => void, variableGcd: boolean,
): Promise<GreedyMipStart> {
  const slots = options.slots.map((slot, i) => {
    const vectors = prepared.model.fixedEquipmentAttributes[i]!;
    let highest = -Infinity, second = -Infinity;
    for (let j = 0; j < slot.length; j++) {
      if ((j & 255) === 0) checkActive();
      const value = vectors[j]![prepared.mainAttribute]!;
      if (value > highest) { second = highest; highest = value; }
      else if (value < highest && value > second) second = value;
    }
    return slot.filter((item, j) => item === seed.selection[i] || vectors[j]![prepared.mainAttribute]! >= second);
  });
  if (slots.reduce((total, slot) => total + slot.length, 0) > 2_048) return seed;
  const sample = inheritCanonicalEvaluatorCandidateUpperBound(options, { ...options, slots });
  const model = await prepareExactMipModel(sample, prepared.primaryResourceSupportsEnabled);
  checkActive();
  if (!model) return seed;
  let candidate = remapSeed(sample, model, seed);
  if (!candidate) return seed;
  candidate = improveRestartedSingleGcdHint(sample, model, candidate, checkActive, true, variableGcd);
  if (!variableGcd) candidate = improveBroadSingleGcdHint(sample, model, candidate, checkActive);
  if (model.model.resistanceAllocationVariables.length) {
    candidate = improveResistanceSingleGcdHint(sample, model, candidate, checkActive,
      start => verifiedSingleGcdScore(sample, model, start), variableGcd) ?? candidate;
  }
  if (candidate.selection === seed.selection && candidate.food === seed.food && candidate.resistanceAllocations === seed.resistanceAllocations) return seed;
  const full = remapSeed(options, prepared, candidate);
  return full && (verifiedSingleGcdScore(options, prepared, full) ?? -Infinity) >
    (verifiedSingleGcdScore(options, prepared, seed) ?? -Infinity) ? full : seed;
}

/** Price the full allocation domain after validating a physical incumbent on its original rows. */
export async function projectSingleGcdPricedIncumbent(
  options: ExactMipOptions, prepared: Prepared, existing: GreedyMipStart | undefined, checkActive: () => void,
  variableGcd = false,
): Promise<Projection | undefined> {
  const { model } = prepared;
  const count = options.slots.reduce((sum, slot) => sum + slot.length, 0);
  const adjustable = model.resistanceAllocationVariables.length > 0;
  const hasOtherRange = [...model.ranges.keys()].some(axis => axis !== prepared.speedAttribute);
  const forced = options.strategies?.singleJobCandidateProjection === "on";
  // The enumeration joins both rings into physical choices before processing ordinary slots.
  const ringPairs = options.slots.reduce((pairs, slot) => slot[0]?.ringSlotIndex === undefined ? pairs : pairs * slot.length, 1);
  const automatic = count >= 512 &&
    !(!adjustable && hasOtherRange && options.foods.length <= 8 && count <= 8_000 && ringPairs <= 100_000);
  if (options.constraints?.maxToughnessMode || (!variableGcd && model.gcdChoiceRanges.length !== 1) ||
      !strategyEnabled(options.strategies, "singleJobCandidateProjection", automatic)) return;
  const priceGroups = fixedWeaponPriceGroups(prepared, checkActive);
  const pricing = priceGroups ? { ...prepared, groups: priceGroups } : prepared;
  if (!supportsSingleGcdPricing(options, pricing, count)) return;
  const verify = (start: GreedyMipStart) => verifiedSingleGcdScore(options, prepared, start);
  let seed = existing ?? greedyMipStart(options, model, prepared.useDps, { maxEvaluations: 50_000 },
    () => { checkActive(); return false; });
  const tenacity = prepared.tenAttribute;
  // A wide domain with a legal start benefits from balancing two hard axes
  // only when some equipment choices can actually miss the tenacity floor.
  const improveWideStart = count > DETAILED_PRICE_CANDIDATES && tenacity !== undefined &&
    (model.ranges.get(tenacity)?.min ?? 0) > model.finalMinimums[tenacity]!;
  const hasSpeedRange = model.gcdChoiceRanges.length > 0 || model.ranges.has(prepared.speedAttribute);
  if (hasSpeedRange && hasOtherRange && (!seed || improveWideStart)) {
    const proposed = proposeSpeedRangeSeed(options, prepared, checkActive, verify);
    if (proposed && (!seed || (verify(proposed) ?? -Infinity) > (verify(seed) ?? -Infinity))) seed = proposed;
  }
  if (seed && count > DETAILED_PRICE_CANDIDATES) seed = await improveWideDomainSeed(options, prepared, seed, checkActive, variableGcd);
  if (seed) {
    const ordinary = improveRestartedSingleGcdHint(options, pricing, seed, checkActive, forced, variableGcd);
    if (ordinary !== seed && (verify(ordinary) ?? -Infinity) > (verify(seed) ?? -Infinity)) seed = ordinary;
  }
  if (adjustable) seed = improveResistanceSingleGcdHint(options, prepared, seed, checkActive, verify, variableGcd);
  if (!seed) return;
  const q = verify(seed);
  if (q === undefined) return;
  const bound = await projectSingleGcdPrices(options, pricing, q - prepared.groups.length, checkActive, variableGcd);
  if (!bound) return;
  if (adjustable && strategyEnabled(options.strategies, "candidateDominance")) {
    pruneCoveredAllocations(options.slots, model, bound.slotMasks, seed.selection, checkActive);
  }
  const slots = options.slots.map((slot, i) => slot.filter((_, k) => bound.slotMasks[i]![k]));
  const foods = options.foods.filter((_, i) => bound.foodMask[i]);
  if (!slots.every((slot, i) => slot.includes(seed.selection[i]!)) || !seed.food || !foods.includes(seed.food)) return;
  const retained = slots.reduce((sum, slot) => sum + slot.length, 0);
  const factorValues = new Map(bound.groups.map(group => [group.name, new Set(group.classes.map(entry => entry.value))]));
  if (priceGroups) {
    // Only the original factor classes can be used to rebuild the physical proof model.
    const weapon = prepared.groups.find(group => group.name === "weapon")!;
    factorValues.set("weapon", new Set(weapon.classes.map(entry => entry.value)));
  }
  const addAllocationRows = bound.allocationBounds && bindAllocationPriceRows(slots, bound.allocationBounds);
  if (!addAllocationRows && retained === count && foods.length === options.foods.length &&
      prepared.groups.every(group => factorValues.get(group.name)!.size === group.classes.length)) return;
  emitProfileEvent(options.onSolverProgress, "HiGHS", options.job + ":single_gcd_prices", "single-gcd-prices", {
    candidatesBefore: count, candidatesAfter: retained, foodsBefore: options.foods.length, foodsAfter: foods.length, seedQ: q,
  });
  return { options: inheritCanonicalEvaluatorCandidateUpperBound(options, { ...options, slots, foods }),
    start: seed, factorValues, addAllocationRows };
}
