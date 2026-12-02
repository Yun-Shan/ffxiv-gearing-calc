import { inheritCanonicalEvaluatorCandidateUpperBound } from "../exact-mip-candidate-upper-bound.ts";
import type { JointSearchOptions } from "../exact-mip/joint-types.ts";

/** Keep all surviving variants of every physical identity supported by every job. */
export function intersectSharedIdentities(
  model: JointSearchOptions, jobs: JointSearchOptions["jobs"][number][],
): JointSearchOptions | undefined {
  const allowed = model.commonSlots.map((name) => {
    const keys = jobs.map(({ options, slotNames }) =>
      new Set(options.slots[slotNames.indexOf(name)]!.map(model.equipmentIdentity)));
    const common = new Set([...keys[0]!].filter((key) => keys.every((set) => set.has(key))));
    return { name, common };
  });
  if (allowed.some(({ common }) => common.size === 0)) return undefined;
  const foodKeys = model.sharedFood && jobs.some(({ options }) => options.foods.length > 0)
    ? jobs.map(({ options }) => new Set(options.foods.map(model.foodIdentity)))
    : undefined;
  const allowedFoods = foodKeys && new Set([...foodKeys[0]!].filter((key) => foodKeys.every((set) => set.has(key))));
  if (allowedFoods?.size === 0) return undefined;
  for (const [index, job] of jobs.entries()) {
    const slots = [...job.options.slots];
    for (const { name, common } of allowed) {
      const slot = job.slotNames.indexOf(name);
      slots[slot] = slots[slot]!.filter((item) => common.has(model.equipmentIdentity(item)));
    }
    const foods = allowedFoods === undefined
      ? job.options.foods : job.options.foods.filter((food) => allowedFoods.has(model.foodIdentity(food)));
    jobs[index] = { ...job, options: inheritCanonicalEvaluatorCandidateUpperBound(job.options, { ...job.options, slots, foods }) };
  }
  // A propagated domain may not have the same surviving identities in both
  // ring positions. The ordinary slot-aware joint model remains complete.
  const canonicalSharedRingPair = model.canonicalSharedRingPair && allowed.some(({ name, common }) =>
    name === "ring" && allowed.some(({ name, common: other }) =>
      name === "ring2" && common.size === other.size && [...common].every((key) => other.has(key))));
  return { ...model, jobs, canonicalSharedRingPair };
}
