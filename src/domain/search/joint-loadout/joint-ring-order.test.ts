import { expect, test } from "vitest";
import type { DamageCoefficients } from "../../types.ts";
import { equipmentIdentity } from "../equipment-identity.ts";
import { createDamageGcdVectorEvaluator, createIntegerDamageFactorEvaluator } from "../equipped-effects.ts";
import { buildLinearAttributeModel } from "../exact-mip/attribute-model.ts";
import { prepareJointIdentity } from "../exact-mip/joint-identity.ts";
import { assembleJointModel } from "../exact-mip/joint-model.ts";
import { prepareJointJobs } from "../exact-mip/joint-preparation.ts";
import { findBestJointFactorMip, findImprovingJointFactorMip } from "../exact-mip/joint-search.ts";
import type { JointSearchOptions } from "../exact-mip/joint-types.ts";
import { hasUniqueRingConflict } from "../exact-mip/ring-domain.ts";
import type { ExactMipResult } from "../exact-mip/types.ts";
import type { EquipInfo } from "../types.ts";
import { splitConflictingIdentity } from "./coefficient-search.ts";
import { contextFor, equip, resultFor } from "./fixtures.helper.test.ts";
import { compareRational, createExactScorer, factorsForResult, integerDamageProduct } from "./score.ts";
import type { JobContext, Rational } from "./types.ts";

type RingPools = readonly [first: readonly EquipInfo[], second: readonly EquipInfo[]];

function candidates(context: JobContext, slots: readonly (readonly EquipInfo[])[]) {
  const [weapon, first, second, ...otherSlots] = slots;
  const fixedItems = otherSlots.map((slot) => slot[0]!);
  return first!.flatMap((ring) => second!.flatMap((ring2) => {
    const selection = [weapon![0]!, ring, ring2, ...fixedItems];
    return hasUniqueRingConflict(selection) ? [] : [resultFor(context, selection)];
  }));
}

function fixture(
  pools: readonly RingPools[],
  commonSlots: readonly string[],
  identity: JointSearchOptions["equipmentIdentity"] = equipmentIdentity,
  coefficientsForJob = (index: number): DamageCoefficients | undefined => ({ critical: index === 0 ? 1.5 : 0, directHit: 1 }),
) {
  const contexts = pools.map(([first, second], index) => {
    const slots = [[equip(200 + index, [100, 3000, 400, 300, 200, 0, 0])],
      first.map((ring) => ({ ...ring, ringSlotIndex: 0 as const })),
      second.map((ring) => ({ ...ring, ringSlotIndex: 1 as const }))];
    const context = contextFor(slots, ["weapon", "ring", "ring2"], `job-${index}`);
    const damageCoefficients = coefficientsForJob(index);
    const { job, jobLevel, statIndexes, clanIndex } = context.job.options;
    context.factorEvaluator = createIntegerDamageFactorEvaluator(job, jobLevel, statIndexes, clanIndex, damageCoefficients);
    context.job.options = { ...context.job.options, objective: "damage", damageCoefficients,
      evaluationFunction: createDamageGcdVectorEvaluator(job, jobLevel, statIndexes, undefined, clanIndex, damageCoefficients) };
    const product = (result: ExactMipResult) => integerDamageProduct(factorsForResult(context, result));
    context.optimum = candidates(context, slots).reduce((best, next) => product(next) > product(best) ? next : best);
    context.optimumProduct = product(context.optimum);
    context.optimumGcd = factorsForResult(context, context.optimum).gcdCentiseconds;
    return context;
  });
  const model: JointSearchOptions = {
    jobs: contexts.map((context) => ({ ...context.job, baseline: factorsForResult(context, context.optimum) })),
    commonSlots, sharedFood: false, objective: "damage", equipmentIdentity: identity,
    foodIdentity: ({ key }) => key, maxSearchMs: 10_000,
  };
  return { model, contexts, score: createExactScorer(contexts, model.objective) };
}

