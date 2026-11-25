import { linearPriceProposal } from "../core/highs-solver.ts";
import { inheritCanonicalEvaluatorCandidateUpperBound } from "../exact-mip-candidate-upper-bound.ts";
import { strategyEnabled } from "../strategies.ts";
import { getAttributeVector } from "./attributes.ts";
import { betterFactors } from "./factor-model.ts";
import { greedyMipStart, sparseMipStart, type GreedyMipStart } from "./initial-solution.ts";
import { prepareExactMipModel } from "./model-preparation.ts";
import { verifiedSingleGcdScore } from "./single-gcd-incumbent.ts";
import { priceNames, priceProblem, safePrices } from "./single-gcd-linear-prices.ts";
import { improveRestartedSingleGcdHint } from "./single-gcd-restart.ts";
import { enumeratePricedBranch, type ProofChoice } from "./single-gcd-priced-dp.ts";
import { fixedFoodProofDomain, type RawFactorInterval } from "./single-gcd-signature-bound.ts";
import type { ExactMipOptions } from "./types.ts";

type Prepared = NonNullable<Awaited<ReturnType<typeof prepareExactMipModel>>>;

const MAX_ENUMERATION_CANDIDATES = 8_000;

function physicalSlots(options: ExactMipOptions, prepared: Prepared, slots: number[][][], checkActive: () => void) {
  const rings = options.slots.flatMap((slot, i) => slot[0]?.ringSlotIndex === undefined ? [] : [i]);
  const result: ProofChoice[][] = [];
  const order = prepared.model.canonicalRingOrder;
  for (const [i, slot] of slots.entries()) {
    if (i === rings[1]) continue;
    const unique = new Map<string, ProofChoice>();
    const insert = (v: number[], picks: [number, number][]) => {
      const key = v.join(",");
      if (!unique.has(key)) unique.set(key, { v, picks });
    };
    if (i === rings[0]) {
      const right = rings[1];
      if (right === undefined || slot.length * slots[right]!.length > 1_000_000) return;
      for (const [k, v] of slot.entries()) {
        checkActive();
        if (unique.size > 100_000) return;
        const leftItem = options.slots[i]![k]!;
        for (const [j, w] of slots[right]!.entries()) {
          const rightItem = options.slots[right]![j]!;
          if (leftItem.itemId === rightItem.itemId && leftItem.isUnique) continue;
          if (order) {
            const first = order.firstSlotIndex === i ? k : j;
            const second = order.secondSlotIndex === i ? k : j;
            if (order.firstRanks[first]! > order.secondRanks[second]!) continue;
          }
          insert(v.map((value, axis) => value + w[axis]!), [[i, k], [right, j]]);
        }
      }
    } else {
      slot.forEach((v, k) => insert(v, [[i, k]]));
    }
    result.push([...unique.values()]);
  }
  return result;
}

function branchUpper(slots: ProofChoice[][], classes: RawFactorInterval[][], prices: number[]) {
  let upper = 0;
  for (const slot of slots) {
    let maximum = -Infinity;
    for (const { v } of slot) {
      let support = 0;
      for (let axis = 0; axis < prices.length; axis++) support += prices[axis]! * v[axis]!;
      maximum = Math.max(maximum, support);
    }
    upper += maximum;
  }
  for (const [axis, entries] of classes.entries()) {
    const p = prices[axis]!;
    upper += Math.max(...entries.map(entry => entry.q - p * (p >= 0 ? entry.min : entry.max)));
  }
  return upper;
}

