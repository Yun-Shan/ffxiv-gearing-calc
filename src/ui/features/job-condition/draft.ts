import type { JobId, SyncTarget } from "@/domain/types";
import type { UiOptimizationConfig as OptimizationConfig } from "@/ui/services/search-config";
import { coefficientCalculationLevel } from "./job-coefficients";
import { coefficientPresetTag, matchingCoefficientPreset } from "./coefficient-presets";
import type { FoodDraft, GcdDraft, JobCoefficientGroup, JobConditionDraft } from "./types";

export function createJobConditionRuntime() {
  return { gcdAnalysis: { status: "idle" as const } };
}

export function recognizeJobCoefficientPresets(
  jobId: JobId,
  sync: SyncTarget | undefined,
  groups: JobCoefficientGroup[] | undefined,
  duty?: string,
): JobCoefficientGroup[] | undefined {
  if (!groups?.length) return groups;
  const level = coefficientCalculationLevel(jobId, sync);
  let changed = false;
  const recognized = groups.map((group) => {
    const preset = matchingCoefficientPreset(jobId, level, group, duty);
    if (
      preset
        ? group.preset?.level === preset.level && group.preset.gcd === preset.gcd && group.preset.encounterId === preset.encounterId
        : group.preset === undefined
    ) return group;
    changed = true;
    const next = { ...group };
    if (preset) next.preset = coefficientPresetTag(preset);
    else delete next.preset;
    return next;
  });
  return changed ? recognized : groups;
}

export function jobConditionDraftFromConfig(
  config: OptimizationConfig,
): JobConditionDraft {
  const gcd: GcdDraft =
    config.speedMin !== undefined || config.speedMax !== undefined
      ? { mode: "speed", min: config.speedMin, max: config.speedMax }
      : config.gcdChoices !== undefined
        ? { mode: "tiers", tiers: [...config.gcdChoices] }
        : { mode: "any" };
  const food: FoodDraft =
    config.foodId === 0
      ? { mode: "auto" }
      : { mode: "specific", foodId: config.foodId };
  const groups = recognizeJobCoefficientPresets(
    config.jobId,
    config.sync,
    config.damageCoefficientGroups?.map((group) => ({
      ...group,
      gcdChoices: [...group.gcdChoices],
    })),
    config.syncDuty,
  );

  return {
    range: {
      minItemLevel: config.minItemLevel,
      maxItemLevel: config.maxItemLevel,
      sync: config.sync,
      syncDuty: config.syncDuty,
      clanIndex: config.clanIndex,
    },
    gcd,
    ...(groups?.length ? { jobCoefficientGroups: groups } : {}),
    food,
    tank:
      config.minTenacity !== undefined
        ? { strategy: "tenacity", minimumTenacity: config.minTenacity }
        : config.toughnessMinPercent !== undefined
          ? {
              strategy: "reduction",
              minimumDamageReductionPercent: config.toughnessMinPercent,
            }
          : { strategy: config.maximizeTenacity ? "maximize" : "any" },
  };
}
