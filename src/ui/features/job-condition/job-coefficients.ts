import { calculationJobLevelFor } from "@/domain/job-level";
import { combatGcdModifier } from "@/domain/gcd";
import { damageCoefficientsForGcd } from "@/domain/damage-coefficients";
import type { DamageCoefficients, JobId, SyncTarget } from "@/domain/types";
import type { GcdAnalysisState, GcdDraft, JobCoefficientGroup } from "./types";

const sustainedSpeedNames: Partial<Record<JobId, string>> = {
  MNK: "疾风迅雷", NIN: "攻击速度提高", SAM: "风花", VPR: "疾速",
};

export function combatGcdNote(jobId: JobId, level: number | undefined): string | undefined {
  if (level === undefined || combatGcdModifier(jobId, level) === 100) return undefined;
  const name = sustainedSpeedNames[jobId];
  return name && `GCD 为「${name}」生效后的实战档位。`;
}

export function coefficientCalculationLevel(
  jobId: JobId,
  sync?: SyncTarget,
): number | undefined {
  try {
    return calculationJobLevelFor({ jobId, sync });
  } catch {
    return undefined;
  }
}

export function damageCoefficientsEqual(
  left: DamageCoefficients | undefined,
  right: DamageCoefficients | undefined,
): boolean {
  return (
    (left?.critical ?? 1) === (right?.critical ?? 1) &&
    (left?.directHit ?? 1) === (right?.directHit ?? 1)
  );
}

export function formatDamageCoefficients(
  coefficients: DamageCoefficients | undefined,
): string {
  return `暴击 ×${coefficients?.critical ?? 1} · 直击 ×${coefficients?.directHit ?? 1}`;
}

export function formatDamageCoefficientGroups(
  groups: readonly JobCoefficientGroup[],
): string {
  return groups
    .map(
      (group) =>
        `${group.gcdChoices.map((gcd) => gcd.toFixed(2)).join("、")} 秒 · ${formatDamageCoefficients(group)}`,
    )
    .join("\n");
}

export function formatScoredDamageCoefficients(
  groups: readonly JobCoefficientGroup[],
  gcd: number,
): string {
  return formatDamageCoefficients(damageCoefficientsForGcd(groups, gcd));
}

export function coefficientGcdsInRange(
  gcd: GcdDraft,
  feasibleTiers: readonly number[],
): readonly number[] {
  if (gcd.mode === "tiers")
    return feasibleTiers.filter((tier) => gcd.tiers.includes(tier));
  if (gcd.mode === "speed" && gcd.min === undefined && gcd.max === undefined)
    return [];
  return feasibleTiers;
}

export function coefficientSearchGcdChoices(
  gcd: GcdDraft,
  analysis: GcdAnalysisState,
): readonly number[] | undefined {
  return analysis.status === "ready"
    ? coefficientGcdsInRange(gcd, analysis.feasibleTiers)
    : undefined;
}

export function coefficientPresetLevelError(
  group: Pick<JobCoefficientGroup, "gcdChoices" | "preset">,
  level: number | undefined,
  searchedGcds: readonly number[] | undefined,
): string | undefined {
  const presetLevel = group.preset?.level;
  if (
    presetLevel !== undefined &&
    level !== undefined &&
    presetLevel !== level &&
    searchedGcds?.some((gcd) => group.gcdChoices.includes(gcd))
  ) {
    return `已选预设适用于 ${presetLevel} 级，请调整对应的职业系数组。`;
  }
  return undefined;
}
