import { expect, test } from "vitest";
import { equipmentIdentity } from "../equipment-identity.ts";
import { buildLinearAttributeModel } from "../exact-mip/attribute-model.ts";
import type { JointSearchOptions } from "../exact-mip/joint-types.ts";
import { hasUniqueRingConflict, type JointMipJob } from "../exact-mip/ring-domain.ts";
import type { ExactMipResult } from "../exact-mip/types.ts";
import type { EquipInfo } from "../types.ts";
import { applyFood, buildRawAttributes } from "./attributes.ts";
import { splitConflictingIdentity } from "./coefficient-search.ts";
import { contextFor, equip, food, resultFor } from "./fixtures.helper.test.ts";
import { compareRational, createExactScorer, factorsForResult, integerDamageProduct } from "./score.ts";
import type { JobContext } from "./types.ts";

type RingSlot = "ring" | "ring2";

const [a, b, c, d] = [701, 702, 703, 704] as const;
const ringStats = [
  [a, [0, 200, 100, 0, 0, 30], true],
  [b, [0, 180, 0, 200, 0, 50], false],
  [c, [0, 190, 0, 0, 220, 80], true],
  [d, [0, 170, 120, 100, 0, 120], false],
] as const;

function ringCandidates(job: JointMipJob, slot: RingSlot) {
  return job.options.slots[job.slotNames.indexOf(slot)]!;
}

function fixture(
  splitSlot: RingSlot = "ring",
  identity: JointSearchOptions["equipmentIdentity"] = equipmentIdentity,
) {
  const otherSlot: RingSlot = splitSlot === "ring" ? "ring2" : "ring";
  const layouts = [["weapon", "ring", "ring2"], ["ring2", "weapon", "ring"], ["ring", "ring2", "weapon"]] as const;
  const sharedFood = food(750, 6, 1.1, 15);
  const independent: ExactMipResult[] = [];
  const contexts = layouts.map((names, job) => {
    const slots = names.map((name) => {
      if (name === "weapon") return [equip(720 + job, [100 + job, 3000, 400, 300, 200, job])];
      const candidates = ringStats.map(([itemId, attributes, isUnique]) => equip(itemId, attributes, {
        ringSlotIndex: name === "ring" ? 0 : 1, isUnique, key: `${job}:${name}:${itemId}`,
      }));
      return name === "ring2" ? candidates.reverse() : candidates;
    });
    const context = contextFor(slots, names, `job-${job}`);
    context.job.options = { ...context.job.options, foods: [sharedFood], constraints: { speedMin: 70, speedMax: 220 } };
    const selection = names.map((name, slot) => name === "weapon" ? slots[slot]![0]! : slots[slot]!
      .find(({ itemId }) => itemId === (name === splitSlot ? (job === 0 ? a : b) : c))!);
    const result = resultFor(context, selection, sharedFood);
    const factors = factorsForResult(context, result);
    context.optimum = result;
    context.optimumProduct = integerDamageProduct(factors);
    context.optimumGcd = factors.gcdCentiseconds;
    independent.push(result);
    return context;
  });
  const model: JointSearchOptions = {
    jobs: contexts.map((context) => ({ ...context.job, baseline: factorsForResult(context, context.optimum) })),
    commonSlots: [splitSlot, otherSlot], sharedFood: true, objective: "dps",
    canonicalSharedRingPair: true, equipmentIdentity: identity, foodIdentity: ({ key }) => key,
  };
  return { model, contexts, independent, splitSlot, otherSlot };
}

function enumerate(model: JointSearchOptions, contexts: JobContext[], respectOrder = true) {
  const models = model.jobs.map(({ options }) => buildLinearAttributeModel(options, { allowLocalRingOrder: false })!);
  const score = createExactScorer(contexts, model.objective);
  const firstJob = model.jobs[0]!;
  return ringCandidates(firstJob, "ring").flatMap((first) => ringCandidates(firstJob, "ring2").flatMap((second) => {
    const firstKey = model.equipmentIdentity(first);
    const secondKey = model.equipmentIdentity(second);
    if (respectOrder && model.canonicalSharedRingPair && firstKey > secondKey) return [];
    const results = model.jobs.map((job, index) => {
      const selection = job.slotNames.map((name, position) => name === "weapon" ? job.options.slots[position]![0] :
        job.options.slots[position]!.find((item) => model.equipmentIdentity(item) === (name === "ring" ? firstKey : secondKey)));
      if (!selection.every((item): item is EquipInfo => item !== undefined) || hasUniqueRingConflict(selection)) return;
      const linear = models[index]!;
      const context = contexts[index]!;
      const selectedFood = job.options.foods[0]!;
      const final = applyFood(buildRawAttributes(context, selection), selectedFood, context.attributeIndexes);
      const speed = linear.idToIndex.get(job.options.speedAttributeId!)!;
      const { min, max } = linear.ranges.get(speed)!;
      if (final[speed]! < min! || final[speed]! > max!) return;
      return resultFor(context, selection, selectedFood);
    });
    if (!results.every((result): result is ExactMipResult => result !== undefined)) return [];
    return [{ pair: [first.itemId, second.itemId], results, score: score(results) }];
  }));
}

