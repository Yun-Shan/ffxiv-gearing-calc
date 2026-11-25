import { afterEach, expect, test, vi } from "vitest";
import type { Stat } from "../../types.ts";
import * as highs from "../core/highs-solver.ts";
import {
  createDamageGcdVectorEvaluator, createIntegerDamageFactorEvaluator, equippedSpeedRangeForGcd,
} from "../equipped-effects.ts";
import { markCanonicalEvaluatorCandidateUpperBound } from "../exact-mip-candidate-upper-bound.ts";
import type { SearchStrategies } from "../strategies.ts";
import type { EquipInfo, FoodInfo } from "../types.ts";
import { getAttributeVector } from "./attributes.ts";
import { exactProduct } from "./factor-model.ts";
import { sparseMipStart } from "./initial-solution.ts";
import * as preparation from "./model-preparation.ts";
import * as incumbent from "./single-gcd-incumbent.ts";
import * as proof from "./single-gcd-price-proof.ts";
import * as pricedDp from "./single-gcd-priced-dp.ts";
import { findBestLoadoutExactMip } from "./single-search.ts";
import type { ExactMipOptions } from "./types.ts";

const stats = ["PDMG", "STR", "CRT", "DET", "DHT", "SKS", "TEN"] as const satisfies readonly Stat[];
const attributeIds = [-1, 1, 2, 3, 4, 5, 6];
const statIndexes = new Map<Stat, number>(stats.map((stat, index) => [stat, index]));
const factorEvaluator = createIntegerDamageFactorEvaluator("WAR", 100, statIndexes);
const food: FoodInfo = { itemId: 10, itemLevel: 795, key: "plain", baseParams: [] };
const active = () => {};
const gear = (itemId: number, values: Partial<Record<Stat, number>>): EquipInfo => ({
  itemId, itemLevel: 795, key: String(itemId), PDMG: values.PDMG ?? 0, MDMG: 0, DLY: 0,
  baseParams: stats.map((stat, index) => ({ baseParamId: attributeIds[index]!, value: values[stat] ?? 0 })),
});

function fixture(allocationWins: boolean, strategies: SearchStrategies = {}) {
  const weak = gear(1, { PDMG: 140, STR: 700, SKS: 50, DET: 80, TEN: 40 });
  const bestOrdinaryStats = { PDMG: 140, STR: 1060, SKS: 141, DET: 100, TEN: 40 };
  const ordinary = gear(2, bestOrdinaryStats);
  const adjustable: EquipInfo = {
    ...gear(3, allocationWins ? { ...bestOrdinaryStats, DET: 119 } : bestOrdinaryStats),
    resistanceWeaponAdjust: { stats: ["DET"], maxEachStat: 2, maxTotalStats: 2 },
  };
  const accessory = gear(4, { STR: 500, SKS: 10, TEN: 12 });
  const options = markCanonicalEvaluatorCandidateUpperBound<ExactMipOptions>({
    job: "WAR", jobLevel: 100, clanIndex: 0, attributeIds, statIndexes, objective: "dps",
    slots: [[weak, adjustable, ordinary], [accessory]], foods: [food],
    speedAttributeId: attributeIds[statIndexes.get("SKS")!],
    toughnessAttributeId: attributeIds[statIndexes.get("TEN")!],
    constraints: { speedMin: 50, speedMax: 250, toughMin: 50 },
    gcdToSpeedRange: gcd => equippedSpeedRangeForGcd("WAR", 100, gcd),
    evaluationFunction: createDamageGcdVectorEvaluator("WAR", 100, statIndexes),
    strategies: {
      speedFoodProjection: "off", candidateDominance: "off", candidateUpperBound: "off",
      factorReachability: "off", foodProductBound: "off",
      singleJobCandidateProjection: "on", singleJobIntegerEnumeration: "on",
      ...strategies,
    },
  });
  return { options, weak, ordinary, adjustable, accessory };
}

type Prepared = NonNullable<Awaited<ReturnType<typeof preparation.prepareExactMipModel>>>;
function physicalStart(options: ExactMipOptions, prepared: Prepared, selection: EquipInfo[]) {
  const { slotVariables, foodVariables } = prepared.model;
  return { selection, food, hint: sparseMipStart(options.slots, options.foods, slotVariables, foodVariables, selection, food)! };
}

