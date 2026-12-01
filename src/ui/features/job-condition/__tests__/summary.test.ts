import { describe, expect, it } from "vitest";
import { makeConfig } from "@/ui/services/app-config";
import { jobConditionDraftFromConfig } from "../draft";
import { conditionRows } from "../summary";
import type { TankConditionDraft } from "../types";

it("shows the full GCD mapping in conditions and the applied coefficients in results", () => {
  const draft = jobConditionDraftFromConfig({
    ...makeConfig("WAR"),
    damageCoefficientGroups: [
      { gcdChoices: [2.5], critical: 0.9, directHit: 0.95 },
      { gcdChoices: [2.45, 2.44], critical: 1.05, directHit: 0.85 },
    ],
  });
  const summary = (scoredGcd?: number) => conditionRows(draft, "WAR", 100, scoredGcd)
    .find(({ label }) => label === "职业系数")?.value;
  expect(summary()).toBe("2.50 秒 · 暴击 ×0.9 · 直击 ×0.95\n2.45、2.44 秒 · 暴击 ×1.05 · 直击 ×0.85");
  expect(summary(2.44)).toBe("暴击 ×1.05 · 直击 ×0.85");
  expect(summary(2.49)).toBe("暴击 ×1 · 直击 ×1");
});

describe("tank condition summary", () => {
  it.each<[TankConditionDraft, string]>([
    [{ strategy: "any" }, "未设置"],
    [{ strategy: "tenacity", minimumTenacity: 2300 }, "最低坚韧值2300"],
    [{ strategy: "reduction", minimumDamageReductionPercent: 5.5 }, "最低减伤5.5%"],
    [{ strategy: "maximize" }, "最大化减伤百分比"],
  ])("summarizes the actual active constraints %j", (tank, expected) => {
    const draft = jobConditionDraftFromConfig(makeConfig("PLD"));
    draft.tank = tank;
    const rows = conditionRows(draft, "PLD");
    expect(rows.filter(({ label }) => label === "坚韧约束")).toEqual([
      { label: "坚韧约束", value: expected },
    ]);
    expect(
      rows.some(({ label }) =>
        ["最低坚韧", "最低减伤", "坚韧目标"].includes(label),
      ),
    ).toBe(false);
    expect(
      conditionRows(draft, "SAM").some(({ label }) => label === "坚韧约束"),
    ).toBe(false);
  });
});
