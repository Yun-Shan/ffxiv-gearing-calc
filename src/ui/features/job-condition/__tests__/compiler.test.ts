import { describe, expect, it } from "vitest";
import type { OptimizationConfig } from "@/domain";
import {
  compileJobCondition,
  deriveJobObjective,
  normalizeJointObjective,
} from "../compiler";
import { jobConditionDraftFromConfig } from "../draft";
import { availableCoefficientPresets, coefficientPresetKey } from "../coefficient-presets";
import type { JobConditionDraft } from "../types";

function config(
  overrides: Partial<OptimizationConfig> = {},
): OptimizationConfig {
  return {
    clanIndex: 0,
    jobId: "PLD",
    minItemLevel: 700,
    maxItemLevel: 795,
    sync: undefined,

    gcdChoices: undefined,
    speedMin: undefined,
    speedMax: undefined,
    minTenacity: undefined,
    toughnessMinPercent: undefined,
    maximizeTenacity: false,
    objective: "dps",
    excludedSources: [],
    excludedGearIds: [],
    forcedGear: {},

    foodId: 0,
    ...overrides,
  };
}

const draft: JobConditionDraft = {
  range: {
    minItemLevel: 735,
    maxItemLevel: 795,
    sync: { kind: "itemLevel", value: 735 },
    clanIndex: 0,
  },
  gcd: { mode: "speed", min: 400, max: 500 },
  food: { mode: "specific", foodId: 123 },
  tank: { strategy: "tenacity", minimumTenacity: 2300 },
};

