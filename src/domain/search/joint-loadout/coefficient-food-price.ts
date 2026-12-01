import { strictLogThresholdLoss } from "../core/exact-arithmetic.ts";
import { hasCanonicalEvaluatorCandidateUpperBound } from "../exact-mip-candidate-upper-bound.ts";
import { factorObjectiveLogScore } from "../exact-mip/factor-model.ts";
import { necessaryJobRatio } from "../exact-mip/joint-arithmetic.ts";
import type { JointSearchOptions } from "../exact-mip/joint-types.ts";
import { prepareExactMipModel } from "../exact-mip/model-preparation.ts";
import { prepareSingleGcdIncumbentBound } from "../exact-mip/single-gcd-signature-bound.ts";
import type { ExactMipResult } from "../exact-mip/types.ts";
import { strategyEnabled } from "../strategies.ts";
import type { FoodInfo } from "../types.ts";
import { normalizedJobValue } from "./score.ts";
import type { JobContext, Rational } from "./types.ts";

/** Retain all shared food identities that can still improve the legal incumbent. */
export async function priceCoefficientSharedFoods({
  source, contexts, independentOptima, incumbent, fixedGcdJob, remainingTimeLimit, checkActive,
}: {
  source: JointSearchOptions;
  contexts: readonly JobContext[];
  independentOptima: readonly ExactMipResult[];
  incumbent: Rational | undefined;
  fixedGcdJob: number;
  remainingTimeLimit: () => number | undefined;
  checkActive: () => void;
}): Promise<readonly FoodInfo[]> {
  const foods = source.jobs[0]!.options.foods;
  const job = source.jobs[fixedGcdJob];
  if (!source.sharedFood || contexts.length < 3 || contexts.length !== source.jobs.length ||
      independentOptima.length !== contexts.length || contexts.some((context) => !context.active) ||
      foods.length < 2 || foods.length > 20 || incumbent === undefined || incumbent.denominator <= 0n ||
      !strategyEnabled(source.strategies, "jointFactorCuts") || job === undefined ||
      job.options.constraints?.gcdChoices?.length !== 1 || job.options.equipmentAttributeExtractor !== undefined ||
      !hasCanonicalEvaluatorCandidateUpperBound(job.options) || job.options.objective !== source.objective) return foods;

  checkActive();
  const remaining = remainingTimeLimit();
  if (remaining !== undefined && (!Number.isFinite(remaining) || remaining < 1_000)) return foods;
  const upperBounds = contexts.map((context, index) =>
    normalizedJobValue(context, independentOptima[index]!, source.objective));
  if (upperBounds.some(({ denominator }) => denominator <= 0n)) return foods;
  const needed = necessaryJobRatio(incumbent, upperBounds, fixedGcdJob);
  if (needed.denominator <= 0n || needed.numerator <= 0n || needed.numerator > needed.denominator ||
      100n * needed.numerator < 99n * needed.denominator) return foods;

  // This optional proof gets only a small fraction of the global time budget.
  const deadline = performance.now() + Math.min(1_000, (remaining ?? 10_000) * 0.1);
  const exhausted = {};
  const checkPrice = () => {
    checkActive();
    if (performance.now() >= deadline) throw exhausted;
  };
  try {
    checkPrice();
    const prepared = await prepareExactMipModel(job.options);
    checkPrice();
    if (prepared === undefined || prepared.useDps !== (source.objective === "dps")) return foods;
    const baseline = factorObjectiveLogScore(job.baseline, prepared.useDps);
    if (!Number.isSafeInteger(baseline)) return foods;
    const minimum = BigInt(baseline) - BigInt(prepared.groups.length) -
      strictLogThresholdLoss(needed.numerator, needed.denominator);
    if (minimum < BigInt(Number.MIN_SAFE_INTEGER) || minimum > BigInt(Number.MAX_SAFE_INTEGER)) return foods;
    const bound = prepareSingleGcdIncumbentBound(job.options, prepared, Number(minimum), checkPrice);
    checkPrice();
    if (bound === undefined || bound.foodMask.length !== job.options.foods.length ||
        !bound.foodMask.some(Boolean)) return foods;
    const allowed = new Map<string, boolean>();
    for (const [index, food] of job.options.foods.entries()) {
      const key = source.foodIdentity(food);
      allowed.set(key, allowed.get(key) === true || bound.foodMask[index] !== 0);
    }
    // The mask covers candidate variants; the shared decision uses physical keys.
    if (foods.some((food) => !allowed.has(source.foodIdentity(food)))) return foods;
    const retained = foods.filter((food) => allowed.get(source.foodIdentity(food)) === true);
    return retained.length > 0 ? retained : foods;
  } catch (error) {
    if (error !== exhausted) throw error;
    checkActive();
    return foods;
  }
}
