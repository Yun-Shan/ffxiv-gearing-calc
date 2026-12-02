import { afterEach, expect, test, vi } from "vitest";
import { getAttributeVector } from "../exact-mip/attributes.ts";
import type { JointSearchOptions } from "../exact-mip/joint-types.ts";
import type { ExactMipResult } from "../exact-mip/types.ts";
import { equipmentIdentity } from "../equipment-identity.ts";
import { equippedSpeedRangeForGcd } from "../equipped-effects.ts";
import * as solver from "../loadout-finder-exact-mip.ts";
import type { EquipInfo } from "../types.ts";
import { findBestBoundedSharedKeyLoadout } from "./bounded-shared-key-search.ts";
import { findBestJointLoadoutV3 } from "./coordinator.ts";
import { contextFor, equip, food, resultFor } from "./fixtures.helper.test.ts";
import { projectJointMaximumTenacityDomain } from "./maximum-tenacity-projection.ts";
import { compareRational, createExactScorer, factorsForResult, integerDamageProduct, normalizedJobValue, rational } from "./score.ts";
import type { JobContext, Rational } from "./types.ts";

afterEach(() => vi.restoreAllMocks());

function allLegal(context: JobContext): ExactMipResult[] {
  const options = context.job.options;
  const rows: ExactMipResult[] = [];
  const selections = options.slots.reduce<EquipInfo[][]>((prefixes, slot) =>
    prefixes.flatMap((prefix) => slot.map((item) => [...prefix, item])), [[]]);
  for (const selection of selections) {
    const firstRing = selection.find((item) => item.ringSlotIndex === 0);
    const secondRing = selection.find((item) => item.ringSlotIndex === 1);
    if (firstRing?.itemId === secondRing?.itemId && (firstRing?.isUnique || secondRing?.isUnique)) continue;
    for (const selectedFood of options.foods.length ? options.foods : [undefined]) {
      const values = getAttributeVector(selection, selectedFood, options.attributeIds, undefined, options.statIndexes);
      const factors = context.factorEvaluator(values)!;
      if (!options.constraints?.gcdChoices?.includes(factors.gcdCentiseconds / 100) ||
          values[6]! < (options.constraints.toughMin ?? 0)) continue;
      rows.push(resultFor(context, selection, selectedFood));
    }
  }
  return rows;
}