/** A complete relaxation upper bound must be attained by a fully checked physical witness. */
export async function proveSingleGcdSelection(
  options: ExactMipOptions, prepared: Prepared, seed: GreedyMipStart, checkActive: () => void,
  variableGcd = false,
) {
  const initialQ = verifiedSingleGcdScore(options, prepared, seed);
  if (initialQ === undefined) return;
  const domain = fixedFoodProofDomain(options, prepared, checkActive, variableGcd);
  if (!domain || !domain.branches.length) return;
  const slots = physicalSlots(options, prepared, domain.slots, checkActive);
  if (!slots || slots.some(slot => !slot.length)) return;
  const initialFactors = prepared.factorEvaluator(getAttributeVector(seed.selection, seed.food,
    options.attributeIds, options.equipmentAttributeExtractor, options.statIndexes));
  if (!initialFactors) return;
  let best = seed;
  let bestFactors = initialFactors;
  let relaxedBestFactors = initialFactors;
  let verifiedMaximumQ = initialQ;
  let relaxedMaximumQ = initialQ;
  let qMinimum = initialQ - prepared.groups.length;
  const problem = priceProblem(domain.slots);
  const plans = [];
  for (const branch of domain.branches) {
    checkActive();
    const proposal = await linearPriceProposal(problem(branch.classes), priceNames);
    const prices = safePrices(proposal, branch.classes, domain.maximums) ??
      safePrices(priceNames.map(() => 0), branch.classes, domain.maximums);
    checkActive();
    if (!prices) return;
    const upper = branchUpper(slots, branch.classes, prices);
    if (upper >= qMinimum) plans.push({ ...branch, prices, upper });
  }
  plans.sort((a, b) => b.upper - a.upper);
  const budget = { transitions: 0, setup: 0 };
  for (const { classes, prices, upper, foodIndex } of plans) {
    if (upper < qMinimum) continue;
    const complete = enumeratePricedBranch(slots, classes, prices, () => qMinimum, budget, checkActive,
      (choices, values, q) => {
        const terminal = { ...initialFactors, weaponDamage: values[0]!, mainStat: values[1]!,
          determination: values[2]!, tenacity: values[3]!, critical: values[4]!, directHit: values[5]!,
          gcdCentiseconds: values[6]! };
        if (betterFactors(terminal, relaxedBestFactors, prepared.useDps)) relaxedBestFactors = terminal;
        relaxedMaximumQ = Math.max(relaxedMaximumQ, q);
        const improves = betterFactors(terminal, bestFactors, prepared.useDps);
        if (!improves && q <= verifiedMaximumQ) return;
        const selection = [...seed.selection];
        for (const { picks } of choices) for (const [slot, index] of picks) selection[slot] = options.slots[slot]![index]!;
        const food = options.foods[foodIndex];
        const hint = sparseMipStart(options.slots, options.foods, prepared.model.slotVariables, prepared.model.foodVariables, selection, food);
        if (!hint) return;
        const candidate = { selection, food, hint };
        if (verifiedSingleGcdScore(options, prepared, candidate) !== q) return;
        const factors = prepared.factorEvaluator(getAttributeVector(selection, food, options.attributeIds,
          options.equipmentAttributeExtractor, options.statIndexes));
        if (!factors || factors.weaponDamage !== terminal.weaponDamage || factors.mainStat !== terminal.mainStat ||
          factors.determination !== terminal.determination || factors.tenacity !== terminal.tenacity ||
          factors.critical !== terminal.critical || factors.directHit !== terminal.directHit ||
          factors.gcdCentiseconds !== terminal.gcdCentiseconds) return;
        if (improves) {
          best = candidate;
          bestFactors = factors;
        }
        verifiedMaximumQ = Math.max(verifiedMaximumQ, q);
        qMinimum = verifiedMaximumQ - prepared.groups.length;
      });
    if (!complete) return;
  }
  checkActive();
  if (!betterFactors(relaxedBestFactors, bestFactors, prepared.useDps) && relaxedMaximumQ === verifiedMaximumQ)
    return { start: best, maximumQ: verifiedMaximumQ, branches: domain.branches.length, transitions: budget.transitions };
}

