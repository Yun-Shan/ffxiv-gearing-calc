import { afterEach, expect, test, vi } from "vitest";
import type { JointSearchOptions } from "../exact-mip/joint-types.ts";
import type { ExactMipResult } from "../exact-mip/types.ts";
import { getAttributeVector } from "../exact-mip/attributes.ts";
import { equippedSpeedRangeForGcd } from "../equipped-effects.ts";
import { equipmentIdentity } from "../equipment-identity.ts";
import { hasCanonicalEvaluatorCandidateUpperBound, markCanonicalEvaluatorCandidateUpperBound } from "../exact-mip-candidate-upper-bound.ts";
import * as tenacity from "../exact-mip/maximum-tenacity-domain.ts";
import * as jointSolver from "../loadout-finder-exact-mip.ts";
import * as projection from "./maximum-tenacity-projection.ts";
import { projectJointMaximumTenacityDomain } from "./maximum-tenacity-projection.ts";
import { findBestJointLoadoutV3 } from "./coordinator.ts";
import { buildRawAttributes } from "./attributes.ts";
import { compareRational, createExactScorer, factorsForResult, integerDamageProduct } from "./score.ts";
import { contextFor, equip, food, optionsFor, resultFor } from "./fixtures.helper.test.ts";

afterEach(() => vi.restoreAllMocks());

function fixture() {
  const weapon = equip(1, [100, 3000, 400, 300, 200, 5, 10]);
  const weakWeapon = equip(2, [100, 3000, 400, 300, 200, 5, 3]);
  const otherWeapon = equip(3, [100, 2900, 450, 300, 200, 5, 10]);
  const otherWeakWeapon = equip(4, [100, 2900, 450, 300, 200, 5, 3]);
  const head = equip(5, [0, 0, 100, 0, 0, 0, 10]);
  const headVariant = { ...head, key: "same-physical-identity" };
  const weakHead = equip(6, [0, 0, 0, 0, 100, 0, 2]);
  const strongFood = { ...food(7, 7, 1.1, 4), baseParams: [{ baseParamId: 7, multiplier: 1.1, baseValue: 20, maxValue: 4 }] };
  const weakFood = { ...food(8, 7), baseParams: [] };
  const first = contextFor([[weapon, weakWeapon], [head, headVariant, weakHead]], ["weapon", "head"], "first");
  const second = contextFor([[head, headVariant, weakHead], [otherWeapon, otherWeakWeapon]], ["head", "weapon"], "second");
  const gcd = first.factorEvaluator(buildRawAttributes(first, [weapon, head]))!.gcdCentiseconds / 100;
  const range = equippedSpeedRangeForGcd("SAM", 100, gcd)!;
  first.job.options = markCanonicalEvaluatorCandidateUpperBound({ ...first.job.options, objective: "damage",
    foods: [strongFood, weakFood], constraints: { maxToughnessMode: false, toughMin: 24, gcdChoices: [gcd] },
    gcdToSpeedRange: () => range });
  second.job.options = { ...second.job.options, objective: "damage", foods: [strongFood, weakFood],
    constraints: { gcdChoices: [gcd] }, gcdToSpeedRange: () => range };
  first.constraints = { maxToughnessMode: true, gcdChoices: [gcd] };
  first.optimum = { ...resultFor(first, [weapon, head], strongFood), maximumToughness: 24 };
  const secondResults = [head, headVariant, weakHead].flatMap((candidate) => [otherWeapon, otherWeakWeapon].flatMap((w) =>
    [strongFood, weakFood].map((f) => resultFor(second, [candidate, w], f))));
  second.optimum = secondResults.reduce((best, next) => integerDamageProduct(factorsForResult(second, next)) >
    integerDamageProduct(factorsForResult(second, best)) ? next : best);
  for (const context of [first, second]) {
    const factors = factorsForResult(context, context.optimum);
    context.optimumProduct = integerDamageProduct(factors);
    context.optimumGcd = factors.gcdCentiseconds;
  }
  const initialFirst = resultFor(first, [weapon, head], strongFood);
  const initialSecond = resultFor(second, [headVariant, otherWeakWeapon], weakFood);
  const contexts = [first, second];
  const source: JointSearchOptions = {
    jobs: contexts.map((context) => ({ ...context.job, baseline: factorsForResult(context, context.optimum) })),
    commonSlots: ["head"], sharedFood: false, objective: "damage", equipmentIdentity,
    foodIdentity: ({ key }) => key, initialResults: [initialFirst, initialSecond],
  };
  return { source, contexts, weapon, weakWeapon, otherWeapon, otherWeakWeapon, head, headVariant, weakHead,
    strongFood, weakFood, gcd, range };
}

