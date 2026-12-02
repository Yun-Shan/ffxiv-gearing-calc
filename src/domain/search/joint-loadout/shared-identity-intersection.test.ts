import { expect, test } from "vitest";
import { equipmentIdentity } from "../equipment-identity.ts";
import { hasCanonicalEvaluatorCandidateUpperBound, markCanonicalEvaluatorCandidateUpperBound } from "../exact-mip-candidate-upper-bound.ts";
import type { JointSearchOptions } from "../exact-mip/joint-types.ts";
import { hasUniqueRingConflict } from "../exact-mip/ring-domain.ts";
import type { EquipInfo, FoodInfo } from "../types.ts";
import { buildRawAttributes } from "./attributes.ts";
import { contextFor, equip, food } from "./fixtures.helper.test.ts";
import { intersectSharedIdentities } from "./shared-identity-intersection.ts";

type TestJob = { names: string[]; slots: EquipInfo[][]; foods?: FoodInfo[] };

function modelFor(jobs: TestJob[], commonSlots: string[], sharedFood: boolean, canonicalSharedRingPair = false): JointSearchOptions {
  return {
    jobs: jobs.map(({ names, slots, foods = [] }, index) => {
      const context = contextFor(slots, names, `job-${index}`);
      const options = markCanonicalEvaluatorCandidateUpperBound({ ...context.job.options, foods });
      return { ...context.job, options, baseline: context.factorEvaluator(buildRawAttributes(context, context.optimum.selection))! };
    }),
    commonSlots, sharedFood, canonicalSharedRingPair, objective: "damage", equipmentIdentity,
    foodIdentity: ({ physicalKey, key }) => physicalKey ?? key,
  };
}

function item(id: number, label: string): EquipInfo {
  return { ...equip(id), key: label };
}

function ring(id: number, side: 0 | 1, label: string): EquipInfo {
  return { ...item(id, label), ringSlotIndex: side, isUnique: true };
}

function meal(id: number, label: string, physicalKey: string, attribute = 3): FoodInfo {
  return { ...food(id, attribute), key: label, physicalKey };
}

/** Enumerate original object witnesses, including equivalent physical variants. */
function witnesses(source: JointSearchOptions): string[] {
  const domains = source.jobs.map(({ options }) => {
    let selections: EquipInfo[][] = [[]];
    for (const slot of options.slots) {
      selections = selections.flatMap((selection) => slot.map((candidate) => [...selection, candidate]));
    }
    const foods = options.foods.length === 0 ? [undefined] : options.foods;
    return selections.filter((selection) => !hasUniqueRingConflict(selection)).flatMap((selection) =>
      foods.map((selectedFood) => ({ selection, food: selectedFood })));
  });
  let combinations: typeof domains[number][] = [[]];
  for (const domain of domains) combinations = combinations.flatMap((prefix) => domain.map((value) => [...prefix, value]));
  return combinations.filter((results) => {
    const sharedGear = source.commonSlots.every((name) => {
      const keys = results.map(({ selection }, index) =>
        source.equipmentIdentity(selection[source.jobs[index]!.slotNames.indexOf(name)]!));
      return keys.every((key) => key === keys[0]);
    });
    const foods = results.map(({ food: selectedFood }) => selectedFood === undefined ? undefined : source.foodIdentity(selectedFood));
    return sharedGear && (!source.sharedFood || foods.every((key) => key === foods[0]));
  }).map((results) => JSON.stringify(results.map(({ selection, food: selectedFood }) => ({
    equipment: selection.map(({ key }) => key), food: selectedFood?.key,
  })))).sort();
}

test("retains every shared identity variant and every feasible physical witness across three jobs", () => {
  const head1a = item(10, "head-1a");
  const head1b = item(10, "head-1b");
  const head1c = item(10, "head-1c");
  const head1d = item(10, "head-1d");
  const firstMeal = meal(20, "meal-1a", "meal-1");
  const alternateMeal = meal(20, "meal-1b", "meal-1", 4);
  const secondMeal = meal(20, "meal-1c", "meal-1", 5);
  const thirdMeal = meal(20, "meal-1d", "meal-1", 6);
  const source = modelFor([
    { names: ["weapon", "head"], slots: [[item(1, "weapon-a")], [head1a, head1b, item(11, "head-2")]],
      foods: [firstMeal, alternateMeal, meal(21, "meal-2", "meal-2")] },
    { names: ["head", "weapon"], slots: [[head1c, item(12, "head-3")], [item(2, "weapon-b")]],
      foods: [secondMeal, meal(22, "meal-3", "meal-3")] },
    { names: ["weapon", "head"], slots: [[item(3, "weapon-c")], [head1d, item(13, "head-4")]],
      foods: [thirdMeal, meal(23, "meal-4", "meal-4")] },
  ], ["head"], true);
  const original = witnesses(source);
  expect(original).toHaveLength(4);

  const projected = intersectSharedIdentities(source, [...source.jobs]);
  expect(projected).toBeDefined();
  expect(witnesses(projected!)).toEqual(original);
  expect(projected!.jobs[0]!.options.slots[1]).toEqual([head1a, head1b]);
  expect(projected!.jobs[1]!.options.slots[0]).toEqual([head1c]);
  expect(projected!.jobs[2]!.options.slots[1]).toEqual([head1d]);
  expect(projected!.jobs[0]!.options.foods).toEqual([firstMeal, alternateMeal]);
  expect(projected!.jobs[1]!.options.foods).toEqual([secondMeal]);
  expect(projected!.jobs[2]!.options.foods).toEqual([thirdMeal]);
  expect(projected!.jobs.every(({ options }) => hasCanonicalEvaluatorCandidateUpperBound(options))).toBe(true);
  expect(source.jobs[0]!.options.slots[1]).toHaveLength(3);
  expect(source.jobs[0]!.options.foods).toHaveLength(3);
});

