import { strictLogThresholdLoss } from "../core/exact-arithmetic.ts";
import { hasCanonicalEvaluatorCandidateUpperBound, inheritCanonicalEvaluatorCandidateUpperBound } from "../exact-mip-candidate-upper-bound.ts";
import { factorObjectiveLogScore } from "../exact-mip/factor-model.ts";
import { necessaryJobRatio } from "../exact-mip/joint-arithmetic.ts";
import type { JointSearchOptions } from "../exact-mip/joint-types.ts";
import { prepareExactMipModel } from "../exact-mip/model-preparation.ts";
import { prepareSingleGcdIncumbentBound } from "../exact-mip/single-gcd-signature-bound.ts";
import type { ExactMipResult } from "../exact-mip/types.ts";
import { strategyEnabled } from "../strategies.ts";
import type { FoodInfo } from "../types.ts";
import { intersectSharedIdentities } from "./shared-identity-intersection.ts";
import { normalizedJobValue } from "./score.ts";
import type { JobContext, Rational } from "./types.ts";

type PricingOptions = {
  source: JointSearchOptions;
  contexts: readonly JobContext[];
  independentOptima: readonly ExactMipResult[];
  incumbent: Rational | undefined;
  fixedGcdJob: number;
  remainingTimeLimit: () => number | undefined;
  checkActive: () => void;
};

async function priceFixedGcdSelections({
  source, contexts, independentOptima, incumbent, fixedGcdJob, remainingTimeLimit, checkActive,
}: PricingOptions) {
  const job = source.jobs[fixedGcdJob];
  if (contexts.length !== source.jobs.length ||
      independentOptima.length !== contexts.length || contexts.some((context) => !context.active) ||
      incumbent === undefined || incumbent.denominator <= 0n ||
      !strategyEnabled(source.strategies, "jointFactorCuts") || job === undefined ||
      job.options.constraints?.gcdChoices?.length !== 1 || job.options.equipmentAttributeExtractor !== undefined ||
      !hasCanonicalEvaluatorCandidateUpperBound(job.options) || job.options.objective !== source.objective) return;

  checkActive();
  const remaining = remainingTimeLimit();
  if (remaining !== undefined && (!Number.isFinite(remaining) || remaining < 1_000)) return;
  const upperBounds = contexts.map((context, index) =>
    normalizedJobValue(context, independentOptima[index]!, source.objective));
  if (upperBounds.some(({ denominator }) => denominator <= 0n)) return;
  const needed = necessaryJobRatio(incumbent, upperBounds, fixedGcdJob);
  if (needed.denominator <= 0n || needed.numerator <= 0n || needed.numerator > needed.denominator ||
      100n * needed.numerator < 99n * needed.denominator) return;

  // This optional proof gets only a small fraction of the global time budget.
  const deadline = performance.now() + Math.min(1_000, (remaining ?? 10_000) * 0.1);
  const exhausted = {};
  const checkPrice = () => {
    checkActive();
    if (performance.now() >= deadline) throw exhausted;
  };
  try {
    checkPrice();
    const prepared = await prepareExactMipModel(job.options, false, undefined, undefined, { allowLocalRingOrder: false });
    checkPrice();
    if (prepared === undefined || prepared.useDps !== (source.objective === "dps")) return;
    const baseline = factorObjectiveLogScore(job.baseline, prepared.useDps);
    if (!Number.isSafeInteger(baseline)) return;
    const minimum = BigInt(baseline) - BigInt(prepared.groups.length) -
      strictLogThresholdLoss(needed.numerator, needed.denominator);
    if (minimum < BigInt(Number.MIN_SAFE_INTEGER) || minimum > BigInt(Number.MAX_SAFE_INTEGER)) return;
    const bound = prepareSingleGcdIncumbentBound(job.options, prepared, Number(minimum), checkPrice);
    checkPrice();
    if (bound === undefined || bound.foodMask.length !== job.options.foods.length ||
        !bound.foodMask.some(Boolean)) return;
    return bound;
  } catch (error) {
    if (error !== exhausted) throw error;
    checkActive();
    return;
  }
}

/** Retain all shared food identities that can still improve the legal incumbent. */
export async function priceCoefficientSharedFoods(args: PricingOptions): Promise<readonly FoodInfo[]> {
  const { source, contexts, fixedGcdJob } = args;
  const foods = source.jobs[0]!.options.foods;
  if (!source.sharedFood || contexts.length < 3 || foods.length < 2 || foods.length > 20) return foods;
  const bound = await priceFixedGcdSelections(args);
  if (bound === undefined) return foods;
  const job = source.jobs[fixedGcdJob]!;
  const allowed = new Map<string, boolean>();
  for (const [index, food] of job.options.foods.entries()) {
    const key = source.foodIdentity(food);
    allowed.set(key, allowed.get(key) === true || bound.foodMask[index] !== 0);
  }
  // The mask covers candidate variants; the shared decision uses physical keys.
  if (foods.some((food) => !allowed.has(source.foodIdentity(food)))) return foods;
  const retained = foods.filter((food) => allowed.get(source.foodIdentity(food)) === true);
  return retained.length > 0 ? retained : foods;
}

/** A strict improvement needs each job's ratio above the incumbent minus all other certified caps. */
export async function priceJointGcdCandidates(args: Omit<PricingOptions, "fixedGcdJob">): Promise<JointSearchOptions | undefined> {
  const { source } = args;
  if (!strategyEnabled(source.strategies, "singleJobCandidateProjection") ||
      !source.sharedFood || source.commonSlotProjections?.length || source.jobs.some(({ options }) =>
    options.foods.length === 0 || options.foods.length > 20)) return source;
  const jobs = [...source.jobs];
  let changed = false;
  for (const [fixedGcdJob, job] of source.jobs.entries()) {
    const bound = await priceFixedGcdSelections({ ...args, fixedGcdJob });
    if (bound === undefined || bound.slotMasks.length !== job.options.slots.length ||
        job.options.slots.some((slot, index) => bound.slotMasks[index]!.length !== slot.length)) continue;
    const slots = job.options.slots.map((slot, index) => slot.filter((_, candidate) => bound.slotMasks[index]![candidate]));
    const foods = job.options.foods.filter((_, index) => bound.foodMask[index]);
    if (slots.some((slot) => slot.length === 0) || foods.length === 0 ||
        (foods.length === job.options.foods.length && slots.every((slot, i) => slot.length === job.options.slots[i]!.length))) continue;
    jobs[fixedGcdJob] = { ...job, options: inheritCanonicalEvaluatorCandidateUpperBound(job.options, { ...job.options, slots, foods }) };
    changed = true;
  }
  // Independent masks can leave different domains in the two ring positions.
  return changed ? intersectSharedIdentities({ ...source, canonicalSharedRingPair: false }, jobs) : source;
}
