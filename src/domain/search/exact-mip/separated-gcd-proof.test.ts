import { afterEach, expect, test, vi } from "vitest";
import type { Stat } from "../../types.ts";
import * as highs from "../core/highs-solver.ts";
import { createDamageGcdVectorEvaluator, equippedSpeedRangeForGcd } from "../equipped-effects.ts";
import {
  hasCanonicalEvaluatorCandidateUpperBound,
  markCanonicalEvaluatorCandidateUpperBound,
} from "../exact-mip-candidate-upper-bound.ts";
import type { EquipInfo, FoodInfo } from "../types.ts";
import * as attributeModel from "./attribute-model.ts";
import { getAttributeVector } from "./attributes.ts";
import { exactProduct, factorObjectiveLogScore } from "./factor-model.ts";
import { prepareExactMipModel } from "./model-preparation.ts";
import { certifySeparatedGcdTiers } from "./separated-gcd-proof.ts";
import * as candidateProjection from "./single-gcd-incumbent.ts";
import * as speedProjection from "./single-gcd-domain.ts";
import * as tierProof from "./single-gcd-price-proof.ts";
import { findBestLoadoutExactMip } from "./single-search.ts";
import type { ExactMipOptions } from "./types.ts";

const stats = ["PDMG", "STR", "CRT", "DET", "DHT", "SKS", "TEN"] as const satisfies readonly Stat[];
const attributeIds = [1, 2, 3, 4, 5, 6, 7];
const statIndexes = new Map<Stat, number>(stats.map((stat, index) => [stat, index]));
const food: FoodInfo = { itemId: 100, itemLevel: 795, key: "plain", baseParams: [] };
const speedRange = (gcd: number) => equippedSpeedRangeForGcd("WAR", 100, gcd, 0);
const active = () => {};

function gear(itemId: number, tier: number, values: Partial<Record<Stat, number>> = {}): EquipInfo {
  const attributes = { PDMG: 140, STR: 1500, SKS: speedRange(tier)!.min, TEN: 40, ...values };
  return {
    itemId, itemLevel: 795, key: String(itemId), PDMG: attributes.PDMG, MDMG: 0, DLY: 0,
    baseParams: stats.map((stat, index) => ({ baseParamId: attributeIds[index]!, value: attributes[stat] ?? 0 })),
  };
}

function fixture(overrides: Partial<ExactMipOptions> = {}): ExactMipOptions {
  const choices = [gear(1, 2.5, { DET: 80 }), gear(2, 2.44),
    gear(3, 2.47, { STR: 1900 }), gear(4, 2.44, { STR: 1900, TEN: 39 })];
  return markCanonicalEvaluatorCandidateUpperBound({
    job: "WAR", jobLevel: 100, clanIndex: 0, objective: "dps", attributeIds, statIndexes,
    speedAttributeId: 6, toughnessAttributeId: 7, gcdToSpeedRange: speedRange,
    constraints: { gcdChoices: [2.5, 2.44], toughMin: 40 },
    strategies: { singleJobCandidateProjection: "on", singleJobIntegerEnumeration: "on" },
    evaluationFunction: createDamageGcdVectorEvaluator("WAR", 100, statIndexes), slots: [choices], foods: [food],
    ...overrides,
  });
}

async function prepare(options: ExactMipOptions, resourceSupports = false) {
  const prepared = await prepareExactMipModel(options, resourceSupports);
  expect(prepared).toBeDefined();
  return prepared!;
}

function factorsFor(prepared: Awaited<ReturnType<typeof prepare>>, item: EquipInfo) {
  return prepared.factorEvaluator(getAttributeVector([item], food, attributeIds, undefined, statIndexes))!;
}

afterEach(() => vi.restoreAllMocks());

test.each([
  { objective: "damage", winner: 1, speedFoodProjection: "off", singleJobCandidateProjection: "on" },
  { objective: "dps", winner: 2, speedFoodProjection: "on", singleJobCandidateProjection: "off" },
] as const)("combines disjoint tier proofs with the exact $objective objective", async ({ objective, winner, speedFoodProjection, singleJobCandidateProjection }) => {
  const options = fixture({ objective, strategies: {
    factorReachability: "off", singleJobIntegerEnumeration: "on", speedFoodProjection, singleJobCandidateProjection,
  } });
  const prepared = await prepare(options, true);
  const optionsWithReorderedTiers = markCanonicalEvaluatorCandidateUpperBound({
    ...options, constraints: { ...options.constraints, gcdChoices: [2.44, 2.5] },
  });
  const slow = factorsFor(prepared, options.slots[0]![0]!);
  const fast = factorsFor(prepared, options.slots[0]![1]!);
  expect(exactProduct(slow)).toBeGreaterThan(exactProduct(fast));
  expect(exactProduct(slow) * 244n).toBeLessThan(exactProduct(fast) * 250n);
  const solve = vi.spyOn(highs, "solveIntegerModel");
  const incumbent = vi.spyOn(candidateProjection, "projectSingleGcdIncumbent");
  const priced = vi.spyOn(candidateProjection, "projectSingleGcdPricedIncumbent");
  const speed = vi.spyOn(speedProjection, "projectSingleGcdDomain");

  const result = await certifySeparatedGcdTiers(optionsWithReorderedTiers, prepared, active);

  expect(result?.start.selection.map(({ itemId }) => itemId)).toEqual([winner]);
  expect(result!.options.slots).toEqual([result!.start.selection]);
  expect(result!.options.foods).toEqual([food]);
  expect(result!.options.constraints?.gcdChoices).toEqual([winner === 1 ? 2.5 : 2.44]);
  expect(hasCanonicalEvaluatorCandidateUpperBound(result!.options)).toBe(true);
  expect(result!.prepared.primaryResourceSupportsEnabled).toBe(true);
  expect(result!.statistics.branches).toBe(2);
  expect(result!.statistics.transitions).toBeGreaterThan(0);
  const projectionCalls = singleJobCandidateProjection === "on" ? 2 : 0;
  expect(incumbent).toHaveBeenCalledTimes(projectionCalls);
  expect(priced).toHaveBeenCalledTimes(projectionCalls);
  expect(speed).toHaveBeenCalledTimes(speedFoodProjection === "on" ? 2 : 0);
  expect(solve).not.toHaveBeenCalled();
});