function maximizeExactly(weapons: readonly EquipInfo[], accessory: EquipInfo) {
  const variants = weapons.flatMap(weapon =>
    Array.from({ length: (weapon.resistanceWeaponAdjust?.maxTotalStats ?? 0) + 1 }, (_, det) => {
      const vector = attributeIds.map(id => (weapon.baseParams.find(param => param.baseParamId === id)?.value ?? 0) +
        (accessory.baseParams.find(param => param.baseParamId === id)?.value ?? 0));
      vector[statIndexes.get("DET")!]! += det;
      const factors = factorEvaluator(vector)!;
      return { weapon, det, score: exactProduct(factors), gcd: BigInt(factors.gcdCentiseconds) };
    }),
  );
  return variants.reduce((best, row) => row.score * best.gcd > best.score * row.gcd ? row : best);
}

afterEach(() => vi.restoreAllMocks());

test("the stronger ordinary witness is scored on the mixed model with its original columns and rows", async () => {
  const { options, weak, ordinary, accessory } = fixture(true);
  const prepared = (await preparation.prepareExactMipModel(options))!;
  expect(prepared.groups.find(group => group.name === "gcd")!.classes.length).toBeGreaterThan(1);
  const start = physicalStart(options, prepared, [weak, accessory]);
  const previousQ = incumbent.verifiedSingleGcdScore(options, prepared, start);
  const improved = (await proof.improveSeedWithoutAllocations(options, prepared, start, active))!;

  expect(improved.selection).toEqual([ordinary, accessory]);
  const mixedWinnerColumn = prepared.model.slotVariables[0]![2]!;
  expect(improved.hint.get(mixedWinnerColumn)).toBe(1);
  expect(incumbent.verifiedSingleGcdScore(options, prepared, improved)).toBeGreaterThan(previousQ!);

  // The restricted search can still find this witness, but the mixed model rejects it.
  prepared.model.rows.push({
    name: "exclude_ordinary_witness", terms: new Map([[mixedWinnerColumn, 1]]), sense: "=", rhs: 0,
  });
  expect(incumbent.verifiedSingleGcdScore(options, prepared, start)).toBe(previousQ);
  expect(incumbent.verifiedSingleGcdScore(options, prepared, improved)).toBeUndefined();
  expect(await proof.improveSeedWithoutAllocations(options, prepared, start, active)).toBeUndefined();
});

test("the full reprice retains both the ordinary witness and an exact tie with allocation variables", async () => {
  const { options, weak, ordinary, adjustable, accessory } = fixture(false);
  const prepared = (await preparation.prepareExactMipModel(options))!;
  const start = physicalStart(options, prepared, [weak, accessory]);
  const ordinaryOptimum = maximizeExactly([ordinary], accessory);
  const adjustableOptimum = maximizeExactly([adjustable], accessory);
  expect(adjustableOptimum.score * ordinaryOptimum.gcd).toBe(ordinaryOptimum.score * adjustableOptimum.gcd);

  const improved = (await proof.improveSeedWithoutAllocations(options, prepared, start, active))!;
  const projection = (await incumbent.projectSingleGcdPricedIncumbent(options, prepared, improved, active, true))!;
  expect(projection.options.slots[0]).toEqual(expect.arrayContaining([adjustable, ordinary]));
  const narrowed = (await preparation.prepareExactMipModel(projection.options, false, undefined, projection.factorValues))!;
  projection.addAllocationRows?.(narrowed.model, active);
  const q = incumbent.verifiedSingleGcdScore(options, prepared, improved);
  for (const det of [0, 1, 2]) {
    const start = {
      ...physicalStart(projection.options, narrowed, [adjustable, accessory]),
      resistanceAllocations: new Map([[0, new Map([["DET" as const, det]])]]),
    };
    expect(incumbent.verifiedSingleGcdScore(projection.options, narrowed, start)).toBe(q);
  }
});

function leaveWeakWitness(weak: EquipInfo, accessory: EquipInfo) {
  vi.spyOn(incumbent, "projectSingleGcdIncumbent").mockReturnValue(undefined);
  // Place a legal incumbent in the first priced model to exercise the retry deterministically.
  return vi.spyOn(incumbent, "projectSingleGcdPricedIncumbent").mockImplementationOnce(async (options, prepared) =>
    ({
      options,
      start: physicalStart(options, prepared, [weak, accessory]),
      factorValues: new Map(prepared.groups.map(group => [group.name, new Set(group.classes.map(entry => entry.value))])),
    }));
}

