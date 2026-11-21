import { linearPriceProposal } from "../core/highs-solver.ts";
import { inheritCanonicalEvaluatorCandidateUpperBound } from "../exact-mip-candidate-upper-bound.ts";
import { getAttributeVector } from "./attributes.ts";
import { exactProduct } from "./factor-model.ts";
import { greedyMipStart, sparseMipStart, type GreedyMipStart } from "./initial-solution.ts";
import { prepareExactMipModel } from "./model-preparation.ts";
import { verifiedSingleGcdScore } from "./single-gcd-incumbent.ts";
import { improveRestartedSingleGcdHint } from "./single-gcd-restart.ts";
import { enumeratePricedBranch, type ProofChoice } from "./single-gcd-priced-dp.ts";
import { fixedFoodProofDomain, type RawFactorInterval } from "./single-gcd-signature-bound.ts";
import type { ExactMipOptions } from "./types.ts";

type Prepared = NonNullable<Awaited<ReturnType<typeof prepareExactMipModel>>>;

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

const PRICE_SCALE = 1_000_000_000;
const priceNames = Array.from({ length: 7 }, (_, i) => "p" + i);

/** Minimize sum of slot and factor supports over a small continuous dual. Only prices leave this LP. */
function priceProblem(slots: number[][][]) {
  const slotNames = slots.map((_, i) => "e" + i);
  const factorNames = priceNames.map((_, i) => "g" + i);
  const lines = ["Minimize", " obj: " + [...slotNames, ...factorNames].join(" + "), "Subject To"];
  for (const [i, slot] of slots.entries()) {
    for (const [k, v] of slot.entries()) {
      const terms = v.flatMap((x, axis) => x ? [" - " + x + " " + priceNames[axis]] : []);
      lines.push(" s" + i + "_" + k + ": " + slotNames[i] + terms.join("") + " >= 0");
    }
  }
  const base = lines.join("\n");
  const bounds = ["Bounds", ...[...slotNames, ...factorNames, ...priceNames].map(name => " " + name + " free"), "End"];
  return (classes: RawFactorInterval[][]) => {
    const factors: string[] = [];
    for (const [i, entries] of classes.entries()) {
      for (const [k, entry] of entries.entries()) {
        for (const x of new Set([entry.min, entry.max])) {
          factors.push(" c" + i + "_" + k + "_" + x + ": " + factorNames[i] +
            (x ? " + " + x + " " + priceNames[i] : "") + " >= " + entry.q / PRICE_SCALE);
        }
      }
    }
    return [base, ...factors, ...bounds].join("\n");
  };
}

function safePrices(proposed: number[] | undefined, classes: RawFactorInterval[][], maximums: number[]) {
  const prices = proposed?.map(value => Math.round(value * PRICE_SCALE));
  if (!prices || prices.length !== maximums.length || !prices.every(Number.isSafeInteger)) return;
  // Each bound is made of a constant number of signed partial sums: prefix, suffix,
  // residual maxima, and their differences in the conditional test.
  const magnitude = classes.reduce((sum, entries, axis) => sum +
    BigInt(Math.abs(prices[axis]!)) * BigInt(maximums[axis]!) +
    BigInt(entries.reduce((max, entry) => Math.max(max, Math.abs(entry.q)), 0)), 0n);
  if (8n * magnitude > BigInt(Number.MAX_SAFE_INTEGER)) return;
  return prices;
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
) {
  const initialQ = verifiedSingleGcdScore(options, prepared, seed);
  if (initialQ === undefined) return;
  const domain = fixedFoodProofDomain(options, prepared, checkActive);
  if (!domain || !domain.branches.length) return;
  const slots = physicalSlots(options, prepared, domain.slots, checkActive);
  if (!slots || slots.some(slot => !slot.length)) return;
  const initialFactors = prepared.factorEvaluator(getAttributeVector(seed.selection, seed.food,
    options.attributeIds, options.equipmentAttributeExtractor, options.statIndexes));
  if (!initialFactors) return;
  let best = seed;
  let bestProduct = exactProduct(initialFactors);
  let relaxedProduct = bestProduct;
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
        const product = values.slice(0, 6).reduce((result, value) => result * BigInt(value), 1n);
        if (product > relaxedProduct) relaxedProduct = product;
        relaxedMaximumQ = Math.max(relaxedMaximumQ, q);
        if (product <= bestProduct && q <= verifiedMaximumQ) return;
        const selection = [...seed.selection];
        for (const { picks } of choices) for (const [slot, index] of picks) selection[slot] = options.slots[slot]![index]!;
        const food = options.foods[foodIndex];
        const hint = sparseMipStart(options.slots, options.foods, prepared.model.slotVariables, prepared.model.foodVariables, selection, food);
        if (!hint) return;
        const candidate = { selection, food, hint };
        if (verifiedSingleGcdScore(options, prepared, candidate) !== q) return;
        const factors = prepared.factorEvaluator(getAttributeVector(selection, food, options.attributeIds,
          options.equipmentAttributeExtractor, options.statIndexes));
        if (!factors || exactProduct(factors) !== product || factors.gcdCentiseconds !== initialFactors.gcdCentiseconds) return;
        if (product > bestProduct) {
          best = candidate;
          bestProduct = product;
        }
        verifiedMaximumQ = Math.max(verifiedMaximumQ, q);
        qMinimum = verifiedMaximumQ - prepared.groups.length;
      });
    if (!complete) return;
  }
  checkActive();
  if (relaxedProduct === bestProduct && relaxedMaximumQ === verifiedMaximumQ)
    return { start: best, maximumQ: verifiedMaximumQ, branches: domain.branches.length, transitions: budget.transitions };
}

export async function certifiedSingleGcdModel(
  options: ExactMipOptions, prepared: Prepared, start: GreedyMipStart | undefined,
  fullOptions: ExactMipOptions, fullPrepared: Prepared, checkActive: () => void,
) {
  const count = options.slots.reduce((sum, slot) => sum + slot.length, 0);
  const constrained = [...prepared.model.ranges.keys()].some(axis => axis !== prepared.speedAttribute);
  const forced = options.strategies?.factorReachability === "on";
  if ((!forced && (!constrained || count < 512)) || options.constraints?.maxToughnessMode || count > 8_000 ||
      options.foods.length > 8 || prepared.model.resistanceAllocationVariables.length) return;
  const seed = start ?? greedyMipStart(options, prepared.model, prepared.useDps, { maxEvaluations: 50_000 },
    () => { checkActive(); return false; });
  if (!seed) return;
  const restarted = improveRestartedSingleGcdHint(options, prepared, seed, checkActive);
  let proof = await proveSingleGcdSelection(options, prepared, restarted, checkActive);
  if (!proof && restarted !== seed && verifiedSingleGcdScore(options, prepared, restarted) === undefined)
    proof = await proveSingleGcdSelection(options, prepared, seed, checkActive);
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
