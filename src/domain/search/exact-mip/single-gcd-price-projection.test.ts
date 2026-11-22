import { afterEach, expect, test, vi } from "vitest";
import { roundedLog } from "../core/exact-arithmetic.ts";
import * as solver from "../core/highs-solver.ts";
import type { EquipInfo, FoodInfo } from "../types.ts";
import { buildLinearAttributeModel } from "./attribute-model.ts";
import { getAttributeVector } from "./attributes.ts";
import { projectSingleGcdPrices } from "./single-gcd-price-projection.ts";
import { fixedFoodProofDomain } from "./single-gcd-signature-bound.ts";
import type { ExactMipOptions, FactorGroup } from "./types.ts";

test("the installed HiGHS supplies continuous prices in the requested column order", async () => {
  const model = [
    "Minimize", " obj: x + y", "Subject To", " min_x: x >= 2", " min_y: y >= 3", "End",
  ].join("\n");
  expect(await solver.linearPriceProposal(model, ["y", "x"])).toEqual([3, 2]);
  const infeasible = model.replace("End", " max_x: x <= 1\nEnd");
  expect(await solver.linearPriceProposal(infeasible, ["x"])).toBeUndefined();
});

const attributes = [11, 12, 13, 14, 15, 16, 17];
const names = ["weapon", "main", "det", "ten", "crt", "dht", "gcd"];
const scale = 1_000_000_000;
const checkActive = () => {};
const gear = (itemId: number, values: number[]): EquipInfo => ({
  itemId, itemLevel: 700, PDMG: 0, MDMG: 0, DLY: 0, key: String(itemId),
  baseParams: values.map((value, axis) => ({ baseParamId: attributes[axis]!, value })),
});
const food = (itemId: number, baseParams: FoodInfo["baseParams"] = []): FoodInfo =>
  ({ itemId, itemLevel: 700, key: String(itemId), baseParams });

function linearGroup(name: string, count: number, score: (x: number) => number): FactorGroup {
  return { name, classes: Array.from({ length: count }, (_, x) =>
    ({ min: x, max: x, variable: `${name}_${x}`, value: x + 1, q: score(x) })) };
}

function fixture(slots: EquipInfo[][], foods: FoodInfo[], speed = 4) {
  const options: ExactMipOptions = {
    job: "PLD", jobLevel: 100, clanIndex: 0, objective: "dps", attributeIds: attributes,
    statIndexes: new Map([["DET", 2], ["CRT", 4], ["DHT", 5], ["SKS", 6]]),
    slots, foods, speedAttributeId: 17, gcdToSpeedRange: () => ({ min: speed, max: speed }),
    constraints: { gcdChoices: [2.49] }, evaluationFunction: () => undefined,
  };
  const prepared = {
    model: buildLinearAttributeModel(options)!,
    weaponAttribute: 0, mainAttribute: 1, detAttribute: 2, tenAttribute: 3, crtAttribute: 4,
    dhtAttribute: 5 as number | undefined, speedAttribute: 6,
    groups: names.map((name): FactorGroup => ({
      name, classes: [name === "gcd" ? { min: speed, max: speed, value: 249, variable: "gcd_249", q: 0 }
        : { min: 0, max: 20, value: 1, variable: `${name}_0`, q: 0 }],
    })),
  };
  return { options, prepared };
}

function variableFixture() {
  const slots = [Array.from({ length: 8 }, (_, i) => gear(i + 1, [i + 1, 0, 0, 0, 0, 0, i + 1]))];
  const foods = [food(9), food(10, [{ baseParamId: 17, multiplier: 1.5, maxValue: 1, baseValue: 1 }])];
  const { options, prepared } = fixture(slots, foods);
  options.constraints = { gcdChoices: [2.46, 2.55, 2.49, 2.53], speedMin: 2, speedMax: 7 };
  options.gcdToSpeedRange = gcd => gcd === 2.49 ? { min: 1, max: 2 }
    : gcd === 2.46 ? { min: 6, max: 8 } : undefined;
  prepared.model = buildLinearAttributeModel(options)!;
  const gcd = (min: number, max: number, value: number) => ({
    variable: `gcd_${value}`, min, max, value, q: -roundedLog(value),
  });
  prepared.groups[6]!.classes = [gcd(1, 2, 249), gcd(3, 5, 248), gcd(6, 8, 246)];
  return { options, prepared };
}