function fixture(objective: "damage" | "dps" = "damage") {
  const criticalHead = equip(10, [0, 0, 1000, 0, 0, 0, 10], { variantKey: "critical" });
  const duplicate = { ...criticalHead, key: "other candidate with the same physical identity" };
  const directHead = equip(10, [0, 0, 0, 0, 1000, 0, 10], { variantKey: "direct" });
  const weakHead = equip(11, [0, 0, 1000, 0, 0, 0, 1]);
  const earlyWeapon = equip(1, [100, 3000, 4000, 0, 0, 0, 10]);
  const weakWeapon = equip(2, [110, 3000, 4000, 0, 0, 0, 2]);
  const lateWeapon = equip(3, [100, 3000, 0, 0, 0, 0, 0]);
  const fastWeapon = equip(4, [99, 2990, 0, 0, 0, 120, 0]);
  const ring = equip(100, [0, 600, 0, 0, 0, 0, 0], { isUnique: true, ringSlotIndex: 0 });
  const ordinaryRing = equip(101, [0, 0, 0, 200, 0, 0, 0], { isUnique: false, ringSlotIndex: 0 });
  const secondRing = { ...ring, ringSlotIndex: 1 } as const;
  const secondOrdinaryRing = { ...ordinaryRing, ringSlotIndex: 1 } as const;
  const tenacityFood = { ...food(200, 7), baseParams: [{ baseParamId: 7, baseValue: 100, multiplier: 1.1, maxValue: 4 }] };
  const neutralFood = { ...food(201, 7), baseParams: [] };
  const damageFood = { ...food(202, 2), baseParams: [{ baseParamId: 2, multiplier: 1.1, maxValue: 40 }] };
  const differentFood = food(203, 4);
  const heads = [criticalHead, duplicate, directHead, weakHead];
  const first = contextFor([[earlyWeapon, weakWeapon], heads, [ring, ordinaryRing], [secondRing, secondOrdinaryRing]],
    ["weapon", "head", "ring", "ring2"], "first");
  const second = contextFor([heads, [lateWeapon, fastWeapon]], ["head", "weapon"], "second");
  const gcd = first.optimumGcd / 100;
  const fastGcd = factorsForResult(second, resultFor(second, [criticalHead, fastWeapon])).gcdCentiseconds / 100;
  first.job.options = { ...first.job.options, objective, foods: [tenacityFood, neutralFood],
    constraints: { maxToughnessMode: false, toughMin: 24, gcdChoices: [gcd] },
    gcdToSpeedRange: (tier) => equippedSpeedRangeForGcd("SAM", 100, tier) };
  first.constraints = { maxToughnessMode: true, gcdChoices: [gcd] };
  second.job.options = { ...second.job.options, objective, foods: [neutralFood, damageFood, differentFood],
    constraints: { gcdChoices: [gcd, fastGcd] }, gcdToSpeedRange: (tier) => equippedSpeedRangeForGcd("SAM", 100, tier) };
  const contexts = [first, second];
  const legal = contexts.map(allLegal);
  const absolute = (context: JobContext, result: ExactMipResult): Rational => {
    const factors = factorsForResult(context, result);
    return rational(integerDamageProduct(factors), objective === "dps" ? BigInt(factors.gcdCentiseconds) : 1n);
  };
  for (const [index, context] of contexts.entries()) {
    context.optimum = legal[index]!.reduce((left, right) =>
      compareRational(absolute(context, left), absolute(context, right)) >= 0 ? left : right);
    const factors = factorsForResult(context, context.optimum);
    context.optimumProduct = integerDamageProduct(factors);
    context.optimumGcd = factors.gcdCentiseconds;
  }
  first.optimum = { ...first.optimum, maximumToughness: 24 };
  const initialResults = [resultFor(first, [earlyWeapon, directHead, ordinaryRing, secondRing], tenacityFood),
    resultFor(second, [directHead, lateWeapon], neutralFood)];
  const source: JointSearchOptions = {
    jobs: contexts.map((context) => ({ ...context.job, baseline: factorsForResult(context, context.optimum) })),
    commonSlots: ["head"], objective, sharedFood: false, equipmentIdentity, foodIdentity: ({ key }) => key, initialResults,
    strategies: { sharedStateSearch: "on", restrictedResultReuse: "off" },
  };
  const score = createExactScorer(contexts, objective);
  const expected = legal[0]!.flatMap((left) => legal[1]!
    .filter((right) => equipmentIdentity(left.selection[1]!) === equipmentIdentity(right.selection[0]!))
    .map((right) => score([left, right])))
    .reduce((left, right) => compareRational(left, right) >= 0 ? left : right);
  const project = () => projectJointMaximumTenacityDomain(source, contexts, () => {})!;
  return { source, contexts, first, second, project, score, expected, legal, criticalHead, duplicate, directHead, secondRing, damageFood };
}

test.each(["damage", "dps"] as const)("proves the exact %s with private foods, unique rings and competing physical meld keys", async (objective) => {
  const f = fixture(objective);
  const calls = vi.spyOn(solver, "findBestLoadoutExactMip");
  const proof = await findBestBoundedSharedKeyLoadout(f.project(), f.contexts, () => {}, () => 20_000);
  expect(proof).toMatchObject({ sharedKeys: 2, prunedKeys: 2, innerSolves: 2 });
  expect(f.score(proof!.results!)).toEqual(f.expected);
  expect(proof!.results![0]!.selection[2]!.itemId).not.toBe(proof!.results![0]!.selection[3]!.itemId);
  expect(proof!.results![0]!.food?.itemId).toBe(200);
  expect(proof!.results![1]!.food).toBe(f.damageFood);
  expect(calls.mock.calls.map(([options]) => options.slots[0])).toEqual([
    [f.criticalHead, f.duplicate, f.directHead], [f.criticalHead, f.duplicate],
  ]);
  expect(calls.mock.calls.every(([options, independent]) => independent === true && options.maxSearchMs === 20_000)).toBe(true);
});

test("reuses a feasible global solo optimum only for a key that still remains", async () => {
  const f = fixture();
  f.source.strategies = { sharedStateSearch: "on" };
  const calls = vi.spyOn(solver, "findBestLoadoutExactMip");
  const proof = await findBestBoundedSharedKeyLoadout(f.project(), f.contexts, () => {}, () => undefined);
  expect(proof?.innerSolves).toBe(1);
  expect(calls.mock.calls[0]![0].slots[0]).toEqual([f.criticalHead, f.duplicate]);
  expect(f.score(proof!.results!)).toEqual(f.expected);
});

