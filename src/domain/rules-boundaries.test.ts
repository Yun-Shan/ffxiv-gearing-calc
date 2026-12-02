import { describe, expect, it } from "vitest";
import { gears } from "./data";
import { combatGcdModifier } from "./gcd.ts";
import { jobLevelModifiers, jobSchemas } from "./jobs";
import {
  addStats,
  applyFood,
  calculateBaseStats,
  calculateEffects,
  calculateGcdTier,
  getGearStatCap,
} from "./rules";
import type { Gear } from "./types";

describe("rules runtime boundaries", () => {
  it("treats explicitly undefined optional stat entries as absent", () => {
    expect(addStats({ STR: 10, DEX: undefined }, { DEX: 5 })).toEqual({
      STR: 10,
      DEX: 5,
    });
    expect(
      applyFood(
        { STR: 100, CRT: undefined },
        { CRT: 20, DHT: undefined },
        { CRT: 10 },
      ),
    ).toEqual({ STR: 100, CRT: 0, DHT: 0 });
  });

  it("uses 100% for an omitted optional secondary modifier and defaults missing speed", () => {
    const sam = jobSchemas.SAM;
    const optionalStat = sam.stats.find(
      (stat) => stat !== sam.mainStat && sam.statModifiers[stat] === undefined,
    );
    expect(optionalStat).toBeDefined();
    const withoutOptionalModifier = {
      ...sam,
      statModifiers: { ...sam.statModifiers, [optionalStat!]: undefined },
    };
    const explicitDefault = {
      ...sam,
      statModifiers: { ...sam.statModifiers, [optionalStat!]: 100 },
    };

    expect(calculateBaseStats(withoutOptionalModifier, 100)[optionalStat!]).toBe(
      calculateBaseStats(explicitDefault, 100)[optionalStat!],
    );
    expect(calculateGcdTier({}, sam)).toBe(
      calculateGcdTier({ SKS: calculateBaseStats(sam, 100).SKS }, sam),
    );
  });

  it.each([50, 60, 70, 80, 90, 100])("uses synced sustained haste at level %i", (level) => {
    expect(calculateGcdTier({}, jobSchemas.MNK, level)).toBe(level < 76 ? 2.12 : 2);
    expect(calculateGcdTier({}, jobSchemas.NIN, level)).toBe(2.12);
    expect(calculateGcdTier({}, jobSchemas.SAM, level)).toBe(level < 78 ? 2.25 : 2.17);
    expect(calculateGcdTier({}, jobSchemas.VPR, level)).toBe(2.12);
    expect(calculateGcdTier({}, jobSchemas.WHM, level)).toBe(2.5);
  });

  it("uses haste effects only from the level where they are learned", () => {
    expect([19, 20, 39, 40, 75, 76].map((level) => combatGcdModifier("MNK", level)))
      .toEqual([95, 90, 90, 85, 85, 80]);
    expect([44, 45].map((level) => combatGcdModifier("NIN", level))).toEqual([100, 85]);
    expect([17, 18, 77, 78].map((level) => combatGcdModifier("SAM", level))).toEqual([100, 90, 90, 87]);
    expect([19, 20].map((level) => combatGcdModifier("VPR", level))).toEqual([100, 85]);
  });

  it("retains base milliseconds when haste shifts a centisecond boundary", () => {
    const { sub, div } = jobLevelModifiers[70]!;
    // The first speed breakpoint changes the base recast to 2497ms.
    const SKS = sub + Math.ceil(div / 130);
    expect(calculateGcdTier({ SKS }, jobSchemas.WAR, 70)).toBe(2.49);
    expect(calculateGcdTier({ SKS }, jobSchemas.MNK, 70)).toBe(2.12);
    expect(calculateGcdTier({ SKS }, jobSchemas.NIN, 70)).toBe(2.12);
  });

  it("fails closed when required level, attack, or HP modifiers are unavailable", () => {
    const sam = jobSchemas.SAM;
    const input = {
      clanIndex: 0,
      stats: { STR: 3000, VIT: 3000, CRT: 2000, DET: 2000 },
      job: sam,
      level: 100,
      weaponDamage: 100,
    };

    expect(() => calculateBaseStats(sam, 999)).toThrow();
    expect(() => calculateEffects({ ...input, level: 999 })).toThrow();
    expect(() => calculateEffects({
      ...input,
      job: { ...sam, statModifiers: { ...sam.statModifiers, [sam.mainStat]: undefined } },
    })).toThrow();
    expect(() => calculateEffects({
      ...input,
      job: { ...sam, statModifiers: { ...sam.statModifiers, hp: undefined } },
    })).toThrow();
  });

  it("uses real Blue Mage intelligence and rejects an impossible negative contribution", () => {
    const base = calculateBaseStats(jobSchemas.BLU, 80);
    const effects = calculateEffects({
      clanIndex: 0,
      stats: { ...base, CRT: 1000, DHT: 1000 },
      job: jobSchemas.BLU,
      level: 80,
      weaponDamage: 100,
    });

    expect(base.INT).toBeGreaterThan(0);
    expect(Number.isFinite(effects.damage)).toBe(true);
    expect(effects.damage).toBeGreaterThan(0);
    expect(() => calculateEffects({
      clanIndex: 0,
      stats: { CRT: 1000, DHT: 1000 },
      job: jobSchemas.BLU,
      level: 80,
      weaponDamage: 100,
    })).toThrow("智力装备贡献必须为非负安全整数");
  });

  it("fails closed when a direct stat-cap lookup receives an unknown item level", () => {
    const gear = gears.find((item) => item.jobs.includes("SAM"))!;
    expect(() => getGearStatCap({ ...gear, level: -1 } as Gear, "CRT")).toThrow(
      "缺少属性上限",
    );
  });
});
