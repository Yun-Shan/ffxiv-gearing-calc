import { emitProfileEvent } from "../core/diagnostics.ts";
import {
  hasCanonicalEvaluatorCandidateUpperBound,
  inheritCanonicalEvaluatorCandidateUpperBound,
} from "../exact-mip-candidate-upper-bound.ts";
import { strategyEnabled } from "../strategies.ts";
import { buildLinearAttributeModel } from "./attribute-model.ts";
import { getAttributeVector } from "./attributes.ts";
import { betterFactors } from "./factor-model.ts";
import { sparseMipStart, type GreedyMipStart } from "./initial-solution.ts";
import { prepareExactMipModel } from "./model-preparation.ts";
import { projectSingleGcdDomain } from "./single-gcd-domain.ts";
import { projectSingleGcdIncumbent, projectSingleGcdPricedIncumbent } from "./single-gcd-incumbent.ts";
import { certifiedSingleGcdModel } from "./single-gcd-price-proof.ts";
import { variableGcdSpeedRanges } from "./single-gcd-speed-ranges.ts";
import type { ExactMipOptions } from "./types.ts";

type Prepared = Parameters<typeof certifiedSingleGcdModel>[1];
type Certificate = NonNullable<Awaited<ReturnType<typeof certifiedSingleGcdModel>>>;

/** Reuse complete fixed-tier proofs when the original speed domain splits into a few disconnected tiers. */
export async function certifySeparatedGcdTiers(
  options: ExactMipOptions, prepared: Prepared, checkActive: () => void,
): Promise<Certificate | undefined> {
  checkActive();
  const { constraints } = options;
  const tiers = constraints?.gcdChoices;
  if (!tiers || tiers.length < 2 || tiers.length > 3 || constraints.maxToughnessMode ||
      !options.gcdToSpeedRange || options.equipmentAttributeExtractor !== undefined ||
      !hasCanonicalEvaluatorCandidateUpperBound(options)) return;
  const count = options.slots.reduce((sum, slot) => sum + slot.length, 0);
  if (count > 16_000 || tiers.length * count > 36_000 ||
      !strategyEnabled(options.strategies, "singleJobIntegerEnumeration", count >= 512) ||
      ![...prepared.model.ranges].some(([axis, { min, max }]) =>
        axis !== prepared.speedAttribute && (min !== undefined || max !== undefined))) return;
  const { gcdChoiceRanges } = prepared.model;
  if (gcdChoiceRanges.length !== tiers.length ||
      variableGcdSpeedRanges(options, prepared.model, prepared.speedAttribute, checkActive)?.length !== tiers.length) return;
  const uncoveredRanges = new Set(gcdChoiceRanges.map(({ min, max }) => `${min}:${max}`));
  const resourceSupports = prepared.primaryResourceSupportsEnabled;
  const candidateProjectionEnabled = strategyEnabled(options.strategies, "singleJobCandidateProjection");

  let winner: Certificate | undefined;
  let winnerFactors: ReturnType<Prepared["factorEvaluator"]>;
  const statistics = { branches: 0, transitions: 0, maximumQ: -Infinity };
  for (const tier of tiers) {
    checkActive();
    let tierOptions: ExactMipOptions = inheritCanonicalEvaluatorCandidateUpperBound(options, {
      ...options, constraints: { ...constraints, gcdChoices: [tier] },
    });
    let attributeModel = buildLinearAttributeModel(tierOptions);
    checkActive();
    const range = attributeModel?.gcdChoiceRanges[0];
    if (!attributeModel || !range || !uncoveredRanges.delete(`${range.min}:${range.max}`)) return;
    if (strategyEnabled(tierOptions.strategies, "speedFoodProjection")) {
      const projection = projectSingleGcdDomain(tierOptions, attributeModel, checkActive);
      checkActive();
      if (projection?.options === null) return;
      if (projection && projection.options !== tierOptions) {
        tierOptions = projection.options;
        attributeModel = undefined;
      }
    }

    const initial = await prepareExactMipModel(tierOptions, resourceSupports, attributeModel);
    checkActive();
    if (!initial) return;
    let tierPrepared = initial;
    let tierStart: GreedyMipStart | undefined;
    let pricedProjectionApplied = false;
    if (candidateProjectionEnabled) {
      const applyProjection = async (projection: ReturnType<typeof projectSingleGcdIncumbent>) => {
        checkActive();
        if (!projection) return false;
        const reduced = await prepareExactMipModel(projection.options, resourceSupports, undefined, projection.factorValues);
        checkActive();
        if (!reduced) return false;
        const { selection, food } = projection.start;
        const hint = sparseMipStart(projection.options.slots, projection.options.foods, reduced.model.slotVariables,
          reduced.model.foodVariables, selection, food);
        if (!hint) return false;
        tierOptions = projection.options;
        tierPrepared = reduced;
        tierStart = { ...projection.start, hint };
        return true;
      };
      await applyProjection(projectSingleGcdIncumbent(tierOptions, tierPrepared, checkActive));
      checkActive();
      const pricedProjection = await projectSingleGcdPricedIncumbent(tierOptions, tierPrepared, tierStart, checkActive);
      pricedProjectionApplied = await applyProjection(pricedProjection);
      checkActive();
    }
    const proof = await certifiedSingleGcdModel(tierOptions, tierPrepared, tierStart, options, prepared,
      checkActive, pricedProjectionApplied, false);
    checkActive();
    if (!proof) return;

    const { selection, food } = proof.start;
    const factors = prepared.factorEvaluator(getAttributeVector(selection, food, options.attributeIds,
      options.equipmentAttributeExtractor, options.statIndexes));
    if (!factors || factors.gcdCentiseconds !== Math.round(tier * 100)) return;
    if (betterFactors(factors, winnerFactors, prepared.useDps)) {
      winner = proof;
      winnerFactors = factors;
    }
    statistics.branches += proof.statistics.branches;
    statistics.transitions += proof.statistics.transitions;
    statistics.maximumQ = Math.max(statistics.maximumQ, proof.statistics.maximumQ);
  }
  checkActive();
  if (winner) emitProfileEvent(options.onSolverProgress, "HiGHS", `${options.job}:separated_gcd_proof`, "separated-gcd-proof", {
    tiers: tiers.join(","), ...statistics,
  });
  return winner && { ...winner, statistics };
}