describe("job condition draft compiler", () => {
  it("limits encounter presets to the chosen duty while retaining compatible rotation presets", () => {
    const all = availableCoefficientPresets("SAM", 70);
    expect(all.some((preset) => preset.name === "巴哈姆特绝境战")).toBe(true);
    expect(all.some((preset) => preset.name === "究极神兵绝境战")).toBe(true);
    const chosen = availableCoefficientPresets("SAM", 70, "巴哈姆特绝境战");
    expect(chosen.some((preset) => preset.name === "巴哈姆特绝境战")).toBe(true);
    expect(chosen.every((preset) => preset.encounterId === undefined || preset.name === "巴哈姆特绝境战")).toBe(true);
    expect(availableCoefficientPresets("SAM", 70, "其他副本")).toEqual([]);

    const at100 = availableCoefficientPresets("SAM", 100, "其他副本");
    expect(at100.some((preset) => preset.encounterId === undefined)).toBe(true);
    expect(at100.every((preset) => preset.encounterId === undefined)).toBe(true);
    expect(availableCoefficientPresets("SAM", 70).length).toBeGreaterThan(chosen.length);
  });
  it("recognizes pooled encounter presets by value after compiling several tiers", () => {
    const sync = { kind: "jobLevel", value: 70 } as const;
    const choices = availableCoefficientPresets("SAM", 70, "巴哈姆特绝境战");
    expect(new Set(choices.map(coefficientPresetKey)).size).toBe(choices.length);
    const preset = choices.find((option) => option.name === "巴哈姆特绝境战" && option.gcd === undefined)!;
    const numeric = { gcdChoices: [2.2, 2.19], critical: preset.critical, directHit: preset.directHit };
    const restored = jobConditionDraftFromConfig({ ...config({ jobId: "SAM", sync,
      damageCoefficientGroups: [numeric] }), syncDuty: preset.name });
    expect(restored.jobCoefficientGroups?.[0]?.preset).toEqual({ encounterId: preset.encounterId, level: 70 });
    const compiled = compileJobCondition(restored, { jobId: "SAM", feasibleGcds: numeric.gcdChoices });
    expect(compiled.config.damageCoefficientGroups).toEqual([numeric]);
    const changed = jobConditionDraftFromConfig(config({ jobId: "SAM", sync,
      damageCoefficientGroups: [{ ...numeric, critical: 9.9999 }] }));
    expect(changed.jobCoefficientGroups?.[0]?.preset).toBeUndefined();
  });
  it("maps Draft fields to current execution config without a configurable character level", () => {
    const compiled = compileJobCondition(draft, {
      jobId: "PLD",
      feasibleGcds: [2.5],
    });

    expect(compiled.config).not.toHaveProperty("jobLevel");
    expect(compiled).toEqual({
      config: expect.objectContaining({
        clanIndex: 0,
        jobId: "PLD",
        minItemLevel: 735,
        maxItemLevel: 795,
        sync: { kind: "itemLevel", value: 735 },
        speedMin: 400,
        speedMax: 500,
        objective: "damage",
        foodId: 123,
        minTenacity: 2300,
        maximizeTenacity: false,
      }),
    });
  });

  it("derives objective from one chosen GCD or one feasible GCD in the active unrestricted mode", () => {
    expect(
      deriveJobObjective({ mode: "tiers", tiers: [2.5] }, [2.5, 2.48]),
    ).toBe("damage");
    expect(
      deriveJobObjective({ mode: "tiers", tiers: [2.5, 2.48] }, [2.5, 2.48]),
    ).toBe("dps");
    expect(deriveJobObjective({ mode: "any" }, [2.5])).toBe("damage");
    expect(deriveJobObjective({ mode: "speed", min: 400 }, [2.5, 2.48])).toBe(
      "dps",
    );
  });

  it("round-trips only normalized compiled values and keeps the objective normalization external to Draft", () => {
    const configValue = config({
      sync: { kind: "itemLevel", value: 735 },
      gcdChoices: [2.5],
      foodId: 55,
    });
    const draftValue = jobConditionDraftFromConfig(configValue);
    expect(draftValue).toMatchObject({
      range: { sync: { kind: "itemLevel", value: 735 } },
      gcd: { mode: "tiers", tiers: [2.5] },
      food: { mode: "specific", foodId: 55 },
    });
    expect(draftValue).not.toHaveProperty("objective");
  });

  it("copies effective numeric groups without storing their draft preset provenance", () => {
    const coefficients = [
      { gcdChoices: [2.5, 2.48], critical: 1.1234, directHit: 0 },
      { gcdChoices: [2.45], critical: 0.9876, directHit: 1 },
      { gcdChoices: [2.4], critical: 1, directHit: 1 },
    ];
    const jobCoefficientGroups = [
      coefficients[0]!,
      { ...coefficients[1]!, preset: { level: 100, gcd: 2.45 } },
      coefficients[2]!,
    ];
    const compiled = compileJobCondition({
      ...draft, range: { ...draft.range, sync: undefined }, jobCoefficientGroups,
    }, { jobId: "PLD", feasibleGcds: [2.5, 2.48, 2.45, 2.4] }).config;
    expect(compiled.damageCoefficientGroups).toEqual(coefficients);
    expect(compiled.damageCoefficientGroups?.[0]?.gcdChoices).not.toBe(coefficients[0]?.gcdChoices);
    expect(compiled).not.toHaveProperty("jobCoefficientGroups");
    expect(compiled).not.toHaveProperty("coefficientPresetGcds");
    expect(jobConditionDraftFromConfig(config(compiled)).jobCoefficientGroups).toEqual(coefficients);
    expect(jobConditionDraftFromConfig(config()).jobCoefficientGroups).toBeUndefined();
  });

  it.each([
    [{ mode: "tiers", tiers: [] }, [2.5, 2.48], []],
    [{ mode: "tiers", tiers: [2.45, 2.48] }, [2.5, 2.48], [2.48]],
    [{ mode: "speed", min: 2000 }, [2.48], [2.48]],
    [{ mode: "speed" }, [2.5, 2.48], []],
    [{ mode: "any" }, [2.5, 2.48], [2.5, 2.48]],
  ] as const)("filters %j against %j before creating the snapshot", (gcd, feasibleGcds, expected) => {
    const groups = [{ gcdChoices: [2.5, 2.48, 2.45], critical: 0.8, directHit: 0 }];
    const { config } = compileJobCondition({
      ...draft, gcd: gcd.mode === "tiers" ? { mode: "tiers", tiers: [...gcd.tiers] } : gcd,
      jobCoefficientGroups: groups,
    }, { jobId: "PLD", feasibleGcds });
    expect(config.damageCoefficientGroups).toEqual(expected.length ? [{ ...groups[0], gcdChoices: expected }] : undefined);
    expect(groups[0]!.gcdChoices).toEqual([2.5, 2.48, 2.45]);
  });

  it.each([false, true])("compiles one tier with multiple=%s identically and rebuilds without the UI flag", (multiple) => {
    const compiled = compileJobCondition({
      ...draft, gcd: { mode: "tiers", tiers: [2.5], multiple },
    }, { jobId: "PLD", feasibleGcds: [2.5, 2.48] });
    expect(compiled.config.gcdChoices).toEqual([2.5]);
    expect(compiled.config.objective).toBe("damage");
    expect(compiled.config).not.toHaveProperty("multiple");
    expect(jobConditionDraftFromConfig(config(compiled.config)).gcd).toEqual({ mode: "tiers", tiers: [2.5] });
  });

  it("normalizes all joint job objectives to the one current domain objective", () => {
    expect(
      normalizeJointObjective([
        { objective: "damage" as const, marker: "a" },
        { objective: "damage" as const, marker: "b" },
      ]),
    ).toEqual({
      objective: "damage",
      jobs: [
        { objective: "damage", marker: "a" },
        { objective: "damage", marker: "b" },
      ],
    });
    expect(
      normalizeJointObjective([
        { objective: "damage" as const },
        { objective: "dps" as const },
      ]),
    ).toEqual({
      objective: "dps",
      jobs: [{ objective: "dps" }, { objective: "dps" }],
    });
  });
});