afterEach(() => { vi.restoreAllMocks(); });

test("retains every qualifying tuple across foods, critical partitions and variable allocations", async () => {
  const adjustable: EquipInfo = {
    ...gear(1, [1, 0, 0, 0, 2, 0, 2]),
    resistanceWeaponAdjust: { stats: ["DET", "CRT", "DHT", "SKS"], maxEachStat: 3, maxTotalStats: 3 },
  };
  const first = [adjustable, gear(2, [1, 0, 2, 0, 1, 0, 2]), gear(3, [1, 0, 0, 0, 4, 0, 3])];
  const second = [gear(4, [0, 0, 0, 1, 0, 0, 1]), gear(5, [0, 0, 1, 1, 1, 0, 0])];
  const foods = [
    food(6),
    food(7, [{ baseParamId: 15, multiplier: 1.5, maxValue: 2, baseValue: 1 }]),
    food(8, [{ baseParamId: 17, multiplier: 1.4, maxValue: 1, baseValue: 1 }]),
  ];
  const { options, prepared } = fixture([first, second], foods);
  prepared.groups[2] = linearGroup("det", 6, x => -x * scale);
  prepared.groups[4] = linearGroup("crt", 9, x => (x * x + x) * scale);
  prepared.dhtAttribute = undefined;
  prepared.groups.reverse();
  const variants: { firstIndex: number; candidate: EquipInfo }[] = first.slice(1).map((candidate, i) =>
    ({ firstIndex: i + 1, candidate }));
  for (let det = 0; det <= 3; det++) {
    for (let crt = 0; crt <= 3 - det; crt++) {
      for (let dht = 0; dht <= 3 - det - crt; dht++) {
        for (let speed = 0; speed <= 3 - det - crt - dht; speed++) {
          const resistanceAllocation = [
            { stat: "DET" as const, baseParamId: 13, value: det },
            { stat: "CRT" as const, baseParamId: 15, value: crt },
            { stat: "DHT" as const, baseParamId: 16, value: dht },
            { stat: "SKS" as const, baseParamId: 17, value: speed },
          ].filter(({ value }) => value > 0);
          variants.push({ firstIndex: 0, candidate: { ...adjustable, resistanceAllocation } });
        }
      }
    }
  }
  const feasible = variants.flatMap(({ firstIndex, candidate }) => second.flatMap((accessory, lastIndex) =>
    foods.flatMap((meal, foodIndex) => {
      const values = getAttributeVector([candidate, accessory], meal, attributes, undefined, options.statIndexes);
      if (values[6] !== 4) return [];
      const classes = prepared.groups.map(group => {
        const value = group.name === "dht" ? 0 : values[names.indexOf(group.name)]!;
        return group.classes.find(entry => entry.min <= value && value <= entry.max)!;
      });
      return [{ picks: [firstIndex, lastIndex], foodIndex, classes, score: classes.reduce((sum, c) => sum + c.q, 0) }];
    })));
  expect(feasible.length).toBeGreaterThan(10);
  const optimum = Math.max(...feasible.map(({ score }) => score));
  expect(feasible.some(({ score, picks }) => score === optimum && picks[0] === 0)).toBe(true);
  for (const cutoff of [optimum - 24 * scale, optimum - 7, optimum]) {
    const projection = await projectSingleGcdPrices(options, prepared, cutoff, checkActive);
    expect(projection?.groups.map(group => group.name)).toEqual(prepared.groups.map(group => group.name));
    for (const { picks, foodIndex, classes, score } of feasible) {
      if (score < cutoff) continue;
      picks.forEach((pick, slot) => expect(projection!.slotMasks[slot]![pick]).toBe(1));
      expect(projection!.foodMask[foodIndex]).toBe(1);
      classes.forEach((entry, axis) => expect(projection!.groups[axis]!.classes).toContain(entry));
    }
  }
});