function expectOrdinarySplit({ model, contexts, independent, splitSlot, otherSlot }: ReturnType<typeof fixture>) {
  const branches = splitConflictingIdentity(model, contexts, independent);
  expect(branches).toHaveLength(2);
  for (const branch of branches) {
    expect(branch.canonicalSharedRingPair).toBe(false);
    for (const [index, job] of branch.jobs.entries()) {
      expect(ringCandidates(job, otherSlot)).toBe(ringCandidates(model.jobs[index]!, otherSlot));
    }
  }
  const ids = branches.map((branch) => ringCandidates(branch.jobs[0]!, splitSlot).map(({ itemId }) => itemId).sort());
  expect(ids).toEqual([[a], [b, c, d]]);
  return branches;
}

test.each([
  { slot: "ring", identity: equipmentIdentity, canonical: true },
  { slot: "ring2", identity: ({ itemId }: EquipInfo) => String(itemId), canonical: true },
  { slot: "ring", identity: ({ itemId }: EquipInfo) => String(999 - itemId), canonical: false },
] as const)("swapping the shared slots for three jobs preserves all $slot scores (joint order: $canonical)", ({ slot, identity, canonical }) => {
  const { model, contexts, independent, otherSlot } = fixture(slot, identity);
  model.canonicalSharedRingPair = canonical;
  const branches = splitConflictingIdentity(model, contexts, independent);
  expect(branches).toHaveLength(2);
  const [first, complement] = branches;
  expect(first!.canonicalSharedRingPair).toBe(false);
  expect(complement!.canonicalSharedRingPair).toBe(canonical);
  for (const [index, job] of first!.jobs.entries()) {
    expect(ringCandidates(job, slot).map(({ itemId }) => itemId)).toEqual([a]);
    expect(ringCandidates(job, otherSlot)).toBe(ringCandidates(model.jobs[index]!, otherSlot));
  }
  for (const job of complement!.jobs) {
    for (const name of [slot, otherSlot] as const) {
      expect(ringCandidates(job, name).map(({ itemId }) => itemId).sort()).toEqual([b, c, d]);
    }
  }

  const full = enumerate(model, contexts, false);
  const narrowed = branches.flatMap((branch) => enumerate(branch, contexts));
  const signature = ({ pair, score }: typeof full[number]) => `${[...pair].sort().join(",")}:${score.numerator}/${score.denominator}`;
  expect(new Set(narrowed.map(signature))).toEqual(new Set(full.map(signature)));
  expect(narrowed.some(({ pair: [first, second] }) => first === b && second === b)).toBe(true);
  expect(full.some(({ pair: [first, second] }) => (first === a && second === a) || (first === d && second === d))).toBe(false);
  const removed = slot === "ring" ? [b, a] : [a, b];
  const swapped = [removed[1], removed[0]];
  expect(narrowed.map(({ pair }) => pair)).not.toContainEqual(removed);
  const original = full.find(({ pair }) => pair.every((itemId, index) => itemId === removed[index]))!;
  const replacement = narrowed.find(({ pair }) => pair.every((itemId, index) => itemId === swapped[index]))!;
  for (const [index, context] of contexts.entries()) {
    expect(buildRawAttributes(context, replacement.results[index]!.selection))
      .toEqual(buildRawAttributes(context, original.results[index]!.selection));
  }
  expect(replacement.score).toEqual(original.score);
});

test("a locked opposite slot can require an orientation that only the ordinary complement covers", () => {
  const f = fixture();
  f.model.canonicalSharedRingPair = false;
  const locked = f.model.jobs[2]!;
  const lockedPosition = locked.slotNames.indexOf(f.otherSlot);
  const allowed = ringCandidates(locked, f.otherSlot).find(({ itemId }) => itemId === a)!;
  locked.options = { ...locked.options, slots: locked.options.slots.map((slot, index) => index === lockedPosition ? [allowed] : slot) };
  const selection = f.independent[2]!.selection.map((item, index) => index === lockedPosition ? allowed : item);
  f.independent[2] = resultFor(f.contexts[2]!, selection, locked.options.foods[0]);
  const [, complement] = expectOrdinarySplit(f);
  expect(enumerate(complement!, f.contexts).map(({ pair }) => pair)).toContainEqual([b, a]);
});