function legal(source: JointSearchOptions, jobIndex: number, result: ExactMipResult): boolean {
  const options = source.jobs[jobIndex]!.options;
  if (result.selection.length !== options.slots.length || result.selection.some((item, index) => !options.slots[index]!.includes(item)) ||
      result.food === undefined || !options.foods.includes(result.food)) return false;
  const values = getAttributeVector(result.selection, result.food, options.attributeIds, undefined, options.statIndexes);
  const speed = values[options.statIndexes.get("SKS")!]!;
  const tenacityValue = values[options.statIndexes.get("TEN")!]!;
  const range = options.gcdToSpeedRange!(options.constraints!.gcdChoices![0]!)!;
  return speed >= range.min && speed <= range.max && tenacityValue >= (options.constraints?.toughMin ?? 0);
}

function exhaustive(source: JointSearchOptions, contexts: ReturnType<typeof fixture>["contexts"]) {
  const results: ExactMipResult[][] = [];
  const [first, second] = source.jobs;
  for (const weapon of first!.options.slots[0]!) for (const head of first!.options.slots[1]!) {
    for (const firstFood of first!.options.foods) {
      const left = resultFor(contexts[0]!, [weapon, head], firstFood);
      if (!legal(source, 0, left)) continue;
      for (const otherHead of second!.options.slots[0]!) {
        if (source.equipmentIdentity(otherHead) !== source.equipmentIdentity(head)) continue;
        for (const otherWeapon of second!.options.slots[1]!) for (const secondFood of second!.options.foods) {
          const right = resultFor(contexts[1]!, [otherHead, otherWeapon], secondFood);
          if (legal(source, 1, right)) results.push([left, right]);
        }
      }
    }
  }
  return results;
}

test("projects the fixed GCD and global tenacity contribution while retaining every legal shared witness", () => {
  const f = fixture();
  expect(legal(f.source, 0, f.source.initialResults![0]!)).toBe(true);
  expect(legal(f.source, 1, f.source.initialResults![1]!)).toBe(true);
  expect(f.source.equipmentIdentity(f.source.initialResults![0]!.selection[1]!))
    .toBe(f.source.equipmentIdentity(f.source.initialResults![1]!.selection[0]!));
  const maxContribution = Math.max(...f.source.jobs[0]!.options.slots[0]!.flatMap((weapon) =>
    f.source.jobs[0]!.options.slots[1]!.flatMap((head) => f.source.jobs[0]!.options.foods.map((candidateFood) =>
      getAttributeVector([weapon, head], candidateFood, f.source.jobs[0]!.options.attributeIds,
        undefined, f.source.jobs[0]!.options.statIndexes)[f.source.jobs[0]!.options.statIndexes.get("TEN")!]!))));
  expect(maxContribution).toBe(24);
  const all = exhaustive(f.source, f.contexts);
  expect(all.length).toBeGreaterThan(0);
  const projected = projectJointMaximumTenacityDomain(f.source, f.contexts, () => {});
  expect(projected).toBeDefined();
  expect(projected!.jobs[0]!.options.slots).toEqual([[f.weapon], [f.head, f.headVariant]]);
  expect(projected!.jobs[0]!.options.foods).toEqual([f.strongFood]);
  expect(projected!.jobs[1]!.options.slots).toEqual([[f.head, f.headVariant], [f.otherWeapon, f.otherWeakWeapon]]);
  expect(projected!.jobs[1]!.options.foods).toEqual([f.strongFood, f.weakFood]);
  expect(projected!.initialResults).toBe(f.source.initialResults);
  expect(projected!.jobs[0]!.baseline).toBe(f.source.jobs[0]!.baseline);
  expect(hasCanonicalEvaluatorCandidateUpperBound(projected!.jobs[0]!.options)).toBe(true);
  for (const witness of all) {
    expect(legal(projected!, 0, witness[0]!)).toBe(true);
    expect(legal(projected!, 1, witness[1]!)).toBe(true);
  }
  const score = createExactScorer(f.contexts, "damage");
  const best = (items: ExactMipResult[][]) => items.map(score).reduce((left, right) =>
    compareRational(left, right) >= 0 ? left : right);
  expect(compareRational(best(exhaustive(projected!, f.contexts)), best(all))).toBe(0);
  expect(f.source.jobs[0]!.options.slots[0]).toEqual([f.weapon, f.weakWeapon]);
  expect(f.source.jobs[0]!.options.foods).toEqual([f.strongFood, f.weakFood]);
});

