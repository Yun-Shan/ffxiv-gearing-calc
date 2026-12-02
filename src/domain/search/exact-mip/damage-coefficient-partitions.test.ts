import { describe, expect, it } from "vitest";
import type { DamageCoefficientGroup, Stat } from "../../types.ts";
import { createDamageGcdVectorEvaluator, equippedSpeedRangeForGcd } from "../equipped-effects.ts";
import { hasCanonicalEvaluatorCandidateUpperBound, markCanonicalEvaluatorCandidateUpperBound } from "../exact-mip-candidate-upper-bound.ts";
import type { LoadoutConstraints } from "../search-types.ts";
import { damageCoefficientPartitions, hasVaryingDamageCoefficients } from "./damage-coefficient-partitions.ts";
import type { ExactMipOptions } from "./types.ts";

const statIndexes = new Map<Stat, number>([["MDMG", 0], ["INT", 1], ["SPS", 2], ["CRT", 3]]);
const assigned: DamageCoefficientGroup[] = [
  { gcdChoices: [2.49], critical: 1.1, directHit: 0.5 },
  { gcdChoices: [2.47], critical: 1.1, directHit: 0.5 },
  { gcdChoices: [2.45], critical: 0.625, directHit: 2.3 },
];
const rangeForGcd = (gcd: number) => equippedSpeedRangeForGcd("RDM", 100, gcd);

function options(constraints: LoadoutConstraints): ExactMipOptions {
  return markCanonicalEvaluatorCandidateUpperBound({
    job: "RDM", jobLevel: 100, objective: "damage", clanIndex: 0,
    attributeIds: [0, 1, 2, 3], speedAttributeId: 2, statIndexes,
    slots: [], foods: [],
    damageCoefficientGroups: assigned,
    gcdToSpeedRange: rangeForGcd,
    evaluationFunction: createDamageGcdVectorEvaluator("RDM", 100, statIndexes, undefined, 0, undefined, assigned),
    constraints,
  });
}