function oracle(model: JointSearchOptions, contexts: readonly JobContext[], score: (results: ExactMipResult[]) => Rational) {
  const combinations = model.jobs.reduce<ExactMipResult[][]>((prefixes, job, index) =>
    prefixes.flatMap((prefix) => candidates(contexts[index]!, job.options.slots).map((result) => [...prefix, result])), [[]]);
  let best: { results: ExactMipResult[]; value: Rational } | undefined;
  for (const results of combinations) {
    const shared = model.commonSlots.every((name) => {
      const key = (index: number) => model.equipmentIdentity(results[index]!.selection[model.jobs[index]!.slotNames.indexOf(name)]!);
      return results.every((_, index) => key(index) === key(0));
    });
    if (!shared) continue;
    const value = score(results);
    if (best === undefined || compareRational(value, best.value) > 0) best = { results, value };
  }
  return best!;
}

async function prepare(model: JointSearchOptions, isCoefficientPartition = false) {
  const identity = prepareJointIdentity(model);
  const preparation = await prepareJointJobs(model, identity, () => false, isCoefficientPartition);
  expect(preparation).toBeDefined();
  return { ...preparation!, identity };
}

test("private ring symmetry uses marked positions and preserves the optimum with a shared slot", async () => {
  const a = equip(101, [0, 100], { isUnique: true });
  const b = equip(102, [0, 200], { isUnique: true });
  const body = equip(103, []);
  const { model, contexts, score } = fixture([[[a, b], [b, a]], [[a, b], [a, b]]], ["body"]);
  for (const job of model.jobs) {
    job.slotNames = ["weapon", "left", "right", "body"];
    job.options = { ...job.options, slots: [...job.options.slots, [body]] };
  }

  const preparation = await prepare(model);
  expect(preparation.preparedJobs[0]!.prepared.model.canonicalRingOrder).toMatchObject({
    firstSlotIndex: 1, secondSlotIndex: 2, firstRanks: [0, 1], secondRanks: [1, 0],
  });
  const result = await findBestJointFactorMip(model);
  expect(result).toBeDefined();
  expect(score(result!.results)).toEqual(oracle(model, contexts, score).value);
  for (const { selection } of result!.results) {
    expect(selection.slice(1, 3).map(({ itemId }) => itemId)).toEqual([101, 102]);
  }

  const sharedLeft = await prepare({ ...model, commonSlots: ["left"] });
  const disabled = await prepare({ ...model, strategies: { ringSymmetry: "off" } });
  for (const { prepared } of [...sharedLeft.preparedJobs, ...disabled.preparedJobs]) {
    expect(prepared.model.canonicalRingOrder).toBeUndefined();
  }
});

test.each([false, true])("a certified shared order implies the local order for all integral pairs (coefficient partition: %s)", async (partition) => {
  const rings = [101, 102, 103, 104].map((itemId) => equip(itemId, [0, itemId], { isUnique: true }));
  const withoutSecond = rings.filter(({ itemId }) => itemId !== 102);
  const assemble = async (damageCoefficients?: DamageCoefficients) => {
    const { model } = fixture([[withoutSecond, withoutSecond], [rings, rings]], ["ring", "ring2"],
      equipmentIdentity, () => damageCoefficients);
    model.canonicalSharedRingPair = true;
    const preparation = await prepare(model, partition);
    const assembled = assembleJointModel(model, preparation.preparedJobs, preparation.identity, preparation)!;
    return { preparation, assembled };
  };
  const { preparation, assembled } = await assemble();
  const explicit = await assemble({ critical: 1, directHit: 1 });
  expect(explicit.assembled.rows).toEqual(assembled.rows);
  const local = preparation.preparedJobs[0]!.prepared.model.canonicalRingOrder!;
  const shared = assembled.sharedCanonicalRingOrders[0]!;
  expect(local.firstRanks).toEqual([0, 1, 2]);
  expect(shared.firstRanks).toEqual([0, 2, 3]);
  expect(assembled.rows.some(({ name }) => name === "j0_canonical_ring_slot_order")).toBe(true);
  for (const [left, rank] of shared.firstRanks.entries()) {
    for (const [right, other] of shared.secondRanks.entries()) {
      expect(local.firstRanks[left]! <= local.secondRanks[right]!).toBe(rank <= other);
    }
  }
});