test("retains original private ring positions when the two pools differ", async () => {
  const f = fixture();
  const first = f.project().jobs[0]!;
  const projected = f.project();
  projected.jobs = [{ ...first, options: { ...first.options,
    slots: [...first.options.slots.slice(0, 2), first.options.slots[2]!.slice(1), [f.secondRing]],
  } }, projected.jobs[1]!];
  const proof = await findBestBoundedSharedKeyLoadout(projected, f.contexts, () => {}, () => undefined);
  expect(proof?.results?.[0]?.selection[3]).toBe(f.secondRing);
  expect(f.score(proof!.results!)).toEqual(f.expected);
});

test("returns the results in input order when the second job has the smaller domain", async () => {
  const f = fixture();
  const projected = f.project();
  projected.jobs = [...projected.jobs].reverse();
  projected.initialResults = [...projected.initialResults!].reverse();
  const contexts = [...f.contexts].reverse();
  const proof = await findBestBoundedSharedKeyLoadout(projected, contexts, () => {}, () => undefined);
  expect(proof?.results).toBeDefined();
  expect(projected.jobs[0]!.options.slots[0]).toContain(proof!.results![0]!.selection[0]);
  expect(projected.jobs[1]!.options.slots[0]).toContain(proof!.results![1]!.selection[0]);
  expect(f.score([...proof!.results!].reverse())).toEqual(f.expected);
});

test("enumerates a legal no-food choice when the cheaper job has no food candidates", async () => {
  const f = fixture();
  const projected = f.project();
  const first = projected.jobs[0]!;
  first.options = { ...first.options, foods: [], constraints: { ...first.options.constraints, toughMin: 20 } };
  projected.initialResults = [{ ...projected.initialResults![0]!, food: undefined }, projected.initialResults![1]!];
  const reducedContext = { ...f.first, job: { ...f.first.job, options: first.options } };
  const firstLegal = allLegal(reducedContext);
  const expected = firstLegal.flatMap((left) => f.legal[1]!
    .filter((right) => equipmentIdentity(left.selection[1]!) === equipmentIdentity(right.selection[0]!))
    .map((right) => f.score([left, right])))
    .reduce((left, right) => compareRational(left, right) >= 0 ? left : right);
  const proof = await findBestBoundedSharedKeyLoadout(projected, f.contexts, () => {}, () => undefined);
  expect(proof?.results?.[0]?.food).toBeUndefined();
  expect(f.score(proof!.results!)).toEqual(expected);
});

test("falls back when an enumerated result exceeds its certified independent optimum", async () => {
  const f = fixture();
  const projected = f.project();
  delete projected.initialResults;
  f.first.optimumProduct = 1n;
  const solve = vi.spyOn(solver, "findBestLoadoutExactMip");
  await expect(findBestBoundedSharedKeyLoadout(projected, f.contexts, () => {}, () => undefined)).resolves.toBeUndefined();
  expect(solve).not.toHaveBeenCalled();
});

test.each(["missing factors", "non-finite gcd", "different gcd", "missing evaluation", "non-finite damage"])(
  "rejects an initial witness with %s",
  async (reason) => {
    const f = fixture();
    const projected = f.project();
    if (reason === "missing factors") f.first.factorEvaluator = () => undefined;
    if (reason === "non-finite gcd" || reason === "different gcd") {
      const evaluateFactors = f.first.factorEvaluator;
      f.first.factorEvaluator = (attributes) => ({ ...evaluateFactors(attributes)!,
        gcdCentiseconds: reason === "non-finite gcd" ? NaN : f.first.optimumGcd + 1 });
    }
    if (reason === "missing evaluation") projected.jobs[0]!.options.evaluationFunction = () => undefined;
    if (reason === "non-finite damage") {
      const evaluate = projected.jobs[0]!.options.evaluationFunction;
      projected.jobs[0]!.options.evaluationFunction = (attributes) => ({ ...evaluate(attributes)!, damage: NaN });
    }
    const solve = vi.spyOn(solver, "findBestLoadoutExactMip");
    await expect(findBestBoundedSharedKeyLoadout(projected, f.contexts, () => {}, () => undefined)).resolves.toBeUndefined();
    expect(solve).not.toHaveBeenCalled();
  },
);