test("the complete joint MIP agrees with exhaustive scoring with projection on and off", async () => {
  const f = fixture();
  const exact = createExactScorer(f.contexts, "damage");
  const expected = exhaustive(f.source, f.contexts).map(exact).reduce((left, right) =>
    compareRational(left, right) >= 0 ? left : right);
  const jobs = f.contexts.map((context, index) => ({
    ...context.job,
    options: index === 0 ? { ...context.job.options,
      constraints: { maxToughnessMode: true, gcdChoices: [f.gcd] } } : context.job.options,
  }));
  const options = {
    jobs, commonSlots: ["head"], foodStrategy: "independent" as const, objective: "damage" as const,
    strategies: { candidateDominance: "off", sharedStateSearch: "off", feasibleSeeds: "off" } as const,
    maxSearchMs: 20_000,
  };
  const solver = vi.spyOn(jointSolver, "findBestJointFactorMip");
  const withProjection = await findBestJointLoadoutV3(options);
  const withoutProjection = await findBestJointLoadoutV3({ ...options,
    strategies: { ...options.strategies, speedFoodProjection: "off" } });
  expect(solver).toHaveBeenCalledTimes(2);
  expect(solver.mock.calls[0]![0].jobs[0]!.options.slots[0]).toHaveLength(1);
  expect(solver.mock.calls[1]![0].jobs[0]!.options.slots[0]).toHaveLength(2);
  for (const result of [withProjection, withoutProjection]) {
    expect(result?.proof.complete).toBe(true);
    expect(result?.jobResults.first!.maximumToughness).toBe(24);
    expect(compareRational({ numerator: BigInt(result!.value.numerator), denominator: BigInt(result!.value.denominator) }, expected)).toBe(0);
  }
});

test.each(["speedFoodProjection", "singleJobCandidateProjection"] as const)("%s off retains the complete original model", (id) => {
  const f = fixture();
  f.source.strategies = { [id]: "off" };
  expect(projectJointMaximumTenacityDomain(f.source, f.contexts, () => {})).toBeUndefined();
});

test.each(["shared food", "shared ring", "shared virtual", "duplicate slot", "custom extractor", "unlocked",
  "missing maximum", "multiple GCD", "missing GCD range", "no maximum job"])("unsupported %s falls back", (reason) => {
  const f = fixture();
  if (reason === "shared food") f.source.sharedFood = true;
  if (reason === "shared ring") f.source.commonSlots = ["ring"];
  if (reason === "shared virtual") f.source.commonSlotProjections = [{ commonSlot: "head", slotName: "rings", ringIndex: 0 }];
  if (reason === "duplicate slot") f.source.jobs[0]!.slotNames = ["head", "head"];
  if (reason === "custom extractor") f.source.jobs[0]!.options.equipmentAttributeExtractor = (item) => item.baseParams;
  if (reason === "unlocked") f.source.jobs[0]!.options.constraints = { ...f.source.jobs[0]!.options.constraints, toughMin: 23 };
  if (reason === "missing maximum") delete f.contexts[0]!.optimum.maximumToughness;
  if (reason === "multiple GCD") f.source.jobs[0]!.options.constraints = { ...f.source.jobs[0]!.options.constraints, gcdChoices: [2.4, 2.5] };
  if (reason === "missing GCD range") f.source.jobs[0]!.options.gcdToSpeedRange = undefined;
  if (reason === "no maximum job") f.contexts[0]!.constraints = {};
  expect(projectJointMaximumTenacityDomain(f.source, f.contexts, () => {})).toBeUndefined();
});