test("uses the selected weapon's verified total allocation row and falls back to separate upper bounds", async () => {
  const adjustable: EquipInfo = {
    ...gear(1, [1, 0, 0, 0, 0, 0, 4]),
    resistanceWeaponAdjust: { stats: ["DET", "CRT"], maxEachStat: 3, maxTotalStats: 3 },
  };
  const ordinary = gear(2, [1, 0, 2, 0, 2, 0, 4]);
  const { options, prepared } = fixture([[adjustable, ordinary]], []);
  prepared.groups[2] = linearGroup("det", 4, x => x * scale);
  prepared.groups[4] = linearGroup("crt", 4, x => x * scale);
  const cutoff = 4 * scale;
  vi.spyOn(solver, "linearPriceProposal").mockResolvedValue([0, 0, 1, 0, 1, 0, 0]);
  const projected = await projectSingleGcdPrices(options, prepared, cutoff, checkActive);
  expect(projected?.slotMasks).toEqual([Uint8Array.of(0, 1)]);
  expect(projected?.foodMask).toEqual(new Uint8Array());
  prepared.model.rows = prepared.model.rows.filter(row => row.name !== "rw_total_0_0");
  const box = await projectSingleGcdPrices(options, prepared, cutoff, checkActive);
  expect(box?.slotMasks).toEqual([Uint8Array.of(1, 1)]);
});

test("removes adjustable choices outside the retained raw primary intervals and keeps a joint boundary", async () => {
  const adjustable = (id: number, weapon: number, main: number): EquipInfo => ({
    ...gear(id, [weapon, main, 0, 0, 0, 0, 4]),
    resistanceWeaponAdjust: { stats: ["DET"], maxEachStat: 3, maxTotalStats: 3 },
  });
  const slots = [
    [adjustable(1, 4, 8), adjustable(2, 7, 8), adjustable(3, 11, 8), adjustable(4, 9, 3),
      gear(5, [9, 9, 0, 0, 0, 0, 4]), gear(6, [4, 8, 0, 0, 0, 0, 4])],
    [gear(7, [0, 0, 0, 0, 0, 0, 0]), gear(8, [2, 1, 0, 0, 0, 0, 0])],
  ];
  const boost = food(10, [11, 12].map(baseParamId => ({ baseParamId, multiplier: 1.5, maxValue: 1 })));
  const { options, prepared } = fixture(slots, [food(9), boost]);
  for (const axis of [0, 1]) {
    const group = prepared.groups[axis]!;
    group.classes = [{ ...group.classes[0]!, min: 10, max: 10 }];
  }
  prepared.groups.reverse();
  const proposal = vi.spyOn(solver, "linearPriceProposal").mockResolvedValue(new Array(7).fill(0));
  const projected = await projectSingleGcdPrices(options, prepared, 0, checkActive);
  expect(projected?.slotMasks).toEqual([Uint8Array.of(0, 1, 0, 0, 1, 1), Uint8Array.of(1, 1)]);
  expect(projected?.foodMask).toEqual(Uint8Array.of(1, 1));
  expect(getAttributeVector([slots[0]![1]!, slots[1]![1]!], boost, attributes, undefined, options.statIndexes)
    .slice(0, 2)).toEqual([10, 10]);

  // An auxiliary primary factor cannot be tied directly to the raw axis.
  proposal.mockClear();
  prepared.groups.find(group => group.name === "main")!.classes[0]!.auxiliary = 1;
  await expect(projectSingleGcdPrices(options, prepared, 0, checkActive)).resolves.toBeUndefined();
  expect(proposal).not.toHaveBeenCalled();
});