test.each(["disabled", "nine keys", "excess work", "adjustable private gear", "composite private ring"])("falls back for %s", async (reason) => {
  const f = fixture();
  const projected = f.project();
  if (reason === "disabled") projected.strategies = { sharedStateSearch: "off" };
  const extraKeys = Array.from({ length: 7 }, (_, index) => ({ ...f.criticalHead, variantKey: `extra ${index}` }));
  projected.jobs = projected.jobs.map((job, jobIndex) => ({ ...job, options: { ...job.options,
    foods: reason === "excess work" && jobIndex === 1 ? Array.from({ length: 30 }, () => job.options.foods[0]!) : job.options.foods,
    slots: job.options.slots.map((slot, slotIndex) => {
      const name = job.slotNames[slotIndex]!;
      if (reason === "nine keys" && name === "head") return [...slot, ...extraKeys];
      if (reason === "excess work") return name === "head" ? slot : Array.from({ length: jobIndex === 0 ? 40 : 1500 }, () => slot[0]!);
      if (reason === "adjustable private gear" && name === "weapon") return [{ ...slot[0]!,
        resistanceWeaponAdjust: { maxTotalStats: 1, maxEachStat: 1, stats: ["CRT"] },
      }, ...slot];
      if (reason === "composite private ring" && name === "ring") return [{ ...slot[0]!, ringEquips: [slot[0], slot[0]] }, ...slot];
      return slot;
    }),
  } }));
  const solve = vi.spyOn(solver, "findBestLoadoutExactMip");
  await expect(findBestBoundedSharedKeyLoadout(projected, f.contexts, () => {}, () => undefined)).resolves.toBeUndefined();
  expect(solve).not.toHaveBeenCalled();
});

test.each(["unique rings", "shared identity", "food membership", "frozen tenacity"])("requires an initial witness to satisfy %s", async (reason) => {
  const f = fixture();
  const projected = f.project();
  const first = { ...projected.initialResults![0]!, selection: [...projected.initialResults![0]!.selection] };
  const second = { ...projected.initialResults![1]!, selection: [...projected.initialResults![1]!.selection] };
  if (reason === "unique rings") first.selection[2] = projected.jobs[0]!.options.slots[2]![0]!;
  if (reason === "shared identity") second.selection[0] = f.criticalHead;
  if (reason === "food membership") first.food = f.damageFood;
  if (reason === "frozen tenacity") projected.jobs[0]!.options.constraints = { ...projected.jobs[0]!.options.constraints, toughMin: 25 };
  projected.initialResults = [first, second];
  const solve = vi.spyOn(solver, "findBestLoadoutExactMip");
  await expect(findBestBoundedSharedKeyLoadout(projected, f.contexts, () => {}, () => undefined)).resolves.toBeUndefined();
  expect(solve).not.toHaveBeenCalled();
});

test.each(["infeasible", "worse witness", "unallowed key"])("abandons a restricted result that contradicts certification (%s)", async (reason) => {
  const f = fixture();
  const projected = f.project();
  const first = projected.initialResults![0]!;
  projected.initialResults = [first, f.second.optimum];
  const solve = vi.spyOn(solver, "findBestLoadoutExactMip");
  if (reason === "unallowed key") {
    solve.mockResolvedValue(f.second.optimum);
  } else {
    projected.initialResults = f.source.initialResults;
    const firstSolve = reason === "infeasible" ? undefined : f.legal[1]!.find((result) =>
      result.selection[0] === f.directHead && compareRational(normalizedJobValue(f.second, result, "damage"),
        normalizedJobValue(f.second, f.source.initialResults![1]!, "damage")) < 0);
    if (reason === "worse witness") expect(firstSolve).toBeDefined();
    solve.mockResolvedValue(firstSolve);
  }
  await expect(findBestBoundedSharedKeyLoadout(projected, f.contexts, () => {}, () => undefined)).resolves.toBeUndefined();
  expect(solve).toHaveBeenCalledTimes(1);
});

test("checks the feasibility of a matching baseline even with exact result reuse off", async () => {
  const f = fixture();
  const projected = f.project();
  delete projected.initialResults;
  const solve = vi.spyOn(solver, "findBestLoadoutExactMip").mockResolvedValue(undefined);
  await expect(findBestBoundedSharedKeyLoadout(projected, f.contexts, () => {}, () => undefined)).resolves.toBeUndefined();
  expect(solve).toHaveBeenCalledTimes(1);
});

test("accepts a proved empty restricted domain when it has no known feasible witness", async () => {
  const f = fixture();
  const projected = f.project();
  delete projected.initialResults;
  f.second.optimum = { ...f.second.optimum, food: food(999, 7) };
  const solve = vi.spyOn(solver, "findBestLoadoutExactMip").mockResolvedValue(undefined);
  const proof = await findBestBoundedSharedKeyLoadout(projected, f.contexts, () => {}, () => undefined);
  expect(proof).toMatchObject({ results: undefined, innerSolves: 1 });
  expect(solve).toHaveBeenCalledTimes(1);
});

