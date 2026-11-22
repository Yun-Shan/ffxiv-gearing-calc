import { afterEach, expect, test, vi } from "vitest";
import type { Stat } from "../../types.ts";
import * as highs from "../core/highs-solver.ts";
import { createDamageGcdVectorEvaluator, createIntegerDamageFactorEvaluator } from "../equipped-effects.ts";
import { markCanonicalEvaluatorCandidateUpperBound } from "../exact-mip-candidate-upper-bound.ts";
import type { LinearMipRequest } from "../linear-mip.ts";
import type { EquipInfo } from "../types.ts";
import { exactProduct, factorObjectiveLogScore } from "./factor-model.ts";
import * as initialSolution from "./initial-solution.ts";
import { findBestLoadoutExactMip } from "./single-search.ts";
import type { ExactMipOptions } from "./types.ts";

const attributeIds = [-1, 1, 2, 3, 4, 5, 6];
const statIndexes = new Map<Stat, number>([
  ["MDMG", 0], ["INT", 1], ["CRT", 2], ["DET", 3], ["DHT", 4], ["SPS", 5], ["TEN", 6],
]);
const evaluateFactors = createIntegerDamageFactorEvaluator("RDM", 100, statIndexes);

function fixture(
  objective: ExactMipOptions["objective"] = "damage",
  values = [[150, 900, 200, 100, 50, 10, 40], [150, 640, 200, 100, 50, 10, 40], [150, 640, 200, 100, 50, 10, 0]],
): ExactMipOptions {
  const slot: EquipInfo[] = values.map((stats, index) => ({
    itemId: index + 1, itemLevel: 700, key: String(index + 1),
    PDMG: 0, MDMG: stats[0]!, DLY: 0,
    baseParams: attributeIds.map((baseParamId, index) => ({ baseParamId, value: stats[index]! })),
  }));
  return markCanonicalEvaluatorCandidateUpperBound({
    job: "RDM", jobLevel: 100, clanIndex: 0, objective, attributeIds, statIndexes,
    slots: [slot], foods: [], speedAttributeId: 5, toughnessAttributeId: 6,
    constraints: { maxToughnessMode: true },
    evaluationFunction: createDamageGcdVectorEvaluator("RDM", 100, statIndexes),
    strategies: {
      candidateUpperBound: "off", foodProductBound: "off", feasibleSeeds: "off",
      singleJobCandidateProjection: "on", singleJobIntegerEnumeration: "off",
    },
  });
}

function forceCandidate(request: LinearMipRequest, index: number): LinearMipRequest {
  return {
    ...request, solutionHint: undefined,
    rows: [...request.rows, { name: "test_fixed_equipment", terms: new Map([[`e_0_${index}`, 1]]), sense: "=", rhs: 1 }],
  };
}

function gearCount(request: LinearMipRequest): number {
  return request.variables.filter(({ name }) => name.startsWith("e_0_")).length;
}

afterEach(() => vi.restoreAllMocks());

test("forcing projection can remove one of three candidates", async () => {
  const solve = vi.spyOn(highs, "solveIntegerModel");
  const result = await findBestLoadoutExactMip(fixture(), true);
  expect(result?.maximumToughness).toBe(40);
  expect(result?.selection[0]?.itemId).toBe(1);
  const requests = solve.mock.calls.map(([request]) => request);
  expect(gearCount(requests.find(({ name }) => name === "maximum_tenacity")!)).toBe(3);
  expect(gearCount(requests.find(({ name }) => name === "exact_damage_initial")!)).toBe(2);
});

test.each(["tenacity phase", "parent seed"] as const)("rejects a child below the exact target attained by the %s", async witness => {
  const options = fixture();
  if (witness === "parent seed") {
    options.strategies = { ...options.strategies, feasibleSeeds: "on" };
    const greedy = initialSolution.greedyMipStart;
    vi.spyOn(initialSolution, "greedyMipStart").mockImplementation((options, ...args) =>
      options.constraints?.maxToughnessMode === true ? greedy(options, ...args) : undefined);
  }
  const original = highs.solveIntegerModel;
  vi.spyOn(highs, "solveIntegerModel").mockImplementation(request => {
    if (request.name === "maximum_tenacity") return original(forceCandidate(request, witness === "parent seed" ? 1 : 0));
    if (request.name === "exact_damage_initial") return original(forceCandidate(request, 1));
    return original(request);
  });
  await expect(findBestLoadoutExactMip(options, true)).rejects.toThrow("精确目标低于原域已核验配装");
});

test.each([
  { objective: "damage", witness: "tenacity phase", parentAlsoLow: false, projection: "on" },
  { objective: "dps", witness: "parent seed", parentAlsoLow: false, projection: "on" },
  { objective: "dps", witness: "tenacity phase", parentAlsoLow: true, projection: "on" },
  { objective: "damage", witness: "tenacity phase", parentAlsoLow: true, projection: "off" },
  { objective: "dps", witness: "tenacity phase", parentAlsoLow: true, projection: "auto" },
] as const)("checks integer Q for $objective with $witness, projection $projection and repeated contradiction $parentAlsoLow", async (
  { objective, witness, parentAlsoLow, projection },
) => {
  const highQ = [150, 640, 200, 536, 50, 10, 40];
  const lowQ = [150, 642, 200, 496, 50, 10, 40];
  const first = evaluateFactors(highQ)!;
  const second = evaluateFactors(lowQ)!;
  expect(exactProduct(first)).toBe(exactProduct(second));
  expect(first.gcdCentiseconds).toBe(second.gcdCentiseconds);
  const useDps = objective === "dps";
  const highestQ = factorObjectiveLogScore(first, useDps);
  expect(highestQ).toBe(factorObjectiveLogScore(second, useDps) + 1);

  const options = fixture(objective, [highQ, lowQ, [150, 640, 200, 536, 50, 10, 0]]);
  options.strategies = { ...options.strategies, singleJobCandidateProjection: projection };
  if (witness === "parent seed") {
    options.strategies = { ...options.strategies, feasibleSeeds: "on" };
    vi.spyOn(initialSolution, "greedyMipStart").mockImplementation((request, model) => {
      if (request.constraints?.maxToughnessMode !== true) return undefined;
      return { selection: [request.slots[0]![0]!], food: undefined, hint: new Map([[model.slotVariables[0]![0]!, 1]]) };
    });
  }
  const original = highs.solveIntegerModel;
  const solve = vi.spyOn(highs, "solveIntegerModel").mockImplementation(request => {
    if (request.name === "maximum_tenacity") return original(forceCandidate(request, witness === "parent seed" ? 1 : 0));
    if (request.name === "exact_damage_initial" && (gearCount(request) === 2 || parentAlsoLow)) {
      return original(forceCandidate(request, 1));
    }
    return original(request);
  });
  const search = findBestLoadoutExactMip(options, true);
  if (parentAlsoLow) {
    await expect(search).rejects.toThrow("最优代理分低于已核验配装");
  } else {
    const result = await search;
    expect(result?.selection[0]?.itemId).toBe(1);
    expect(result?.maximumToughness).toBe(40);
    expect(result?.statistics.maximumSurrogate).toBe(highestQ);
    expect(result?.statistics.solverRuns).toBe(solve.mock.calls.length);
    expect(result?.statistics.materiaFamilies?.solveRequests).toBe(solve.mock.calls.length);
  }
  const objectiveRuns = solve.mock.calls.map(([request]) => request).filter(({ name }) => name === "exact_damage_initial");
  expect(objectiveRuns.map(gearCount)).toEqual(projection === "on" ? [2, 3] : [3]);
});
