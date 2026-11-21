import { inheritCanonicalEvaluatorCandidateUpperBound } from "../exact-mip-candidate-upper-bound.ts";
import { emitProfileEvent } from "../core/diagnostics.ts";
import { completeFeasibleMipStart, greedyMipStart, type GreedyMipStart } from "./initial-solution.ts";
import type { prepareExactMipModel } from "./model-preparation.ts";
import { prepareSingleGcdIncumbentBound } from "./single-gcd-signature-bound.ts";
import { improveBroadSingleGcdHint, improveSingleGcdHint, improveReducedSingleGcdHint } from "./single-gcd-hint.ts";
import type { ExactMipOptions } from "./types.ts";

type Prepared = NonNullable<Awaited<ReturnType<typeof prepareExactMipModel>>>;
type Bound = NonNullable<ReturnType<typeof prepareSingleGcdIncumbentBound>>;

export function verifiedSingleGcdScore(options: ExactMipOptions, prepared: Prepared, seed: GreedyMipStart): number | undefined {
  const { model, groups, factorEvaluator } = prepared;
  const indexes = { main: prepared.mainAttribute, det: prepared.detAttribute, ten: prepared.tenAttribute,
    crt: prepared.crtAttribute, dht: prepared.dhtAttribute, gcd: prepared.speedAttribute };
  // A sparse hint can guide a solver, but only a complete witness that passes
  // every original row can supply the cutoff for removing physical choices.
  const hint = completeFeasibleMipStart(options, model, groups, factorEvaluator, seed, indexes);
  if (hint === seed.hint || hint.size !== model.bounds.length) return;
  let q = 0;
  for (const group of groups) {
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
  options: ExactMipOptions, prepared: Prepared, checkActive: () => void,
): { options: ExactMipOptions; start: GreedyMipStart; factorValues: ReadonlyMap<string, ReadonlySet<number>> } | undefined {
  const { model } = prepared;
  if (options.constraints?.maxToughnessMode || model.gcdChoiceRanges.length !== 1) return;
  const forced = options.strategies?.factorReachability === "on";
  const additionalRange = [...model.ranges.keys()].some(axis => axis !== prepared.speedAttribute);
  const count = options.slots.reduce((sum, slot) => sum + slot.length, 0);
  // The deterministic coordinate seed costs up to six sweeps of the slot domain.
  if (count > 16_000 || (!forced && (!additionalRange || count < 512))) return;
  const maxEvaluations = 1 + 6 * (count + options.foods.length);
  const start = greedyMipStart(options, model, prepared.useDps, { maxEvaluations }, () => {
    checkActive();
    return false;
  });
  if (!start) return;
  let seed = improveSingleGcdHint(options, prepared, start, checkActive);
  let q = verifiedSingleGcdScore(options, prepared, seed);
  if (q === undefined && seed !== start) {
    seed = start;
    q = verifiedSingleGcdScore(options, prepared, seed);
  }
  if (q === undefined) return;
  const broadSeed = improveBroadSingleGcdHint(options, prepared, seed, checkActive);
  if (broadSeed !== seed) {
    const better = verifiedSingleGcdScore(options, prepared, broadSeed);
    if (better !== undefined && better > q) {
      seed = broadSeed;
      q = better;
    }
  }
  let bound = prepareSingleGcdIncumbentBound(options, prepared, q - prepared.groups.length, checkActive);
  if (!bound) return;
  const improved = improveReducedSingleGcdHint(options, prepared, seed, bound, checkActive);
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