test("falls back without invoking a restricted solve when its remaining time is exhausted", async () => {
  const f = fixture();
  const solve = vi.spyOn(solver, "findBestLoadoutExactMip");
  await expect(findBestBoundedSharedKeyLoadout(f.project(), f.contexts, () => {}, () => 0)).resolves.toBeUndefined();
  expect(solve).not.toHaveBeenCalled();
});

test("refreshes the remaining budget between restricted solves and retains inherited cancellation", async () => {
  const f = fixture();
  const projected = f.project();
  projected.jobs[1]!.options.maxSearchMs = 40;
  let timeRemaining = 80;
  let cancelled = false;
  projected.isCancelled = () => cancelled;
  const solve = vi.spyOn(solver, "findBestLoadoutExactMip").mockImplementationOnce(async (options) => {
    expect(options.isCancelled?.()).toBe(false);
    timeRemaining = 15;
    return f.second.optimum;
  }).mockImplementationOnce(async (options) => {
    cancelled = true;
    expect(options.isCancelled?.()).toBe(true);
    return undefined;
  });
  const stop = new Error("cancelled or expired");
  const checkActive = () => { if (cancelled) throw stop; };
  await expect(findBestBoundedSharedKeyLoadout(projected, f.contexts, checkActive, () => timeRemaining)).rejects.toThrow(stop);
  expect(solve.mock.calls.map(([options]) => options.maxSearchMs)).toEqual([40, 15]);
});

test.each(["job limit", "global deadline"])("distinguishes %s during a restricted solve", async (budget) => {
  const f = fixture();
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const projected = f.project();
  projected.jobs[1]!.options.maxSearchMs = 10;
  const error = new Error("solver expired");
  vi.spyOn(solver, "findBestLoadoutExactMip").mockImplementation(async () => { now = 10; throw error; });
  const global = new Error("global deadline");
  const budgetCheck = () => { if (budget === "global deadline" && now >= 10) throw global; };
  const proof = findBestBoundedSharedKeyLoadout(projected, f.contexts, budgetCheck, () => 20 - now);
  if (budget === "global deadline") await expect(proof).rejects.toThrow(global);
  else await expect(proof).resolves.toBeUndefined();
});

test("falls back when a restricted solve returns after its local deadline", async () => {
  const f = fixture();
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const projected = f.project();
  projected.jobs[1]!.options.maxSearchMs = 10;
  const solve = vi.spyOn(solver, "findBestLoadoutExactMip").mockImplementation(async () => {
    now = 10;
    return f.second.optimum;
  });
  await expect(findBestBoundedSharedKeyLoadout(projected, f.contexts, () => {}, () => 20)).resolves.toBeUndefined();
  expect(solve).toHaveBeenCalledTimes(1);
});

test("propagates a restricted solver error that occurs before the deadline", async () => {
  const f = fixture();
  const error = new Error("solver failed before deadline");
  const solve = vi.spyOn(solver, "findBestLoadoutExactMip").mockRejectedValue(error);
  await expect(findBestBoundedSharedKeyLoadout(f.project(), f.contexts, () => {}, () => undefined)).rejects.toThrow(error);
  expect(solve).toHaveBeenCalledTimes(1);
});

test("uses the existing shared-domain proof with the full denominators through the coordinator", async () => {
  const f = fixture();
  const solve = vi.spyOn(solver, "findBestJointFactorMip");
  const result = await findBestJointLoadoutV3({
    jobs: f.contexts.map(({ job }, index) => index === 0 ? { ...job, options: { ...job.options, constraints: f.first.constraints } } : job),
    commonSlots: ["head"], foodStrategy: "independent", objective: "damage", maxSearchMs: 20_000,
    strategies: { candidateDominance: "off", feasibleSeeds: "off", sharedStateSearch: "on" },
    baselineExecutor: async () => f.contexts.map((context) => context.optimum),
  });
  expect(solve).not.toHaveBeenCalled();
  expect(result?.proof.termination).toBe("shared-domain-enumeration");
  expect(result?.proof.complete).toBe(true);
  expect(result?.value.numerator).toBe(f.expected.numerator.toString());
  expect(result?.value.denominator).toBe(f.expected.denominator.toString());
  expect(result?.jobResults.first?.maximumToughness).toBe(24);
});