test.each([
  { label: "both strategies enabled", projection: "on", enumeration: "on", proofCompletes: true },
  { label: "the local proof is incomplete", projection: "on", enumeration: "on", proofCompletes: false },
  { label: "candidate projection is off", projection: "off", enumeration: "on", proofCompletes: true },
  { label: "integer enumeration is off", projection: "on", enumeration: "off", proofCompletes: true },
] as const)("the adjustable optimum is returned when $label", async ({ projection, enumeration, proofCompletes }) => {
  const { options, weak, ordinary, adjustable, accessory } = fixture(true, {
    singleJobCandidateProjection: projection, singleJobIntegerEnumeration: enumeration,
  });
  const pricing = leaveWeakWitness(weak, accessory);
  const enumerate = vi.spyOn(pricedDp, "enumeratePricedBranch");
  if (!proofCompletes) enumerate.mockReturnValueOnce(false);
  const improve = vi.spyOn(proof, "improveSeedWithoutAllocations");
  const solve = vi.spyOn(highs, "solveIntegerModel");
  const ordinaryOptimum = maximizeExactly([weak, ordinary], accessory);
  const fullOptimum = maximizeExactly([weak, ordinary, adjustable], accessory);
  expect(fullOptimum.weapon).toBe(adjustable);
  expect(fullOptimum.det).toBeGreaterThan(0);
  expect(fullOptimum.score * ordinaryOptimum.gcd).toBeGreaterThan(ordinaryOptimum.score * fullOptimum.gcd);

  const result = (await findBestLoadoutExactMip(options, true))!;
  const actual = factorEvaluator(getAttributeVector(result.selection, result.food, attributeIds, undefined, statIndexes))!;
  expect(exactProduct(actual) * fullOptimum.gcd).toBe(fullOptimum.score * BigInt(actual.gcdCentiseconds));
  expect(result.selection[0]?.itemId).toBe(adjustable.itemId);
  expect(result.statistics.variableGcdEnumeration).toBeUndefined();
  expect(solve).toHaveBeenCalled();
  if (projection === "on" && enumeration === "on") {
    expect(improve).toHaveBeenCalledOnce();
    const witness = await improve.mock.results[0]!.value;
    expect(witness?.selection[0]).toBe(proofCompletes ? ordinary : undefined);
    expect(pricing).toHaveBeenCalledTimes(proofCompletes ? 2 : 1);
    if (proofCompletes) expect(pricing.mock.calls[1]?.[2]).toBe(witness);
  } else {
    expect(enumerate).not.toHaveBeenCalled();
    expect(pricing).toHaveBeenCalledTimes(projection === "off" ? 0 : 1);
  }
});

test("an effective single GCD tier skips the ordinary retry", async () => {
  const { options, ordinary, adjustable, accessory } = fixture(true);
  options.slots = [[ordinary, adjustable], [accessory]];
  options.constraints = { speedMin: 145, speedMax: 154, toughMin: 50 };
  const prepared = (await preparation.prepareExactMipModel(options))!;
  const start = physicalStart(options, prepared, [ordinary, accessory]);
  expect(incumbent.verifiedSingleGcdScore(options, prepared, start)).toBeDefined();
  expect(prepared.groups.find(group => group.name === "gcd")!.classes).toHaveLength(1);
  const prepare = vi.spyOn(preparation, "prepareExactMipModel");
  expect(await proof.improveSeedWithoutAllocations(options, prepared, start, active)).toBeUndefined();
  expect(prepare).not.toHaveBeenCalled();
});

test("cancellation during ordinary enumeration prevents a result or a mixed-model fallback solve", async () => {
  const { options, weak, accessory } = fixture(true);
  leaveWeakWitness(weak, accessory);
  let cancelled = false;
  options.isCancelled = () => cancelled;
  vi.spyOn(pricedDp, "enumeratePricedBranch").mockImplementationOnce(() => {
    cancelled = true;
    return false;
  });
  const solve = vi.spyOn(highs, "solveIntegerModel");
  await expect(findBestLoadoutExactMip(options, true)).rejects.toMatchObject({ name: "AbortError" });
  expect(cancelled).toBe(true);
  expect(solve).not.toHaveBeenCalled();
});
