import { expect, test, vi } from "vitest";
import type { Stat } from "../../types.ts";
import { createDamageGcdVectorEvaluator } from "../equipped-effects.ts";
import type { EquipInfo, FoodInfo } from "../types.ts";
import { completeFeasibleMipStart, sparseMipStart } from "./initial-solution.ts";
import { prepareExactMipModel } from "./model-preparation.ts";
import { improveBroadSingleGcdHint, improveReducedSingleGcdHint, improveSingleGcdHint } from "./single-gcd-hint.ts";
import type { ExactMipOptions } from "./types.ts";

const stats = ["PDMG", "STR", "DET", "TEN", "CRT", "DHT", "SKS"] as const satisfies readonly Stat[];
const attributeIds = [1, 2, 3, 4, 5, 6, 7];
const statIndexes = new Map<Stat, number>(stats.map((stat, index) => [stat, index]));
const plainFood: FoodInfo = { itemId: 101, itemLevel: 795, key: "plain", baseParams: [] };
const bonusFood: FoodInfo = {
  ...plainFood,
  key: "critical",
  baseParams: [{ baseParamId: 5, multiplier: 1.1, maxValue: 50, baseValue: 420 }],
};

function equipment(itemId: number, speed: number, crit: number): EquipInfo {
  return {
    itemId, itemLevel: 795, PDMG: 40, MDMG: 0, DLY: 0, key: String(itemId),
    baseParams: [40, 500, 0, 15, crit, 0, speed].map((value, index) => ({ baseParamId: attributeIds[index]!, value })),
  };
}

function fixture() {
  const first = [equipment(1, 2, 0), equipment(2, 2, 0), equipment(3, 6, 0)];
  const second = [equipment(4, 3, 120), equipment(5, 3, 120), equipment(6, 4, 120)];
  const options: ExactMipOptions = {
    job: "WAR", jobLevel: 100, clanIndex: 0, objective: "damage", attributeIds, statIndexes,
    speedAttributeId: 7,
    toughnessAttributeId: 4,
    constraints: { gcdChoices: [2.5], toughMin: 40 },
    gcdToSpeedRange: () => ({ min: 10, max: 10 }),
    evaluationFunction: createDamageGcdVectorEvaluator("WAR", 100, statIndexes),
    slots: first.map((candidate, index) => [candidate, second[index]!]),
    foods: [plainFood, bonusFood],
  };
  return { options, first, second };
}

async function prepare(options: ExactMipOptions, selection: EquipInfo[]) {
  const prepared = (await prepareExactMipModel(options))!;
  const hint = sparseMipStart(options.slots, options.foods, prepared.model.slotVariables,
    prepared.model.foodVariables, selection, plainFood)!;
  const start = { selection, food: plainFood, hint };
  return { prepared, start };
}

const active = () => {};

test("each food explores the same broad seed and returns original choices for full validation", async () => {
  const { options } = fixture();
  const original = [equipment(1, 4, 0), equipment(2, 3, 0), equipment(3, 3, 0)];
  const raiseMain = (candidate: EquipInfo, value = 600) => {
    candidate.baseParams[1]!.value = value;
    return candidate;
  };
  const plainPair = [raiseMain(equipment(4, 6, 200)), raiseMain(equipment(5, 1, 350))];
  const targetPair = [raiseMain(equipment(6, 4, 800)), raiseMain(equipment(7, 1, 300))];
  const skipped = raiseMain(equipment(8, 4, 4_000), 400);
  const speedFood: FoodInfo = {
    ...bonusFood,
    baseParams: [...bonusFood.baseParams, { baseParamId: 7, multiplier: 1.2, maxValue: 1 }],
  };
  options.slots = [[original[0]!, plainPair[0]!], [original[1]!, plainPair[1]!, skipped, targetPair[0]!],
    [original[2]!, targetPair[1]!]];
  options.foods = [plainFood, speedFood];
  const { prepared, start } = await prepare(options, original);
  // The plain-food pair improves first, but changing any two slots from it
  // cannot satisfy the speed food's window. The other branch needs the seed.
  const improved = improveBroadSingleGcdHint(options, prepared, start, active);
  expect(improved.selection).toEqual([original[0], ...targetPair]);
  expect(improved.food).toBe(speedFood);
  expect(improved.hint.get(prepared.model.slotVariables[1]![3]!)).toBe(1);
  expect(improved.hint.get(prepared.model.foodVariables[1]!)).toBe(1);
  expect(options.slots[1]).toContain(skipped);
  expect(start.selection).toEqual(original);
  const complete = completeFeasibleMipStart(options, prepared.model, prepared.groups, prepared.factorEvaluator, improved, {
    main: prepared.mainAttribute, det: prepared.detAttribute, ten: prepared.tenAttribute,
    crt: prepared.crtAttribute, dht: prepared.dhtAttribute, gcd: prepared.speedAttribute,
  });
  expect(complete).not.toBe(improved.hint);
  expect(complete.size).toBe(prepared.model.bounds.length);
  expect(improveBroadSingleGcdHint(options, prepared, improved, active)).toBe(improved);
});

