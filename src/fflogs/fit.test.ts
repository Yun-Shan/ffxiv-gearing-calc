import { describe, expect, it } from "vitest";
import { fitRotation } from "./fit.ts";
import { resolveReference } from "./reference.ts";
import { hitFactors, type HitFactors } from "./stat-factors.ts";

const stats = { criticalHit: 3038, directHit: 2100, determination: 2301 };
const noHits = { critK: 0, critN: 0, directK: 0, directN: 0 };
const ordinary = (f: HitFactors) => f.detMultiplier * (1 + f.critRate * (f.critMultiplier - 1)) * (1 + f.directRate / 4);

describe("时间轴的副属性收益拟合", () => {
  it("keeps an analytically ordinary axis neutral when the other cannot be fitted exactly", () => {
    const fit = fitRotation("SCH", 100, stats, {
      expectedDamage: (f) => (1 + f.directRate / 4) * f.detMultiplier *
        (1 + (f.critRate + 0.1) * (f.critMultiplier - 1)),
    }, { critical: true, directHit: false });
    expect(fit.coefficients.directHit).toBe(1);
    expect(fit.coefficients.critical).not.toBe(1);
    expect(fit.validation.corrected.maxPercent).toBeGreaterThan(0);
  });
  it("精确恢复普通命中、禁止暴直和可分离的自定义响应", () => {
    for (const [critical, directHit] of [[1, 1], [0, 0], [1.1772, 0.7356], [0.0001, 8.9999]]) {
      const result = fitRotation("WAR", 100, stats, {
        expectedDamage: (f) => 4000 * f.detMultiplier * (1 + critical! * f.critRate * (f.critMultiplier - 1)) * (1 + directHit! * f.directRate / 4),
      });
      expect(result.coefficients).toEqual({ critical, directHit });
      expect(result.validation.corrected.maxPercent).toBeLessThan(1e-9);
      expect(result.validation.count).toBe(16);
    }
  });
  it("必直补偿计入信念加法，保留直击属性的边际收益", () => {
    const fit = fitRotation("WAR", 100, stats, {
      expectedDamage: (f) => 0.4 * ordinary(f) + 0.6 * 1.25 * f.critMultiplier * (f.detMultiplier + f.autoDirectBonus),
    });
    expect(fit.coefficients.directHit).toBeGreaterThan(0.5);
    expect(fit.validation.corrected.rmsPercent).toBeLessThan(fit.validation.neutral.rmsPercent);
    expect(() => fitRotation("WAR", 100, stats, { expectedDamage: () => NaN })).toThrow();
  });
  it("deduplicates stat-floor panels and excludes the training center from validation", () => {
    const result = fitRotation("WAR", 100, { criticalHit: 420, directHit: 420, determination: 2000 },
      { expectedDamage: ordinary });
    expect(result.validation.count).toBe(8);
    expect(result.coefficients).toEqual({ critical: 1, directHit: 1 });
  });
  it("使用本人同步面板换算70级计算器档位", () => {
    const panel = { criticalHit: 1386, directHit: 448, determination: 633, level: 70, skillSpeed: 364 };
    const reference = resolveReference("MNK", 70, panel, [], noHits);
    expect(reference.gcd).toBe(2.12);
    expect(reference.origins).toEqual({criticalHit: "actor", directHit: "actor", determination: "actor"});
    expect(hitFactors("MNK", 70, reference.stats).critRate).toBeGreaterThan(0.05);
  });
  it("缺面板时保留实际样本区间与参考信念，GCD 无法分档", () => {
    const reference = resolveReference("SAM", 100, { level: 100 }, [{ level: 100, ...stats }], {
      critN: 400, critK: 100, directN: 400, directK: 80,
    });
    expect(reference.gcd).toBeUndefined();
    expect(reference.origins).toEqual({criticalHit: "hits", directHit: "hits", determination: "party"});
    expect(reference.ranges.criticalHit[0]).toBeLessThan(reference.stats.criticalHit);
    expect(reference.ranges.criticalHit[1]).toBeGreaterThan(reference.stats.criticalHit);
    expect(reference.stats.determination).toBe(stats.determination);
    expect(() => resolveReference("SAM", 100, { level: 100 }, [], noHits)).toThrow(/面板/);
    const explicit = resolveReference("SAM", 100, undefined, [], noHits, stats);
    expect(explicit.stats).toEqual(stats);
    expect(explicit.origins.determination).toBe("input");
  });
  it("仅在战斗内无实测信念时使用榜单同组参考，并保留来源与变化区间", () => {
    const hits = { critN: 400, critK: 100, directN: 400, directK: 80 };
    const resolve = (party: (typeof stats & { level: number })[]) =>
      resolveReference("SGE", 100, undefined, party, hits, undefined, 2000, [1200, 2900]);
    expect(resolve([])).toMatchObject({ stats: { determination: 2000 },
      origins: { determination: "cohort" }, ranges: { determination: [1200, 2900] } });
    expect(resolve([{ level: 100, ...stats }]).origins.determination).toBe("party");
  });
});