test.each([
  { name: "critical", partition: false, coefficients: { critical: 0.9, directHit: 1 } },
  { name: "direct hit", partition: true, coefficients: { critical: 1, directHit: 0.9 } },
])("a non-default $name coefficient removes every redundant local row and keeps the shared order", async ({ partition, coefficients }) => {
  const rings = [101, 102].map((itemId) => equip(itemId, [0, itemId], { isUnique: true }));
  const { model } = fixture([[rings, rings], [rings, rings]], ["ring", "ring2"],
    equipmentIdentity, (index) => index === 0 ? undefined : coefficients);
  model.canonicalSharedRingPair = true;
  const preparation = await prepare(model, partition);
  const assembled = assembleJointModel(model, preparation.preparedJobs, preparation.identity, preparation)!;
  expect(assembled.rows.filter(({ name }) => name.endsWith("canonical_shared_ring_pair"))).toHaveLength(model.jobs.length);
  expect(assembled.rows.some(({ name }) => name.endsWith("canonical_ring_slot_order"))).toBe(false);
  expect(preparation.preparedJobs.every(({ prepared }) => prepared.model.canonicalRingOrder === undefined)).toBe(true);
});

test("a coefficient complement keeps a shared ring that would require the private slot to swap", async () => {
  const a = equip(101, [0, 0, 1200], { isUnique: true });
  const b = equip(102, [0, 60], { isUnique: true });
  const c = equip(103, [0, 500], { isUnique: true });
  const d = equip(104, [0, 30], { isUnique: true });
  const shared = [a, b, c];
  const { model, contexts, score } = fixture([[shared, [b, c]], [shared, [d]], [shared, [d]]], ["ring"]);
  const independent = contexts.map(({ optimum }) => optimum);
  expect(independent.map(({ selection }) => selection[1]!.itemId)).toEqual([101, 103, 103]);
  const branches = splitConflictingIdentity(model, contexts, independent);
  expect(branches).toHaveLength(2);
  const [first, complement] = branches;
  expect(first!.jobs[0]!.options.slots[1]!.map(({ itemId }) => itemId)).toEqual([101]);
  expect(complement!.jobs[0]!.options.slots[1]!.map(({ itemId }) => itemId)).toEqual([102, 103]);

  const expected = oracle(model, contexts, score);
  const firstBound = oracle(first!, contexts, score);
  expect(compareRational(expected.value, firstBound.value)).toBe(1);
  expect(expected.results.map(({ selection }) => selection.slice(1).map(({ itemId }) => itemId)))
    .toEqual([[103, 102], [103, 104], [103, 104]]);

  const standalone = buildLinearAttributeModel(complement!.jobs[0]!.options)!;
  expect(standalone.canonicalRingOrder!.firstRanks[1]).toBeGreaterThan(standalone.canonicalRingOrder!.secondRanks[0]!);
  expect(standalone.rows.some(({ name }) => name === "canonical_ring_slot_order")).toBe(true);

  const ordinary = await findBestJointFactorMip(complement!);
  const coupledPartition = await findImprovingJointFactorMip(complement!, {
    improvementThreshold: firstBound.value,
    certifiedRatioUpperBounds: contexts.map(() => ({ numerator: 1n, denominator: 1n })),
  });
  for (const result of [ordinary, coupledPartition]) {
    expect(result).toBeDefined();
    expect(score(result!.results)).toEqual(expected.value);
    expect(result!.results[0]!.selection.slice(1).map(({ itemId }) => itemId)).toEqual([103, 102]);
  }
});

test.each(["between jobs", "against the joint order"] as const)("fully shared rings remain feasible with conflicting local order %s", async (conflict) => {
  const a = equip(101, [0, 100], { isUnique: true, variantKey: "a" });
  const b = equip(102, [0, 200], { isUnique: true, variantKey: "b" });
  const common = [a, b];
  const other = conflict === "between jobs" ? [{ ...a, variantKey: "b" }, { ...b, variantKey: "a" }] : common;
  const useJointOrder = conflict === "against the joint order";
  const { model, contexts, score } = fixture([[common, common], [other, other]], ["ring", "ring2"],
    (ring) => useJointOrder ? String(1000 - ring.itemId) : ring.variantKey ?? String(ring.itemId), () => undefined);
  model.canonicalSharedRingPair = useJointOrder;
  const expected = oracle(model, contexts, score);
  const result = await findBestJointFactorMip(model);
  expect(result).toBeDefined();
  expect(score(result!.results)).toEqual(expected.value);
  if (useJointOrder) {
    for (const { selection } of result!.results) {
      expect(selection.slice(1).map(({ itemId }) => itemId)).toEqual([102, 101]);
    }
  }
});