test("the broad shortlist refuses a strictly improving pair of duplicate unique rings", async () => {
  const { options } = fixture();
  const ring = (ringSlotIndex: 0 | 1, id: number, speed: number, crit: number) =>
    ({ ...equipment(id, speed, crit), ringSlotIndex, isUnique: true });
  const selection = [ring(0, 1, 4, 0), ring(1, 2, 6, 0)];
  options.slots = [[selection[0]!, ring(0, 99, 7, 400)], [selection[1]!, ring(1, 99, 3, 400)]];
  options.foods = [plainFood];
  const { prepared, start } = await prepare(options, selection);
  expect(improveBroadSingleGcdHint(options, prepared, start, active)).toBe(start);
});

test("counts the shortlisted pairs for every food before searching without a local time check", async () => {
  const { options, first } = fixture();
  const selection = [first[0]!, first[2]!];
  options.slots = selection.map(candidate => Array<EquipInfo>(2_300).fill(candidate));
  const { prepared, start } = await prepare(options, selection);
  const clock = vi.spyOn(performance, "now").mockImplementation(() => { throw new Error("unexpected clock"); });
  let checkpoints = 0;
  try {
    expect(improveBroadSingleGcdHint(options, prepared, start, () => { checkpoints++; })).toBe(start);
    // 5,290,000 pairs fit for a single food. The two-food domain exceeds
    // the cap and only the shortlist scans should check caller cancellation.
    expect(checkpoints).toBe(2 * Math.ceil(2_300 / 256));
  } finally {
    clock.mockRestore();
  }
});

test("the broad hint conservatively keeps the seed when a shortlist coordinate cannot be verified", async () => {
  const { options, first } = fixture();
  const { prepared, start } = await prepare(options, first);
  prepared.model.fixedEquipmentAttributes[0]![0]![prepared.mainAttribute] = Number.NaN;
  expect(improveBroadSingleGcdHint(options, prepared, start, active)).toBe(start);
});

test("three retained slots can improve a seed that has no admissible single or pair exchange", async () => {
  const { options, first, second } = fixture();
  const { prepared, start } = await prepare(options, first);
  const masks = { slotMasks: options.slots.map(() => Uint8Array.of(1, 1)), foodMask: Uint8Array.of(1, 0) };
  const pairOptions = { ...options, foods: [plainFood] };
  const pair = await prepare(pairOptions, first);
  expect(improveSingleGcdHint(pairOptions, pair.prepared, pair.start, active)).toBe(pair.start);
  const triple = improveReducedSingleGcdHint(options, prepared, start, masks, active);
  expect(triple.selection).toEqual(second);
  expect(triple.food).toBe(plainFood);
  expect(triple.hint).not.toBe(start.hint);
  const complete = completeFeasibleMipStart(options, prepared.model, prepared.groups, prepared.factorEvaluator, triple, {
    main: prepared.mainAttribute, det: prepared.detAttribute, ten: prepared.tenAttribute,
    crt: prepared.crtAttribute, dht: prepared.dhtAttribute, gcd: prepared.speedAttribute,
  });
  expect(complete).not.toBe(triple.hint);
  expect(complete.size).toBe(prepared.model.bounds.length);
  expect(improveReducedSingleGcdHint(options, prepared, triple, masks, active)).toBe(triple);
});

test("each retained food can be tried when the input seed fails its speed interval", async () => {
  const { options, first, second } = fixture();
  second[2]!.baseParams[6]!.value = 3;
  const speedFood: FoodInfo = {
    ...bonusFood,
    baseParams: [...bonusFood.baseParams, { baseParamId: 7, multiplier: 1.2, maxValue: 1 }],
  };
  options.foods = [plainFood, speedFood];
  const { prepared, start } = await prepare(options, first);
  const masks = { slotMasks: options.slots.map(() => Uint8Array.of(1, 1)), foodMask: Uint8Array.of(1, 1) };
  const triple = improveReducedSingleGcdHint(options, prepared, start, masks, active);
  expect(triple.selection).toEqual(second);
  expect(triple.food).toBe(speedFood);
});