test("conditions fixed speed on the exact floored and capped bonus for each food", async () => {
  const slots = [[1, 2, 3].map(value => gear(value, [1, 0, 0, 0, 0, 0, value]))];
  const foods = [
    food(4),
    food(5, [{ baseParamId: 17, multiplier: 2, maxValue: 6 }]),
    food(6, [{ baseParamId: 17, multiplier: 1.5, maxValue: 1 }]),
    food(7, [{ baseParamId: 17, multiplier: 1.5, maxValue: 8, baseValue: 1 }]),
  ];
  const { options, prepared } = fixture(slots, foods, 3);
  const projected = await projectSingleGcdPrices(options, prepared, 0, checkActive);
  expect(projected?.foodMask).toEqual(Uint8Array.of(1, 0, 1, 1));
  expect(projected?.slotMasks[0]![1]).toBe(1);
  expect(projected?.slotMasks[0]![2]).toBe(1);
});

test("retains a high-scoring original candidate between the deterministic proposal samples", async () => {
  const slots = [Array.from({ length: 50 }, (_, i) => gear(i + 1, [1, 0, i === 1 ? 8 : 2, 0, 0, 0, 4]))];
  const { options, prepared } = fixture(slots, [food(51)]);
  prepared.groups[2] = linearGroup("det", 9, x => x * scale);
  const projected = await projectSingleGcdPrices(options, prepared, 8 * scale, checkActive);
  expect(projected?.slotMasks[0]?.length).toBe(50);
  expect(projected?.slotMasks[0]![1]).toBe(1);
  expect(projected?.groups[2]?.classes).toContain(prepared.groups[2]!.classes[8]);
});

test("wide coarse pricing and subsequent fine partitions retain every exact-boundary tuple across foods", async () => {
  const distinct = [
    gear(1, [1, 0, 4, 0, 0, 0, 4]), gear(2, [1, 0, 3, 0, 1, 0, 3]),
    gear(3, [1, 0, 2, 0, 2, 0, 4]), gear(4, [1, 0, 1, 0, 3, 0, 3]),
    gear(5, [1, 0, 0, 0, 0, 0, 4]),
  ];
  const slot = [...distinct, ...Array<EquipInfo>(15_996).fill(distinct[4]!)];
  const foods = [food(6), food(7, [{ baseParamId: 17, multiplier: 1.5, maxValue: 1 }])];
  const { options, prepared } = fixture([slot], foods);
  prepared.groups[2] = linearGroup("det", 5, x => x * scale);
  prepared.groups[4] = linearGroup("crt", 4, x => x * scale);
  const cutoff = 4 * scale;
  const qualifying = distinct.flatMap((candidate, candidateIndex) => foods.flatMap((meal, foodIndex) => {
    const values = getAttributeVector([candidate], meal, attributes, undefined, options.statIndexes);
    if (values[6] !== 4 || (values[2]! + values[4]!) * scale < cutoff) return [];
    const classes = prepared.groups.map((group, axis) =>
      group.classes.find(entry => entry.min <= values[axis]! && values[axis]! <= entry.max)!);
    return [{ candidateIndex, foodIndex, classes, score: (values[2]! + values[4]!) * scale }];
  }));
  expect(qualifying.map(({ candidateIndex, foodIndex, score }) => [candidateIndex, foodIndex, score])).toEqual([
    [0, 0, cutoff], [1, 1, cutoff], [2, 0, cutoff], [3, 1, cutoff],
  ]);
  const proposal = vi.spyOn(solver, "linearPriceProposal").mockResolvedValue([0, 0, 1, 0, 1, 0, 0]);
  const coarse = await projectSingleGcdPrices(options, prepared, cutoff, checkActive);
  expect(coarse).toBeDefined();
  expect(proposal).toHaveBeenCalledTimes(foods.length);
  const reducedSlot = slot.filter((_, index) => coarse!.slotMasks[0]![index]);
  expect(reducedSlot).toEqual(distinct.slice(0, 4));
  expect(coarse!.foodMask).toEqual(Uint8Array.of(1, 1));
  for (const { candidateIndex, foodIndex, classes } of qualifying) {
    expect(coarse!.slotMasks[0]![candidateIndex]).toBe(1);
    expect(coarse!.foodMask[foodIndex]).toBe(1);
    classes.forEach((entry, axis) => expect(coarse!.groups[axis]!.classes).toContain(entry));
  }

  const reduced = fixture([reducedSlot], foods);
  reduced.prepared.groups = coarse!.groups;
  proposal.mockClear();
  const fine = await projectSingleGcdPrices(reduced.options, reduced.prepared, cutoff, checkActive);
  expect(fine).toBeDefined();
  expect(proposal).toHaveBeenCalledTimes(foods.length * 4);
  for (const { candidateIndex, foodIndex, classes } of qualifying) {
    expect(fine!.slotMasks[0]![reducedSlot.indexOf(distinct[candidateIndex]!)]).toBe(1);
    expect(fine!.foodMask[foodIndex]).toBe(1);
    classes.forEach((entry, axis) => expect(fine!.groups[axis]!.classes).toContain(entry));
  }
});

