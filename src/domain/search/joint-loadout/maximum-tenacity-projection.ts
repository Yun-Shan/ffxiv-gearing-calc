import { inheritCanonicalEvaluatorCandidateUpperBound } from "../exact-mip-candidate-upper-bound.ts";
import { buildLinearAttributeModel } from "../exact-mip/attribute-model.ts";
import type { JointSearchOptions } from "../exact-mip/joint-types.ts";
import { projectMaximumTenacityDomain } from "../exact-mip/maximum-tenacity-domain.ts";
import { hasRingPairProperty } from "../exact-mip/ring-domain.ts";
import { projectSingleGcdDomain } from "../exact-mip/single-gcd-domain.ts";
import type { ExactMipOptions, ExactMipResult } from "../exact-mip/types.ts";
import { strategyEnabled } from "../strategies.ts";
import type { JobContext } from "./types.ts";

export function containsResultCandidates(options: ExactMipOptions, result: Pick<ExactMipResult, "selection" | "food">): boolean {
  return result.selection.length === options.slots.length && options.slots.every((slot, index) =>
    slot.includes(result.selection[index]!)) &&
    (result.food === undefined ? options.foods.length === 0 : options.foods.includes(result.food));
}

/** Narrow an ordinary joint MIP only after its global tenacity maximum is locked. */
export function projectJointMaximumTenacityDomain(
  source: JointSearchOptions,
  contexts: readonly JobContext[],
  checkActive: () => void,
): JointSearchOptions | undefined {
  const name = source.commonSlots[0];
  if (source.jobs.length !== 2 || contexts.length !== source.jobs.length || source.sharedFood ||
      source.commonSlots.length !== 1 || !name || name === "ring" || name === "ring2" || name === "rings" ||
      source.commonSlotProjections?.length || source.canonicalSharedRingPair ||
      !strategyEnabled(source.strategies, "speedFoodProjection") ||
      !strategyEnabled(source.strategies, "singleJobCandidateProjection") ||
      source.jobs.some((job, index) => job.id !== contexts[index]!.job.id ||
        job.slotNames.length !== job.options.slots.length ||
        job.options.equipmentAttributeExtractor !== undefined)) return undefined;
  const positions = source.jobs.map(({ slotNames }) => slotNames.indexOf(name));
  if (positions.some((position, index) => position < 0 ||
      source.jobs[index]!.slotNames.lastIndexOf(name) !== position ||
      source.jobs[index]!.options.slots[position]!.some((item) => item.ringSlotIndex !== undefined ||
        hasRingPairProperty(item) || item.resistanceWeaponAdjust !== undefined || item.resistanceAllocation !== undefined)))
    return undefined;

  const projectedByJob = new Map<number, ExactMipOptions>();
  for (const [index, context] of contexts.entries()) {
    if (context.constraints?.maxToughnessMode !== true) continue;
    const job = source.jobs[index]!;
    const maximum = context.optimum.maximumToughness;
    const constraints = job.options.constraints;
    if (maximum === undefined || !Number.isSafeInteger(maximum) || maximum < 0 ||
        constraints?.maxToughnessMode !== false || constraints.toughMin === undefined ||
        !Number.isSafeInteger(constraints.toughMin) || constraints.toughMin < maximum ||
        constraints.gcdChoices?.length !== 1 || job.options.gcdToSpeedRange === undefined ||
        job.options.speedAttributeId === undefined || job.options.toughnessAttributeId === undefined) return undefined;
    checkActive();
    const model = buildLinearAttributeModel(job.options);
    checkActive();
    if (model === undefined) return undefined;
    const gcdProjection = projectSingleGcdDomain(job.options, model, checkActive);
    if (gcdProjection?.options === null || gcdProjection?.options === undefined) return undefined;
    const gcdOptions = gcdProjection.options;
    const gcdModel = buildLinearAttributeModel(gcdOptions);
    checkActive();
    if (gcdModel === undefined) return undefined;
    const tenacityProjection = projectMaximumTenacityDomain(gcdOptions, gcdModel, maximum, checkActive);
    if (tenacityProjection === undefined) return undefined;
    const narrowed = inheritCanonicalEvaluatorCandidateUpperBound(gcdOptions, {
      ...gcdOptions, ...tenacityProjection,
    });
    if (narrowed.slots.length !== job.options.slots.length ||
        narrowed.slots.some((slot, position) => slot.length === 0 ||
          slot.some((item) => !job.options.slots[position]!.includes(item))) ||
        narrowed.foods.some((food) => !job.options.foods.includes(food))) return undefined;
    projectedByJob.set(index, narrowed);
  }
  if (projectedByJob.size === 0) return undefined;

  const keys = source.jobs.map((job, index) => new Set(
    (projectedByJob.get(index) ?? job.options).slots[positions[index]!]!.map(source.equipmentIdentity),
  ));
  const common = new Set([...keys[0]!].filter((key) => keys.every((jobKeys) => jobKeys.has(key))));
  if (common.size === 0) return undefined;
  const jobs = source.jobs.map((job, index) => {
    const narrowed = projectedByJob.get(index) ?? job.options;
    const slots = [...narrowed.slots];
    const position = positions[index]!;
    // A physical key survives if any variant survived. Keep all original
    // variants of that key, including ones the local projection did not need.
    slots[position] = job.options.slots[position]!.filter((item) => common.has(source.equipmentIdentity(item)));
    return { ...job, options: inheritCanonicalEvaluatorCandidateUpperBound(job.options, { ...narrowed, slots }) };
  });
  if (jobs.some((job) => job.options.slots.some((slot) => slot.length === 0)) ||
      source.initialResults !== undefined && (source.initialResults.length !== jobs.length ||
        jobs.some((job, index) => !Object.hasOwn(source.initialResults!, index) ||
          !containsResultCandidates(job.options, source.initialResults![index]!)))) return undefined;
  checkActive();
  const changed = jobs.some((job, index) => job.options.foods.length !== source.jobs[index]!.options.foods.length ||
    job.options.slots.some((slot, position) => slot.length !== source.jobs[index]!.options.slots[position]!.length));
  return changed ? { ...source, jobs } : undefined;
}