test("the standalone search uses separate integer certificates after the merged attempt is inconclusive", async () => {
  const options = fixture({ strategies: {
    factorReachability: "off", singleJobCandidateProjection: "off", singleJobIntegerEnumeration: "on",
  } });
  const prove = vi.spyOn(tierProof, "certifiedSingleGcdModel").mockResolvedValueOnce(undefined);
  const incumbent = vi.spyOn(candidateProjection, "projectSingleGcdIncumbent");
  const priced = vi.spyOn(candidateProjection, "projectSingleGcdPricedIncumbent");

  const result = await findBestLoadoutExactMip(options, true);

  expect(result?.selection).toEqual([options.slots[0]![1]]);
  expect(result?.statistics.variableGcdEnumeration?.branches).toBe(2);
  expect(result?.statistics.variableGcdEnumeration?.transitions).toBeGreaterThan(0);
  expect(prove.mock.calls.map(([tierOptions]) => tierOptions.constraints?.gcdChoices)).toEqual([[2.5, 2.44], [2.5], [2.44]]);
  expect(incumbent).not.toHaveBeenCalled();
  expect(priced).not.toHaveBeenCalled();
});

test("aggregates the maximum Q across three tiers even when the exact winner has lower Q", async () => {
  const first = gear(1, 2.43, { STR: 807 });
  const higherQ = gear(2, 2.5, { STR: 838 });
  const weaker = gear(3, 2.46, { STR: 500 });
  const options = fixture({ slots: [[first, higherQ, weaker]], constraints: { gcdChoices: [2.43, 2.5, 2.46], toughMin: 40 } });
  const prepared = await prepare(options);
  const firstFactors = factorsFor(prepared, first);
  const higherQFactors = factorsFor(prepared, higherQ);
  expect(exactProduct(firstFactors) * 250n).toBe(exactProduct(higherQFactors) * 243n);
  const expectedQ = factorObjectiveLogScore(higherQFactors, true);
  expect(expectedQ).toBeGreaterThan(factorObjectiveLogScore(firstFactors, true));

  const result = await certifySeparatedGcdTiers(options, prepared, active);

  expect(result?.start.selection).toEqual([first]);
  expect(result?.statistics.maximumQ).toBe(expectedQ);
  expect(result?.statistics.branches).toBe(3);
});

test.each([
  ["automatic small domain", { strategies: { factorReachability: "on", singleJobCandidateProjection: "on" } }],
  ["disabled integer enumeration", { strategies: { factorReachability: "on", singleJobCandidateProjection: "on", singleJobIntegerEnumeration: "off" } }],
  ["missing non-speed range", { constraints: { gcdChoices: [2.5, 2.44] } }],
  ["highest tenacity", { constraints: { gcdChoices: [2.5, 2.44], toughMin: 40, maxToughnessMode: true } }],
  ["adjacent tiers", { constraints: { gcdChoices: [2.5, 2.49], toughMin: 40 } }],
  ["missing speed mapping", { gcdToSpeedRange: (gcd: number) => gcd === 2.5 ? speedRange(gcd) : undefined }],
  ["ordinary speed limit clips one tier entirely", { constraints: { gcdChoices: [2.5, 2.44], toughMin: 40, speedMax: 100 } }],
] satisfies readonly (readonly [string, Partial<ExactMipOptions>])[])("keeps the wide path for %s", async (_, overrides) => {
  const options = fixture(overrides);
  const prepared = await prepare(options);
  const build = vi.spyOn(attributeModel, "buildLinearAttributeModel");

  expect(await certifySeparatedGcdTiers(options, prepared, active)).toBeUndefined();

  expect(build).not.toHaveBeenCalled();
});

test("discards a completed first tier when a later tier has no verified witness", async () => {
  const options = fixture({ slots: [[gear(1, 2.5), gear(2, 2.44, { TEN: 39 })]] });
  const prepared = await prepare(options);
  const prove = vi.spyOn(tierProof, "certifiedSingleGcdModel");

  expect(await certifySeparatedGcdTiers(options, prepared, active)).toBeUndefined();

  expect(prove).toHaveBeenCalledTimes(2);
  await expect(prove.mock.results[0]!.value).resolves.toBeDefined();
  await expect(prove.mock.results[1]!.value).resolves.toBeUndefined();
});

test("propagates cancellation when returning from a completed tier", async () => {
  const options = fixture();
  const prepared = await prepare(options);
  let cancelled = false;
  const certify = tierProof.certifiedSingleGcdModel;
  const prove = vi.spyOn(tierProof, "certifiedSingleGcdModel").mockImplementationOnce(async (...args) => {
    const result = await certify(...args);
    cancelled = result !== undefined;
    return result;
  });
  const checkActive = () => { if (cancelled) throw new Error("cancelled"); };

  await expect(certifySeparatedGcdTiers(options, prepared, checkActive)).rejects.toThrow("cancelled");

  expect(prove).toHaveBeenCalledTimes(1);
});