test("rejects an empty equipment intersection even when every pair of jobs overlaps", () => {
  const source = modelFor([
    { names: ["head"], slots: [[item(1, "a1"), item(2, "a2")]] },
    { names: ["head"], slots: [[item(2, "b2"), item(3, "b3")]] },
    { names: ["head"], slots: [[item(1, "c1"), item(3, "c3")]] },
  ], ["head"], false);
  const jobs = [...source.jobs];
  expect(witnesses(source)).toEqual([]);
  expect(intersectSharedIdentities(source, jobs)).toBeUndefined();
  expect(jobs).toEqual(source.jobs);
});

test.each([0, 1])("rejects shared food when job %i has no food candidates", (emptyJob) => {
  const source = modelFor([0, 1].map((index) => ({ names: ["head"], slots: [[item(1, `head-${index}`)]],
    foods: index === emptyJob ? [] : [meal(20, "meal", "meal")] })), ["head"], true);
  expect(witnesses(source)).toEqual([]);
  const jobs = [...source.jobs];
  expect(intersectSharedIdentities(source, jobs)).toBeUndefined();
  expect(jobs).toEqual(source.jobs);
});

test("rejects distinct shared foods and retains no-food and independent-food witnesses", () => {
  const left = meal(20, "left-meal", "left");
  const right = meal(21, "right-meal", "right");
  const source = modelFor([
    { names: ["head"], slots: [[item(1, "head-a")]], foods: [left] },
    { names: ["head"], slots: [[item(1, "head-b")]], foods: [right] },
  ], ["head"], true);
  expect(witnesses(source)).toEqual([]);
  expect(intersectSharedIdentities(source, [...source.jobs])).toBeUndefined();

  const independent = { ...source, sharedFood: false };
  const independentProjection = intersectSharedIdentities(independent, [...independent.jobs]);
  expect(witnesses(independentProjection!)).toEqual(witnesses(independent));
  expect(independentProjection!.jobs.map(({ options }) => options.foods)).toEqual([[left], [right]]);

  const noFood = { ...source, jobs: source.jobs.map((job) => ({ ...job, options: { ...job.options, foods: [] } })) };
  const noFoodProjection = intersectSharedIdentities(noFood, [...noFood.jobs]);
  expect(witnesses(noFoodProjection!)).toEqual(witnesses(noFood));
  expect(noFoodProjection!.jobs.map(({ options }) => options.foods)).toEqual([[], []]);
});

test("retains ring symmetry when both positions keep the same physical identities", () => {
  const source = modelFor([0, 1].map((index) => ({
    names: ["ring", "ring2"],
    slots: [[ring(1, 0, `a-${index}`), ring(2, 0, `b-${index}`)],
      [ring(1, 1, `a2-${index}`), ring(2, 1, `b2-${index}`)]],
  })), ["ring", "ring2"], true, true);
  const original = witnesses(source);
  expect(original).toHaveLength(2);
  const projected = intersectSharedIdentities(source, [...source.jobs]);
  expect(projected!.canonicalSharedRingPair).toBe(true);
  expect(witnesses(projected!)).toEqual(original);
});

test("disables ring symmetry when equal-sized surviving identity sets differ by position", () => {
  const source = modelFor([0, 1].map((index) => ({
    names: ["ring", "ring2"],
    slots: [[ring(1, 0, `a-${index}`), ring(2, 0, `b-${index}`), ring(3, 0, `c-${index}`)],
      [ring(1, 1, `a2-${index}`), ring(2, 1, `b2-${index}`), ring(3, 1, `c2-${index}`)]],
  })), ["ring", "ring2"], false, true);
  const narrowed = { ...source, jobs: source.jobs.map((job) => ({ ...job,
    options: { ...job.options, slots: [job.options.slots[0]!.slice(0, 2),
      [job.options.slots[1]![0]!, job.options.slots[1]![2]!]] },
  })) };
  const original = witnesses(narrowed);
  expect(original).toHaveLength(3);
  const projected = intersectSharedIdentities(source, [...narrowed.jobs]);
  expect(projected!.canonicalSharedRingPair).toBe(false);
  expect(witnesses(projected!)).toEqual(original);
});