describe("constant-coefficient speed partitions", () => {
  it("preserves an external endpoint evaluator in mixed and explicit neutral partitions", () => {
    const custom = () => ({ damage: 0, gcd: 2.5 });
    for (const groups of [assigned, [{ gcdChoices: [2.5], critical: 1, directHit: 1 }]]) {
      const partitions = damageCoefficientPartitions({ ...options({}), damageCoefficientGroups: groups, evaluationFunction: custom });
      expect(partitions.length).toBeGreaterThan(0);
      expect(partitions.every(part => part.evaluationFunction === custom)).toBe(true);
    }
  });

  it("merges selected GCDs with equal coefficients and keeps one explicit default group", () => {
    const input = options({ gcdChoices: [2.47, 2.49, 2.5, 2.48] });
    const partitions = damageCoefficientPartitions(input);
    expect(partitions.map((part) => part.constraints?.gcdChoices)).toEqual([[2.49, 2.47], [2.5, 2.48]]);
    expect(partitions.map((part) => part.damageCoefficients)).toEqual([{ critical: 1.1, directHit: 0.5 }, undefined]);
    expect(partitions.every(hasCanonicalEvaluatorCandidateUpperBound)).toBe(true);
    expect(partitions.every((part) => part.damageCoefficientGroups === undefined)).toBe(true);
    expect(partitions[0]!.damageFactorScale).toEqual({ criticalDenominator: 40, directHitDenominator: 10 });
    expect(partitions[0]!.damageFactorScale).toEqual(partitions[1]!.damageFactorScale);
    const sample = [158, 630, 0, 1000];
    expect(partitions[0]!.evaluationFunction(sample)!.damage).toBeGreaterThan(input.evaluationFunction(sample)!.damage);
    expect(hasVaryingDamageCoefficients(input)).toBe(true);
    expect(hasVaryingDamageCoefficients(options({ gcdChoices: [2.47, 2.49] }))).toBe(false);
  });

  it("covers each original speed exactly once, including default gaps", () => {
    const input = options({ speedMin: 2, speedMax: 840 });
    const partitions = damageCoefficientPartitions(input);
    const speeds = Array.from({ length: 850 }, (_, speed) => speed);
    for (const speed of speeds) {
      const matches = partitions.filter((part) => {
        const { speedMin = 0, speedMax = Infinity, gcdChoices } = part.constraints!;
        return speed >= speedMin && speed <= speedMax &&
          (gcdChoices === undefined || gcdChoices.some((gcd) => {
            const range = part.gcdToSpeedRange!(gcd)!;
            return speed >= range.min && speed <= range.max;
          }));
      });
      expect(matches).toHaveLength(speed >= 2 && speed <= 840 ? 1 : 0);
      if (matches.length) {
        const attributes = [158, 630, speed, 1000];
        expect(matches[0]!.evaluationFunction(attributes)).toEqual(input.evaluationFunction(attributes));
      }
    }
  });

  it("keeps the original speed window when adjacent assignments have the same weights", () => {
    const constraints = { speedMin: rangeForGcd(2.49)!.min + 1, speedMax: rangeForGcd(2.48)!.max - 1 };
    const input = options(constraints);
    const coefficients = { critical: 0.625, directHit: 1.125 };
    const parts = damageCoefficientPartitions({
      ...input,
      damageCoefficientGroups: [
        { ...coefficients, gcdChoices: [2.49] },
        { ...coefficients, gcdChoices: [2.48] },
      ],
    });
    expect(parts).toHaveLength(1);
    expect(parts[0]!.constraints).toEqual(constraints);
    expect(parts[0]!.damageCoefficients).toEqual(coefficients);
  });

  it("rejects an alternative speed coordinate and clips to a hard GCD range", () => {
    expect(() => damageCoefficientPartitions({ ...options({}), speedAttributeId: 3 })).toThrow(/正式职业速度/);
    const gcd = 2.49;
    const range = rangeForGcd(gcd)!;
    const parts = damageCoefficientPartitions(options({ gcd, gcdChoices: [2.47, 2.49], speedMin: range.min + 1 }));
    expect(parts).toHaveLength(1);
    expect(parts[0]!.constraints?.gcdChoices).toEqual([gcd]);
    expect(parts[0]!.gcdToSpeedRange!(gcd)).toEqual({ ...range, min: range.min + 1 });
    expect(damageCoefficientPartitions(options({ gcd, gcdChoices: [2.47] }))).toEqual([]);
  });

  it("intersects custom and official ranges with the speed window even when one group covers all selected tiers", () => {
    const slow = rangeForGcd(2.49)!;
    const fast = rangeForGcd(2.47)!;
    const constraints = { gcdChoices: [2.47, 2.49], speedMin: slow.min + 2, speedMax: fast.max - 2 };
    const parts = damageCoefficientPartitions({
      ...options(constraints),
      gcdToSpeedRange: (gcd) => gcd === 2.49
        ? { min: slow.min - 1, max: slow.max - 1 }
        : { min: fast.min + 1, max: fast.max + 1 },
    });
    expect(parts).toHaveLength(1);
    expect(parts[0]!.constraints).toEqual(constraints);
    expect(parts[0]!.gcdToSpeedRange!(2.49)).toEqual({ min: slow.min + 2, max: slow.max - 1 });
    expect(parts[0]!.gcdToSpeedRange!(2.47)).toEqual({ min: fast.min + 1, max: fast.max - 2 });
  });

  it("omits explicitly unreachable hard GCDs and ignores the GCD callback without a hard GCD", () => {
    const hard = damageCoefficientPartitions({
      ...options({ gcdChoices: [2.49, 2.47, 2.50] }),
      gcdToSpeedRange: (gcd) => gcd === 2.49 ? undefined : rangeForGcd(gcd),
    });
    expect(hard.map((part) => part.constraints!.gcdChoices)).toEqual([[2.47], [2.50]]);
    const window = { speedMin: rangeForGcd(2.49)!.min, speedMax: rangeForGcd(2.49)!.max };
    const unrestricted = damageCoefficientPartitions({
      ...options(window),
      gcdToSpeedRange: () => { throw new Error("No hard GCD was requested"); },
    });
    expect(unrestricted).toHaveLength(1);
    expect(unrestricted[0]!.constraints).toEqual(window);
    expect(unrestricted[0]!.damageCoefficients).toEqual({ critical: 1.1, directHit: 0.5 });
  });
});
