import { jobCoefficientPresets } from "@/domain/jobCoefficientPresets";
import type { DamageCoefficients, JobId } from "@/domain/types";
import encounterPresets from "@/fflogs/ultimate-presets.generated.json";
import { damageCoefficientsEqual } from "./job-coefficients";
import type { JobCoefficientGroup } from "./types";

interface SelectablePreset extends DamageCoefficients {
  jobId: string;
  level: number;
  gcd?: number;
  encounterId?: number;
  name?: string;
  sampleCount?: number;
  estimatedGcdCount?: number;
  neutralPreferred?: boolean;
}

const presets: readonly SelectablePreset[] = [...jobCoefficientPresets, ...encounterPresets];

export function availableCoefficientPresets(jobId: JobId, level: number | undefined, duty?: string) {
  return presets.filter((entry) =>
    entry.jobId === jobId &&
    entry.level === level &&
    (!duty || entry.encounterId === undefined || entry.name === duty),
  );
}

export function coefficientPresetKey(preset: SelectablePreset) {
  return `${preset.encounterId ?? "rotation"}/${preset.gcd ?? "all"}`;
}

export function coefficientPresetTag(preset: SelectablePreset) {
  return {
    level: preset.level,
    ...(preset.gcd === undefined ? {} : { gcd: preset.gcd }),
    ...(preset.encounterId === undefined ? {} : { encounterId: preset.encounterId }),
  };
}

export function coefficientPresetLabel(preset: SelectablePreset) {
  const validation = preset.neutralPreferred ? "，留出误差未优于 1/1" : "";
  if (preset.encounterId === undefined) return `${preset.gcd!.toFixed(2)} 秒（${preset.level} 级${validation}）`;
  const tier = preset.gcd === undefined ? "全体样本" : `${preset.gcd.toFixed(2)} 秒`;
  const estimates = preset.estimatedGcdCount ? `，${preset.estimatedGcdCount} 人估档` : "";
  return `${preset.name} · ${tier}（${preset.sampleCount} 人${estimates}${validation}）`;
}

export function matchingCoefficientPreset(
  jobId: JobId,
  level: number | undefined,
  group: JobCoefficientGroup,
  duty?: string,
) {
  if (!group.gcdChoices.length) return undefined;
  const matching = availableCoefficientPresets(jobId, level, duty).filter((preset) =>
    damageCoefficientsEqual(preset, group) && (preset.gcd === undefined ||
      (group.gcdChoices.length === 1 && preset.gcd === group.gcdChoices[0])));
  // Session drafts may remember which identical preset was chosen. Results
  // and shares only contain the tier and numbers, so prefer the selected duty.
  const tag = group.preset;
  const selected = tag && matching.find((preset) =>
    preset.encounterId === tag.encounterId && preset.level === tag.level && preset.gcd === tag.gcd);
  return selected ??
    matching.find((preset) => duty && preset.name === duty && preset.gcd !== undefined) ??
    matching.find((preset) => duty && preset.name === duty) ??
    matching.find((preset) => preset.gcd !== undefined) ?? matching[0];
}