export async function certifiedSingleGcdModel(
  options: ExactMipOptions, prepared: Prepared, start: GreedyMipStart | undefined,
  fullOptions: ExactMipOptions, fullPrepared: Prepared, checkActive: () => void,
  projectedDomain = false,
  variableGcd = false,
) {
  const count = options.slots.reduce((sum, slot) => sum + slot.length, 0);
  const foodCount = options.foods.length;
  const constrained = [...prepared.model.ranges.keys()].some(axis => axis !== prepared.speedAttribute);
  const forced = options.strategies?.singleJobIntegerEnumeration === "on";
  const automatic = projectedDomain || (constrained && count >= 512 && foodCount <= 8);
  if (!strategyEnabled(options.strategies, "singleJobIntegerEnumeration", automatic) || options.constraints?.maxToughnessMode ||
      count > MAX_ENUMERATION_CANDIDATES ||
      foodCount > 16 || (foodCount > 8 && foodCount * count > 48_000) ||
      prepared.model.resistanceAllocationVariables.length) return;
  const seed = start ?? greedyMipStart(options, prepared.model, prepared.useDps, { maxEvaluations: 50_000 },
    () => { checkActive(); return false; });
  if (!seed) return;
  const restarted = improveRestartedSingleGcdHint(options, prepared, seed, checkActive, forced, variableGcd);
  let proof = await proveSingleGcdSelection(options, prepared, restarted, checkActive, variableGcd);
  if (!proof && restarted !== seed && verifiedSingleGcdScore(options, prepared, restarted) === undefined)
    proof = await proveSingleGcdSelection(options, prepared, seed, checkActive, variableGcd);
  if (!proof) return;

  const { selection, food } = proof.start;
  const fullHint = sparseMipStart(fullOptions.slots, fullOptions.foods, fullPrepared.model.slotVariables,
    fullPrepared.model.foodVariables, selection, food);
  const fullQ = fullHint && verifiedSingleGcdScore(fullOptions, fullPrepared, { selection, food, hint: fullHint });
  if (fullQ === undefined) return;
  const fixed = inheritCanonicalEvaluatorCandidateUpperBound(options, { ...options,
    slots: selection.map(equipment => [equipment]), foods: food ? [food] : [] });
  // Keep the ordinary physical decoder and factor checks on the proven winner.
  const model = await prepareExactMipModel(fixed, prepared.primaryResourceSupportsEnabled);
  if (!model) return;
  const hint = sparseMipStart(fixed.slots, fixed.foods, model.model.slotVariables, model.model.foodVariables, selection, food);
  if (!hint || verifiedSingleGcdScore(fixed, model, { selection, food, hint }) !== fullQ) return;
  return { options: fixed, prepared: model, start: { selection, food, hint },
    statistics: { branches: proof.branches, transitions: proof.transitions, maximumQ: proof.maximumQ } };
}

/** Find a stronger physical lower bound inside the ordinary equipment subset of a priced domain. */
export async function improveSeedWithoutAllocations(
  options: ExactMipOptions, prepared: Prepared, start: GreedyMipStart | undefined, checkActive: () => void,
): Promise<GreedyMipStart | undefined> {
  const { model, speedAttribute } = prepared;
  const { constraints, foods } = options;
  if (!start || start.resistanceAllocations?.size || !prepared.useDps || constraints?.maxToughnessMode ||
      (constraints?.speedMin === undefined && constraints?.speedMax === undefined) ||
      !model.ranges.has(speedAttribute) || ![...model.ranges.keys()].some(axis => axis !== speedAttribute) ||
      model.resistanceAllocationVariables.length === 0 || foods.length === 0 || foods.length > 8 ||
      (prepared.groups.find(group => group.name === "gcd")?.classes.length ?? 0) < 2 ||
      !strategyEnabled(options.strategies, "singleJobIntegerEnumeration")) return;
  const count = options.slots.reduce((sum, slot) => sum + slot.length, 0);
  if (count > MAX_ENUMERATION_CANDIDATES || count * foods.length > 16_000 ||
      !strategyEnabled(options.strategies, "singleJobCandidateProjection", count >= 512)) return;
  checkActive();

  const slots = options.slots.map(slot => slot.filter(item => item.resistanceWeaponAdjust === undefined));
  if (!slots.every((slot, i) => slot.includes(start.selection[i]!))) return;
  const previousQ = verifiedSingleGcdScore(options, prepared, start);
  if (previousQ === undefined) return;

  const ordinary = inheritCanonicalEvaluatorCandidateUpperBound(options, { ...options, slots });
  const factorValues = new Map(prepared.groups.map(({ name, classes }) => [name, new Set(classes.map(entry => entry.value))]));
  const ordinaryPrepared = await prepareExactMipModel(ordinary, prepared.primaryResourceSupportsEnabled, undefined, factorValues);
  checkActive();
  if (!ordinaryPrepared) return;
  const hint = sparseMipStart(slots, foods, ordinaryPrepared.model.slotVariables, ordinaryPrepared.model.foodVariables,
    start.selection, start.food);
  if (!hint) return;
  const certificate = await certifiedSingleGcdModel(ordinary, ordinaryPrepared, { ...start, hint }, options, prepared,
    checkActive, true, true);
  checkActive();
  if (!certificate) return;

  // Use this witness as a lower bound and retain the mixed-domain proof.
  const { selection, food } = certificate.start;
  const originalHint = sparseMipStart(options.slots, foods, model.slotVariables, model.foodVariables, selection, food);
  if (!originalHint) return;
  const candidate = { selection, food, hint: originalHint };
  if ((verifiedSingleGcdScore(options, prepared, candidate) ?? -Infinity) > previousQ) return candidate;
}