test("if a proposed projection excludes a legal joint initial witness, the complete original domain is retained", () => {
  const f = fixture();
  expect(legal(f.source, 0, f.source.initialResults![0]!)).toBe(true);
  expect(legal(f.source, 1, f.source.initialResults![1]!)).toBe(true);
  vi.spyOn(tenacity, "projectMaximumTenacityDomain").mockImplementation((options) => ({
    slots: [[f.weakWeapon], options.slots[1]!], foods: options.foods,
  }));
  expect(projectJointMaximumTenacityDomain(f.source, f.contexts, () => {})).toBeUndefined();
});

test("global cancellation or deadline errors during projection propagate", () => {
  const f = fixture();
  const stop = new Error("global deadline");
  expect(() => projectJointMaximumTenacityDomain(f.source, f.contexts, () => { throw stop; })).toThrow(stop);
});

test.each(["reduced", "unchanged"] as const)("%s projection refreshes the global MIP budget without extending job limits", async (kind) => {
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const headA = equip(101);
  const headB = equip(102, [100, 3000, 300, 300, 300, 100, 0]);
  const contexts = [contextFor([[headA, headB]], ["head"], "first"), contextFor([[headA, headB]], ["head"], "second")];
  contexts[0]!.job.options.maxSearchMs = 50;
  const helper = vi.spyOn(projection, "projectJointMaximumTenacityDomain").mockImplementation((source) => {
    now = 25;
    return kind === "unchanged" ? undefined : { ...source, jobs: source.jobs.map((job) => ({
      ...job, options: { ...job.options, slots: [job.options.slots[0]!.slice(0, 1)] },
    })) };
  });
  const solver = vi.spyOn(jointSolver, "findBestJointFactorMip").mockResolvedValue(undefined);
  await findBestJointLoadoutV3({
    ...optionsFor(contexts), commonSlots: ["head"], maxSearchMs: 100,
    strategies: { candidateDominance: "off", sharedStateSearch: "off", feasibleSeeds: "off" },
    baselineExecutor: async () => contexts.map((context) => context.optimum),
  });
  expect(helper).toHaveBeenCalledTimes(1);
  expect(solver).toHaveBeenCalledTimes(1);
  expect(solver.mock.calls[0]![0].maxSearchMs).toBe(75);
  expect(solver.mock.calls[0]![0].jobs.map(({ options }) => options.maxSearchMs)).toEqual([50, 100]);
});

test.each(["expired", "cancelled"] as const)("%s during a non-reducing projection stops before the joint MIP", async (reason) => {
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const a = equip(201);
  const b = equip(202, [100, 3000, 300, 300, 300, 100, 0]);
  const contexts = [contextFor([[a, b]], ["head"], "first"), contextFor([[a, b]], ["head"], "second")];
  vi.spyOn(projection, "projectJointMaximumTenacityDomain").mockImplementation(() => { now = 100; return undefined; });
  const solver = vi.spyOn(jointSolver, "findBestJointFactorMip").mockResolvedValue(undefined);
  await expect(findBestJointLoadoutV3({
    ...optionsFor(contexts), commonSlots: ["head"], maxSearchMs: 100,
    strategies: { candidateDominance: "off", sharedStateSearch: "off", feasibleSeeds: "off" },
    baselineExecutor: async () => contexts.map((context) => context.optimum),
    ...(reason === "cancelled" ? { isCancelled: () => now >= 100 } : {}),
  })).rejects.toThrow(reason === "cancelled" ? /取消/ : /超过/);
  expect(solver).not.toHaveBeenCalled();
});