const exposedKey = ({ key }: EquipInfo) => key.split(":").at(-1)!;

test("trimming the ordinary complement would lose the optimum when identical source keys have different attributes", () => {
  const f = fixture("ring", exposedKey);
  for (const job of f.model.jobs) {
    const opposite = ringCandidates(job, f.otherSlot).find(({ itemId }) => itemId === a)!;
    opposite.baseParams = [...opposite.baseParams, { baseParamId: 2, value: 2500 }];
  }
  const branches = expectOrdinarySplit(f);
  const original = enumerate(f.model, f.contexts, false).sort((left, right) => compareRational(right.score, left.score));
  const feasible = branches.flatMap((branch) => enumerate(branch, f.contexts))
    .sort((left, right) => compareRational(right.score, left.score));
  const bestAfterTrim = feasible.find(({ pair }) => pair[1] !== a)!;
  expect(feasible[0]!.pair[1]).toBe(a);
  expect(feasible[0]!.score).toEqual(original[0]!.score);
  expect(compareRational(feasible[0]!.score, bestAfterTrim.score)).toBe(1);
});

const mutations: [string, (item: EquipInfo) => void][] = [
  ["its unique flag", (item) => { item.isUnique = !item.isUnique; }],
  ["its physical item ID", (item) => { item.itemId += 1000; }],
  ["its ring slot marker", (item) => { item.ringSlotIndex = 0; }],
  ["an allocation result", (item) => { item.resistanceAllocation = [{ stat: "CRT", baseParamId: 3, value: 1 }]; }],
  ["a dynamic allocation", (item) => { item.resistanceWeaponAdjust = { stats: ["CRT"], maxTotalStats: 1, maxEachStat: 1 }; }],
  ["an equipment pair", (item) => { Object.assign(item, { ringEquips: [equip(11), equip(12)] }); }],
  ["a duplicate source key", (item) => { item.key = String(c); }],
];

test.each(mutations)("matching source keys cannot hide %s in the opposite slot", (_, mutate) => {
  const f = fixture("ring", exposedKey);
  mutate(ringCandidates(f.model.jobs[2]!, f.otherSlot).find(({ itemId }) => itemId === d)!);
  expectOrdinarySplit(f);
});

test("a bijection of source keys must pair the same physical items across slots", () => {
  const f = fixture("ring", (item) => item.ringSlotIndex !== 1 ? exposedKey(item) :
    item.itemId === b ? String(c) : item.itemId === c ? String(b) : exposedKey(item));
  expectOrdinarySplit(f);
});

test("distinct source keys for the same physical ring do not certify a one-to-one match", () => {
  const f = fixture("ring", exposedKey);
  for (const slot of [f.splitSlot, f.otherSlot]) {
    const candidates = ringCandidates(f.model.jobs[2]!, slot);
    const original = candidates.find(({ itemId }) => itemId === c)!;
    const alias = candidates.find(({ itemId }) => itemId === d)!;
    Object.assign(alias, { ...original, key: alias.key });
  }
  expectOrdinarySplit(f);
});

test.each([true, false])("a one-to-one match cannot use conflicting canonical orders (inherited: %s)", (canonical) => {
  const f = fixture("ring", (item) => {
    if (canonical) return String(999 - item.itemId);
    if (!item.key.startsWith("1:")) return exposedKey(item);
    return item.itemId === b ? String(c) : item.itemId === c ? String(b) : exposedKey(item);
  });
  f.model.canonicalSharedRingPair = canonical;
  expectOrdinarySplit(f);
});

test.each(["private other slot", "disabled strategy"])("keeps both orientations with a %s", (condition) => {
  const f = fixture();
  if (condition === "private other slot") f.model.commonSlots = [f.splitSlot];
  else f.model.strategies = { ringSymmetry: "off" };
  expectOrdinarySplit(f);
});

test.each(["a projected slot", "a custom attribute extractor"])("leaves the coupled model intact with %s", (condition) => {
  const f = fixture();
  if (condition === "a projected slot") {
    f.model.commonSlotProjections = [{ commonSlot: "ring", slotName: "pair", ringIndex: 0 }];
  } else {
    f.model.jobs[2]!.options = { ...f.model.jobs[2]!.options, equipmentAttributeExtractor: (item) => item.baseParams };
  }
  expect(splitConflictingIdentity(f.model, f.contexts, f.independent)).toEqual([]);
});
