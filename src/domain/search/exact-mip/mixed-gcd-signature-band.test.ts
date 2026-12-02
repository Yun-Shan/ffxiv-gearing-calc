import { afterEach, expect, test, vi } from "vitest";
import type { Stat } from "../../types.ts";
import * as highs from "../core/highs-solver.ts";
import { createDamageGcdVectorEvaluator, createIntegerDamageFactorEvaluator, equippedSpeedRangeForGcd } from "../equipped-effects.ts";
import { markCanonicalEvaluatorCandidateUpperBound } from "../exact-mip-candidate-upper-bound.ts";
import * as signatureBand from "../signature-band.ts";
import type { EquipInfo } from "../types.ts";
import { getAttributeVector } from "./attributes.ts";
import { betterFactors } from "./factor-model.ts";
import * as bound from "./single-gcd-signature-bound.ts";
import { findBestLoadoutExactMip } from "./single-search.ts";
import type { ExactMipOptions } from "./types.ts";

const stats = ["PDMG", "STR", "DET", "TEN", "CRT", "DHT", "SKS"] as const;
const attributeIds = [-1, 1, 2, 3, 4, 5, 6];
const statIndexes = new Map<Stat, number>(stats.map((stat, index) => [stat, index]));
const gcdChoices = [2.27, 2.33, 2.39, 2.43, 2.47, 2.50];
const range = (gcd: number) => equippedSpeedRangeForGcd("WAR", 100, gcd);
const gear = (itemId: number, values: Partial<Record<Stat, number>>): EquipInfo => ({
  itemId, itemLevel: 795, key: String(itemId), PDMG: values.PDMG ?? 0, MDMG: 0, DLY: 0,
  baseParams: stats.map((stat, i) => ({ baseParamId: attributeIds[i]!, value: values[stat] ?? 0 })),
});

function fixture() {
  return markCanonicalEvaluatorCandidateUpperBound<ExactMipOptions>({
    job: "WAR", jobLevel: 100, clanIndex: 0, objective: "dps", attributeIds, statIndexes,
    slots: [[gear(1, { PDMG: 150, STR: 3000, DET: 800, TEN: 400, CRT: 1600, DHT: 500 })],
      [...gcdChoices, 2.45].map((gcd, index) => gear(index + 2, { SKS: range(gcd)!.min }))],
    foods: [], speedAttributeId: 6, gcdToSpeedRange: range, constraints: { gcdChoices },
    maxSearchMs: 10_000,
    evaluationFunction: createDamageGcdVectorEvaluator("WAR", 100, statIndexes),
    strategies: {
      candidateUpperBound: "off", resourceBudgetCandidateBounds: "off", singleJobIntegerEnumeration: "off",
      feasibleSeeds: "off", foodProductBound: "off",
    },
  });
}

function factors(selection: readonly EquipInfo[]) {
  return createIntegerDamageFactorEvaluator("WAR", 100, statIndexes)(
    getAttributeVector(selection, undefined, attributeIds, undefined, statIndexes),
  )!;
}

afterEach(() => vi.restoreAllMocks());

test("closes a six-tier DPS band against the original groups and matches equipment enumeration", async () => {
  const options = fixture();
  // Keep the original check unresolved to exercise the second proof on a small domain.
  const check = vi.spyOn(signatureBand, "hasStrictlyBetterFactorCombination").mockReturnValueOnce(true);
  const price = vi.spyOn(bound, "prepareMixedGcdSignatureBound");
  const solve = vi.spyOn(highs, "solveIntegerModel");
  const result = (await findBestLoadoutExactMip(options, true))!;

  let expected: ReturnType<typeof factors> | undefined;
  for (const accessory of options.slots[1]!) {
    const candidate = factors([options.slots[0]![0]!, accessory]);
    if (gcdChoices.includes(candidate.gcdCentiseconds / 100) && betterFactors(candidate, expected, true)) expected = candidate;
  }
  expect(expected?.gcdCentiseconds).toBe(227);
  expect(factors(result.selection)).toEqual(expected);
  expect(price).toHaveBeenCalledOnce();
  expect(check).toHaveBeenCalledTimes(2);
  const [original, priced] = check.mock.calls.map(([request]) => request);
  expect(priced).toMatchObject({
    objective: "dps", incumbent: original!.incumbent, qMinimum: original!.qMinimum, qMaximum: original!.qMaximum,
    isPossiblyFeasible: original!.isPossiblyFeasible,
  });
  expect(original!.qMinimum).toBe(original!.qMaximum - original!.groups.length);
  expect(priced!.groups.map(({ name }) => name)).toEqual(original!.groups.map(({ name }) => name));
  expect(priced!.groups.find(({ name }) => name === "gcd")!.classes.map(({ value }) => value)).not.toContain(245);
  expect(check.mock.results[1]!.value).toBe(false);
  expect(solve.mock.calls.map(([request]) => request.name)).toEqual(["exact_damage_initial"]);
  expect(result.statistics.signatureBandProof).toBe(true);
});