test("discards prior partitions if a later proposal fails", async () => {
  const adjustable: EquipInfo = { ...gear(1, [1, 0, 0, 0, 0, 0, 4]),
    resistanceWeaponAdjust: { stats: ["DET"], maxEachStat: 2, maxTotalStats: 2 } };
  const { options, prepared } = fixture([[adjustable]], [food(2), food(3)]);
  const proposal = vi.spyOn(solver, "linearPriceProposal")
    .mockResolvedValueOnce(new Array(7).fill(0))
    .mockRejectedValueOnce(new Error("proposal unavailable"));
  await expect(projectSingleGcdPrices(options, prepared, 0, checkActive)).resolves.toBeUndefined();
  expect(proposal).toHaveBeenCalledTimes(2);
});

test("rejects prices whose integer support subtotals could overflow", async () => {
  const { options, prepared } = fixture([[gear(1, [200, 0, 0, 0, 0, 0, 4])]], [food(2)]);
  prepared.groups[0] = linearGroup("weapon", 201, () => 0);
  vi.spyOn(solver, "linearPriceProposal").mockResolvedValueOnce([100_000, 0, 0, 0, 0, 0, 0]);
  await expect(projectSingleGcdPrices(options, prepared, 0, checkActive)).resolves.toBeUndefined();
});

test("stops before excessive cumulative LP row work and discards the partial projection", async () => {
  const slots = [[gear(1, [1, 0, 0, 0, 0, 0, 4]), gear(2, [1, 0, 949, 0, 7, 0, 4])]];
  const { options, prepared } = fixture(slots, Array.from({ length: 24 }, (_, i) => food(i + 3)));
  prepared.groups[2] = linearGroup("det", 950, x => -x * x);
  prepared.groups[4] = linearGroup("crt", 8, () => 0);
  const proposal = vi.spyOn(solver, "linearPriceProposal").mockResolvedValue(new Array(7).fill(0));
  await expect(projectSingleGcdPrices(options, prepared, -1_000_000, checkActive)).resolves.toBeUndefined();
  expect(proposal.mock.calls.length).toBeGreaterThan(0);
  expect(proposal.mock.calls.length).toBeLessThan(24 * 8);
});

test.each([false, true])("propagates cancellation after awaiting the price proposal (variable GCD %s)", async variableGcd => {
  const { options, prepared } = fixture([[gear(1, [1, 0, 0, 0, 0, 0, 4])]], [food(2)]);
  const cancelled = new Error("cancelled");
  let pendingCancellation = false;
  vi.spyOn(solver, "linearPriceProposal").mockImplementationOnce(async () => {
    pendingCancellation = true;
    return undefined;
  });
  await expect(projectSingleGcdPrices(options, prepared, 0, () => {
    if (pendingCancellation) throw cancelled;
  }, variableGcd)).rejects.toBe(cancelled);
});

