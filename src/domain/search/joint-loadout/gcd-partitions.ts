import { gameData } from "../../data.ts";
import { equippedSpeedRangeForGcd } from "../equipped-effects.ts";
import { hasCanonicalEvaluatorCandidateUpperBound, inheritCanonicalEvaluatorCandidateUpperBound } from "../exact-mip-candidate-upper-bound.ts";
import type { ExactMipOptions } from "../exact-mip/types.ts";
import { strategyEnabled } from "../strategies.ts";
import type { JointLoadoutV3Options } from "./types.ts";

/** Split only explicit, finite unions on the same final speed axis used for scoring. */
export function shouldPartitionJointGcds(options: JointLoadoutV3Options, nontrivialSharedSlots: number): boolean {
  if (options.commonSlotProjections?.length || nontrivialSharedSlots < 1 || options.jobs.length < 2 ||
      options.jobs.some(({ options: job }) => job.damageCoefficientGroups?.length ||
        job.constraints?.gcd !== undefined || !job.constraints?.gcdChoices?.length ||
        job.equipmentAttributeExtractor !== undefined || !hasCanonicalEvaluatorCandidateUpperBound(job))) return false;
  const counts = options.jobs.map(({ options: job }) => new Set(job.constraints!.gcdChoices!).size);
  const combinations = counts.reduce((product, count) => product * count, 1);
  if (combinations < 2 || combinations > 64) return false;
  const automatic = options.jobs.length === 2 && counts.every((count) => count > 1) &&
    options.foodStrategy === "shared" && options.objective === "dps" && nontrivialSharedSlots >= 2 &&
    options.jobs.every(({ slotNames }) => slotNames.some((name) => !options.commonSlots.includes(name)));
  if (!strategyEnabled(options.strategies, "jointGcdPartitions", automatic)) return false;
  return options.jobs.every(({ options: job }) => {
    const schema = gameData.jobSchemas[job.job];
    if (!schema || !job.gcdToSpeedRange) return false;
    const index = job.statIndexes.get(schema.stats.includes("SKS") ? "SKS" : "SPS");
    if (index === undefined || job.speedAttributeId === undefined || job.attributeIds[index] !== job.speedAttributeId) return false;
    return job.constraints!.gcdChoices!.every((gcd) => {
      const canonical = equippedSpeedRangeForGcd(job.job, job.jobLevel, gcd, job.clanIndex);
      const configured = job.gcdToSpeedRange!(gcd);
      return canonical !== undefined && configured?.min === canonical.min && configured.max === canonical.max;
    });
  });
}

export function fixedJointGcdDomains(options: ExactMipOptions): ExactMipOptions[] {
  return [...new Set(options.constraints!.gcdChoices!)].map((gcd) =>
    inheritCanonicalEvaluatorCandidateUpperBound(options, {
      ...options, constraints: { ...options.constraints, gcdChoices: [gcd] },
    }));
}