test("three simultaneous exchanges respect unique item identity across rings", async () => {
  const { options, first, second } = fixture();
  for (const index of [0, 1] as const) {
    first[index]!.ringSlotIndex = index;
    first[index]!.isUnique = true;
    second[index]!.ringSlotIndex = index;
    second[index]!.isUnique = true;
    second[index]!.itemId = 99;
  }
  options.foods = [plainFood];
  const { prepared, start } = await prepare(options, first);
  const masks = { slotMasks: options.slots.map(() => Uint8Array.of(1, 1)), foodMask: Uint8Array.of(1) };
  expect(improveReducedSingleGcdHint(options, prepared, start, masks, active)).toBe(start);
});

test("reconstructs the original canonical ring order after a three-slot exchange", async () => {
  const { options, first, second } = fixture();
  const variants = [second[1]!, second[0]!, first[0]!, first[1]!];
  const rings = ([0, 1] as const).map(ringSlotIndex => variants.map(gear => ({
    ...gear, ringSlotIndex, isUnique: true,
  })));
  options.foods = [plainFood];
  options.slots = [rings[0]!, rings[1]!, [first[2]!, second[2]!]];
  const { prepared, start } = await prepare(options, [rings[0]![2]!, rings[1]![3]!, first[2]!]);
  const masks = { slotMasks: options.slots.map(slot => new Uint8Array(slot.length).fill(1)), foodMask: Uint8Array.of(1) };
  expect(prepared.model.canonicalRingOrder).toBeDefined();
  const result = improveReducedSingleGcdHint(options, prepared, start, masks, active);
  expect(result.selection).toEqual([rings[0]![1]!, rings[1]![0]!, second[2]!]);
});

test("falls back if masks exclude seed identities or omit an improving choice", async () => {
  const { options, first } = fixture();
  const { prepared, start } = await prepare(options, first);
  for (const flags of [Uint8Array.of(0, 1), Uint8Array.of(1, 0), Uint8Array.of(1)]) {
    const slotMasks = [flags, Uint8Array.of(1, 1), Uint8Array.of(1, 1)];
    expect(improveReducedSingleGcdHint(options, prepared, start, { slotMasks, foodMask: Uint8Array.of(1, 0) }, active)).toBe(start);
  }
});

type PreparedFixture = Awaited<ReturnType<typeof prepare>> & { options: ExactMipOptions };

test.each<[string, (input: PreparedFixture) => void]>([
  ["no fixed GCD interval", ({ prepared }) => { prepared.model.gcdChoiceRanges.length = 0; }],
  ["an unsupported factor", ({ prepared }) => { prepared.groups[0]!.name = "unknown"; }],
  ["an incomplete factor set", ({ prepared }) => { prepared.groups.pop(); }],
  ["a food outside the model", ({ start }) => { start.food = { ...plainFood }; }],
  ["an oversized lookup", ({ prepared }) => { prepared.model.rawMaximums[0] = 500_000; }],
  ["a seed with the wrong speed", ({ options, start }) => { start.selection[0] = options.slots[0]![1]!; }],
])("retains the original hint for %s", async (_, modify) => {
  const { options, first } = fixture();
  const state = await prepare(options, first);
  modify({ options, ...state });
  const masks = { slotMasks: options.slots.map(() => Uint8Array.of(1, 1)), foodMask: Uint8Array.of(1, 1) };
  expect(improveReducedSingleGcdHint(options, state.prepared, state.start, masks, active)).toBe(state.start);
});

test("counts every retained food in the deterministic triple work limit", async () => {
  const { options, first } = fixture();
  options.slots = first.map(candidate => Array<EquipInfo>(450).fill(candidate));
  const { prepared, start } = await prepare(options, first);
  const masks = {
    slotMasks: options.slots.map(slot => new Uint8Array(slot.length).fill(1)),
    foodMask: Uint8Array.of(1, 1),
  };
  let visited = 0;
  expect(improveReducedSingleGcdHint(options, prepared, start, masks, () => { visited++; })).toBe(start);
  expect(visited).toBe(0);
});

test("propagates cancellation within a retained three-slot neighborhood", async () => {
  const { options, first } = fixture();
  const { prepared, start } = await prepare(options, first);
  const masks = { slotMasks: options.slots.map(() => Uint8Array.of(1, 1)), foodMask: Uint8Array.of(1, 1) };
  const cancelled = new Error("cancelled in triple search");
  let checkpoints = 0;
  expect(() => improveReducedSingleGcdHint(options, prepared, start, masks, () => {
    if (++checkpoints === 9) throw cancelled;
  })).toThrow(cancelled);
});