test("inverts each selected speed segment and keeps its signed score and physical GCD", () => {
  const { options, prepared } = variableFixture();
  expect(fixedFoodProofDomain(options, prepared, checkActive)).toBeUndefined();
  const proof = fixedFoodProofDomain(options, prepared, checkActive, true);
  const rawSpeed = (min: number, max: number, value: number) => ({ min, max, q: -roundedLog(value), value });
  expect(proof?.branches.map(({ foodIndex, classes }) => [foodIndex, classes[6]])).toEqual([
    [0, [rawSpeed(2, 2, 249), rawSpeed(6, 7, 246)]],
    [1, [rawSpeed(1, 1, 249), rawSpeed(5, 6, 246)]],
  ]);
});

test.each([
  { constraints: undefined, expected: [[1, 2], [3, 5], [6, 8]] },
  { constraints: { speedMax: Number.MAX_SAFE_INTEGER }, expected: [[1, 2], [3, 5], [6, 8]] },
  { constraints: { speedMin: 4, speedMax: 7 }, expected: [[4, 5], [6, 7]] },
])("uses the ordinary speed domain for $constraints when GCD is omitted", ({ constraints, expected }) => {
  const { options, prepared } = variableFixture();
  options.constraints = constraints;
  if (constraints === undefined) options.speedAttributeId = undefined;
  prepared.model = buildLinearAttributeModel(options)!;
  const proof = fixedFoodProofDomain(options, prepared, checkActive, true);
  expect(proof?.branches[0]?.classes[6]?.map(({ min, max }) => [min, max])).toEqual(expected);
});

test("leaves inconsistent choices and an empty speed intersection to the original model", () => {
  const { options, prepared } = variableFixture();
  prepared.model.gcdChoiceRanges[0] = { min: 5, max: 8 };
  expect(fixedFoodProofDomain(options, prepared, checkActive, true)).toBeUndefined();
  options.constraints = { ...options.constraints, speedMin: 3, speedMax: 5 };
  prepared.model = buildLinearAttributeModel(options)!;
  expect(fixedFoodProofDomain(options, prepared, checkActive, true)).toBeUndefined();
  options.constraints = undefined;
  expect(fixedFoodProofDomain(options, prepared, checkActive, true)).toBeUndefined();
});

test("retains equal physical DPS across separated GCD tiers and excludes the unselected factor", async () => {
  const { options, prepared } = variableFixture();
  const weaponFactor = [1, 1, 249, 1, 500, 1, 246, 1, 1];
  prepared.groups[0]!.classes = weaponFactor.map((value, i) => ({
    min: i, max: i, variable: `weapon_${i}`, q: roundedLog(value), value,
  }));
  const feasible = options.slots[0]!.flatMap((item, candidateIndex) => options.foods.flatMap((meal, foodIndex) => {
    const [weapon, , , , , , speed] = getAttributeVector([item], meal, attributes, undefined, options.statIndexes);
    if (speed !== 2 && speed !== 6 && speed !== 7) return [];
    const gcd = prepared.groups[6]!.classes.find(({ min, max }) => min <= speed && speed <= max)!;
    const physical = weaponFactor[weapon]!;
    return [{ candidateIndex, foodIndex, gcd, physical, score: roundedLog(physical) + gcd.q }];
  }));
  const tied = feasible.filter(({ gcd, physical }) => BigInt(physical) * 249n === 249n * BigInt(gcd.value));
  expect(new Set(tied.map(({ gcd }) => gcd.value))).toEqual(new Set([249, 246]));
  expect(Math.max(...feasible.map(({ score }) => score))).toBe(0);
  const projected = await projectSingleGcdPrices(options, prepared, 0, checkActive, true);
  expect(projected?.groups[6]?.classes.map(({ value }) => value)).toEqual([249, 246]);
  for (const { candidateIndex, foodIndex } of tied) {
    expect(projected?.slotMasks[0]![candidateIndex]).toBe(1);
    expect(projected?.foodMask[foodIndex]).toBe(1);
  }
});