test.each(["unavailable", "inconclusive", "missing the native witness"])("a priced band that is %s retries the original native band", async outcome => {
  const check = vi.spyOn(signatureBand, "hasStrictlyBetterFactorCombination").mockReturnValue(true);
  const original = bound.prepareMixedGcdSignatureBound;
  const price = vi.spyOn(bound, "prepareMixedGcdSignatureBound");
  if (outcome === "unavailable") price.mockReturnValueOnce(undefined);
  if (outcome === "missing the native witness") {
    price.mockImplementationOnce((...args) => original(...args)?.map(group => group.name === "gcd"
      ? { ...group, classes: group.classes.filter(({ value }) => value !== 227) }
      : group));
  }
  const solve = vi.spyOn(highs, "solveIntegerModel");
  const result = (await findBestLoadoutExactMip(fixture(), true))!;
  expect(price).toHaveBeenCalledOnce();
  expect(check).toHaveBeenCalledTimes(outcome === "inconclusive" ? 2 : 1);
  const [initial, fallback] = solve.mock.calls.map(([request]) => request);
  expect(initial?.name).toBe("exact_damage_initial");
  expect(fallback?.name).toBe("exact_damage_band_feasibility");
  expect(fallback!.variables).toEqual(initial!.variables);
  expect(fallback!.rows.slice(0, initial!.rows.length)).toEqual(initial!.rows);
  expect(fallback!.rows.slice(initial!.rows.length).map(({ name }) => name)).toEqual(["surrogate_band_cutoff", "nogood_0"]);
  expect(result.statistics.solverRuns).toBe(2);
  expect(result.statistics.signatureBandProof).toBe(false);
  expect(factors(result.selection).gcdCentiseconds).toBe(227);
});

test.each(["projection off", "reachability off", "untrusted model", "dependent search", "closed original band"])(
  "skips mixed-GCD repricing with %s", async restriction => {
    let options = fixture();
    if (restriction === "projection off") options.strategies = { ...options.strategies, singleJobCandidateProjection: "off" };
    if (restriction === "reachability off") options.strategies = { ...options.strategies, factorReachability: "off" };
    if (restriction === "untrusted model") options = { ...options };
    if (restriction !== "closed original band")
      vi.spyOn(signatureBand, "hasStrictlyBetterFactorCombination").mockReturnValueOnce(true);
    const price = vi.spyOn(bound, "prepareMixedGcdSignatureBound");
    const result = (await findBestLoadoutExactMip(options, restriction !== "dependent search"))!;
    expect(price).not.toHaveBeenCalled();
    expect(factors(result.selection).gcdCentiseconds).toBe(227);
  },
);

test.each(["cancellation", "deadline"])("propagates %s during mixed-GCD repricing", async action => {
  const options = fixture();
  let cancelled = false;
  options.isCancelled = () => cancelled;
  let clock = 0;
  vi.spyOn(performance, "now").mockImplementation(() => clock);
  vi.spyOn(signatureBand, "hasStrictlyBetterFactorCombination").mockReturnValueOnce(true);
  const price = bound.prepareMixedGcdSignatureBound;
  vi.spyOn(bound, "prepareMixedGcdSignatureBound").mockImplementation((...args) => {
    if (action === "cancellation") cancelled = true;
    else clock = options.maxSearchMs!;
    return price(...args);
  });
  const solve = vi.spyOn(highs, "solveIntegerModel");
  const result = findBestLoadoutExactMip(options, true);
  if (action === "cancellation") await expect(result).rejects.toMatchObject({ name: "AbortError" });
  else await expect(result).rejects.toThrow("未完成最优性证明");
  expect(solve.mock.calls.map(([request]) => request.name)).toEqual(["exact_damage_initial"]);
});
