import { expect, test } from "vitest";
import { buildLinearAttributeModel } from "./attribute-model.ts";
import { getAttributeVector } from "./attributes.ts";
import { prepareSingleGcdIncumbentBound, prepareSingleGcdSignatureBound } from "./single-gcd-signature-bound.ts";
import type { EquipInfo } from "../types.ts";
import type { ExactMipOptions, FactorClass, FactorGroup } from "./types.ts";

function fixture() {
  const attributeIds = [11, 12, 13, 14, 15, 16, 17];
  const equip = (itemId: number, values: number[]) => ({
    itemId, itemLevel: 700, PDMG: 0, MDMG: 0, DLY: 0, key: String(itemId),
    baseParams: values.map((value, axis) => ({ baseParamId: attributeIds[axis]!, value })),
  });
  const options: ExactMipOptions = {
    job: "PLD", jobLevel: 100, clanIndex: 0, objective: "dps", attributeIds,
    statIndexes: new Map(), equipmentAttributeExtractor: undefined, speedAttributeId: 17, toughnessAttributeId: 14,
    gcdToSpeedRange: () => ({ min: 5, max: 8 }), constraints: { gcdChoices: [2.49], toughMin: 4 },
    slots: [
      [equip(1, [10, 10, 2, 1, 2, 2, 1]), equip(2, [9, 6, 4, 2, 18, 4, 5]), equip(3, [8, 3, 5, 5, 9, 8, 9])],
      [equip(4, [3, 6, 2, 1, 16, 9, 4]), equip(5, [7, 8, 8, 4, 3, 5, 3]), equip(6, [2, 3, 1, 4, 7, 4, 8])],
    ],
    foods: [
      { itemId: 7, itemLevel: 700, key: "no-bonus", baseParams: [] },
      { itemId: 8, itemLevel: 700, key: "crit-speed", baseParams: [
        { baseParamId: 15, multiplier: 1.3, maxValue: 5, baseValue: 2 },
        { baseParamId: 17, multiplier: 1.2, maxValue: 4, baseValue: 5 },
      ] },
      { itemId: 9, itemLevel: 700, key: "main-ten", baseParams: [
        { baseParamId: 12, multiplier: 1.2, maxValue: 4 },
        { baseParamId: 14, multiplier: 1.3, maxValue: 3, baseValue: 5 },
      ] },
    ],
    evaluationFunction: () => undefined,
  };
  const factor = (name: string, min: number, max: number, value: number, q: number): FactorClass =>
    ({ variable: `${name}_${min}`, min, max, value, q });
  const group = (name: string, width: number, score: (value: number) => number): FactorGroup => ({
    name,
    classes: Array.from({ length: 60 / width }, (_, index) => {
      const min = index * width;
      return factor(name, min, min + width - 1, index + 1, score(min));
    }),
  });
  const prepared: Parameters<typeof prepareSingleGcdSignatureBound>[1] = {
    groups: [
      group("weapon", 2, (x) => 50 * x), group("main", 2, (x) => 15 * x),
      group("det", 2, (x) => 8 * x), group("ten", 2, (x) => 3 * x),
      group("crt", 1, (x) => 2 * x + x * x), group("dht", 2, (x) => 11 * x),
      { name: "gcd", classes: [factor("gcd", 0, 4, 250, -102),
        factor("gcd", 5, 8, 249, -100), factor("gcd", 9, 40, 248, -99)] },
    ],
    weaponAttribute: 0, mainAttribute: 1, detAttribute: 2, tenAttribute: 3, crtAttribute: 4,
    dhtAttribute: 5, speedAttribute: 6,
    model: buildLinearAttributeModel(options)!,
  };
  return { options, prepared };
}

function feasibleSignatures(
  { options, prepared }: ReturnType<typeof fixture>,
  firstChoices: readonly EquipInfo[] = options.slots[0]!,
  speedAllowed = (speed: number) => speed >= 5 && speed <= 8,
) {
  const feasibleSignatures: { classes: FactorClass[]; score: number; gear: EquipInfo[]; foodIndex: number }[] = [];
  for (const first of firstChoices) {
    for (const second of options.slots[1]!) {
      for (const [foodIndex, food] of options.foods.entries()) {
        const values = getAttributeVector([first, second], food, options.attributeIds, undefined, options.statIndexes);
        if (!speedAllowed(values[6]!) || values[3]! < 4) continue;
        const classes = prepared.groups.map((group, axis) =>
          group.classes.find(({ min, max }) => values[axis]! >= min && values[axis]! <= max)!);
        feasibleSignatures.push({
          classes, score: classes.reduce((total, entry) => total + entry.q, 0),
          gear: [first, second], foodIndex,
        });
      }
    }
  }
  return feasibleSignatures;
}

function expectCompleteThresholdCoverage(input: ReturnType<typeof fixture>, firstChoices?: readonly EquipInfo[]) {
  const { options, prepared } = input;
  const feasible = feasibleSignatures(input, firstChoices);
  expect(feasible.length).toBeGreaterThan(1);
  const optimum = Math.max(...feasible.map(({ score }) => score));
  for (const threshold of [optimum - 500, optimum - 7, optimum]) {
    const retained = prepareSingleGcdSignatureBound(options, prepared, threshold, () => {});
    expect(retained).toBeDefined();
    expect(retained![6]!.classes).toEqual([prepared.groups[6]!.classes[1]]);
    expect(retained![4]!.classes.length).toBeLessThan(prepared.groups[4]!.classes.length);
    for (const { classes, score } of feasible) {
      if (score < threshold) continue;
      classes.forEach((entry, axis) => expect(retained![axis]!.classes.some((candidate) => candidate === entry)).toBe(true));
    }
  }
}

test("retains every qualifying signature found by brute force with capped food bonuses", () => {
  expectCompleteThresholdCoverage(fixture());
});

test.each([true, false])("variable-GCD support covers all physical choices at the cutoff (disjoint choices: %s)", disjoint => {
  const input = fixture();
  const { options, prepared } = input;
  options.constraints = disjoint ? { gcdChoices: [2.50, 2.48], toughMin: 4 } : { toughMin: 4 };
  options.gcdToSpeedRange = gcd => gcd === 2.50 ? { min: 0, max: 4 } : { min: 9, max: 40 };
  prepared.model = buildLinearAttributeModel(options)!;
  const feasible = feasibleSignatures(input, options.slots[0], speed => !disjoint || speed <= 4 || speed >= 9);
  const highest = Math.max(...feasible.map(entry => entry.score));
  expect(feasible.length).toBeGreaterThan(1);
  for (const cutoff of [highest, highest - 500]) {
    const bound = prepareSingleGcdIncumbentBound(options, prepared, cutoff, () => {}, true)!;
    expect(bound).toBeDefined();
    for (const { classes, gear, foodIndex, score } of feasible) {
      if (score < cutoff) continue;
      gear.forEach((candidate, slot) => expect(bound.slotMasks[slot]![options.slots[slot]!.indexOf(candidate)]).toBe(1));
      classes.forEach((entry, axis) => expect(bound.groups[axis]!.classes).toContain(entry));
      expect(bound.foodMask[foodIndex]).toBe(1);
    }
  }
});

test("retains all equipment and food choices that reach or exceed the incumbent cutoff", () => {
  const input = fixture();
  const { options, prepared } = input;
  const feasible = feasibleSignatures(input);
  const optimum = Math.max(...feasible.map(({ score }) => score));
  for (const threshold of [optimum - 500, optimum - 7, optimum]) {
    const retained = prepareSingleGcdIncumbentBound(options, prepared, threshold, () => {});
    expect(retained).toBeDefined();
    for (const { classes, gear, foodIndex, score } of feasible) {
      if (score < threshold) continue;
      gear.forEach((candidate, slot) => {
        expect(retained!.slotMasks[slot]![options.slots[slot]!.indexOf(candidate)]).toBe(1);
      });
      classes.forEach((entry, axis) => expect(retained!.groups[axis]!.classes).toContain(entry));
      expect(retained!.foodMask[foodIndex]).toBe(1);
    }
  }
  expect(prepareSingleGcdIncumbentBound(options, prepared, 1_000_000, () => {})).toBeUndefined();
});

test("removes equipment and food when their own conditional upper bound misses the cutoff", () => {
  const { options, prepared } = fixture();
  const best = { ...options.slots[0]![0]!, baseParams: [
    { baseParamId: 11, value: 18 }, { baseParamId: 12, value: 10 },
    { baseParamId: 14, value: 5 }, { baseParamId: 17, value: 6 },
  ] };
  options.slots = [[{ ...best, itemId: 99, baseParams: [{ baseParamId: 11, value: 1 }, ...best.baseParams.slice(1)] }, best]];
  options.foods = [options.foods[0]!, {
    ...options.foods[2]!, baseParams: [{ baseParamId: 12, multiplier: 1.2, maxValue: 2 }],
  }];
  prepared.model = buildLinearAttributeModel(options)!;
  prepared.groups = prepared.groups.map((group) => {
    if (group.name === "gcd") return group;
    const factor = (min: number, q: number) => ({ min, max: min, variable: `${group.name}_${min}`, value: min + 1, q });
    if (group.name === "weapon") return { ...group, classes: [factor(1, 0), factor(18, 170_000)] };
    if (group.name === "main") return { ...group, classes: [factor(10, 0), factor(12, 20_000)] };
    return { ...group, classes: [{ ...factor(0, 0), max: 59 }] };
  });
  const retained = prepareSingleGcdIncumbentBound(options, prepared, 189_900, () => {});
  expect(retained?.slotMasks).toEqual([Uint8Array.of(0, 1)]);
  expect(retained?.foodMask).toEqual(Uint8Array.of(0, 1));
});

function foodInverseFixture() {
  const input = fixture();
  const { options, prepared } = input;
  options.gcdToSpeedRange = () => ({ min: 3, max: 3 });
  options.slots = [[1, 2, 3].map((value, index) => ({
    ...options.slots[0]![index]!,
    baseParams: [{ baseParamId: 14, value: 5 }, { baseParamId: 17, value }],
  }))];
  options.foods = [
    options.foods[0]!,
    ...[
      { multiplier: 2, maxValue: 6, baseValue: 0 },
      { multiplier: 1.5, maxValue: 1, baseValue: 0 },
      { multiplier: 1.5, maxValue: 8, baseValue: 1 },
    ].map((param, index) => ({
      itemId: 200 + index, itemLevel: 700, key: String(index), baseParams: [{ ...param, baseParamId: 17 }],
    })),
  ];
  prepared.model = buildLinearAttributeModel(options)!;
  prepared.groups = prepared.groups.map(({ name }) => ({
    name,
    classes: name === "gcd"
      ? [{ variable: "gcd_3", min: 3, max: 3, q: -100, value: 249 }]
      : [{ variable: `${name}_0`, min: 0, max: 10, q: 0, value: 1 }],
  }));
  return input;
}

test("conditions exact floored and capped speed contributions on the selected food", () => {
  const { options, prepared } = foodInverseFixture();
  const retained = prepareSingleGcdIncumbentBound(options, prepared, -100, () => {});
  // Doubling a raw integer skips final speed 3. The two fractional foods do
  // reach it, one exactly at its cap and one below it.
  expect(retained?.foodMask).toEqual(Uint8Array.of(1, 0, 1, 1));
  expect(retained?.slotMasks[0]![1]).toBe(1);
  expect(retained?.slotMasks[0]![2]).toBe(1);
});

test("keeps a variable weapon allocation with high damage and only part of its possible speed", () => {
  const { options, prepared } = foodInverseFixture();
  const [weak, weapon, fast] = options.slots[0]!.map((gear, index) => ({
    ...gear,
    baseParams: [
      { baseParamId: 11, value: [1, 9, 10][index]! },
      { baseParamId: 14, value: 5 },
      { baseParamId: 17, value: [3, 2, 4][index]! },
    ],
  }));
  options.statIndexes = new Map([["CRT", 4], ["SKS", 6]]);
  options.slots = [[weak!, {
    ...weapon!, resistanceWeaponAdjust: { stats: ["CRT", "SKS"], maxEachStat: 3, maxTotalStats: 3 },
  }, fast!]];
  options.foods = [options.foods[0]!, {
    ...options.foods[2]!, baseParams: [{ baseParamId: 15, multiplier: 1.5, maxValue: 1, baseValue: 2 }],
  }];
  prepared.model = buildLinearAttributeModel(options)!;
  for (const group of prepared.groups) {
    if (group.name !== "weapon" && group.name !== "crt") continue;
    group.classes = Array.from({ length: 11 }, (_, value) => ({
      variable: `${group.name}_${value}`, min: value, max: value, value: value + 1,
      q: group.name === "weapon" ? 100 * (value - 1) : 2 * value,
    }));
  }
  // The top weapon has excessive fixed speed. The second weapon can allocate
  // one point of speed and two of critical hit, then gain a capped food point.
  const retained = prepareSingleGcdIncumbentBound(options, prepared, 706, () => {});
  expect(retained?.slotMasks[0]![1]).toBe(1);
  expect(retained?.foodMask[1]).toBe(1);
  expect(retained?.groups.find(({ name }) => name === "crt")!.classes.some(({ min }) => min === 3)).toBe(true);
});

function allocationFixture(total: number, criticalCap: number, detPrice: number, criticalPrice: number, fixed: [number, number]) {
  const { options, prepared } = fixture();
  options.statIndexes = new Map([["DET", 2], ["CRT", 4], ["DHT", 5]]);
  const parameters = (det: number, crit: number) => [10, 10, det, 5, crit, 0, 6]
    .map((value, axis) => ({ value, baseParamId: options.attributeIds[axis]! }));
  const variable: EquipInfo = {
    ...options.slots[0]![0]!, baseParams: parameters(0, 0),
    resistanceWeaponAdjust: {
      stats: ["DET", "CRT", "DHT"], maxEachStat: 3, maxTotalStats: total,
      statMaximums: { CRT: criticalCap },
    },
  };
  const ordinary: EquipInfo = { ...options.slots[0]![1]!, baseParams: parameters(...fixed) };
  options.slots = [[variable, ordinary]];
  options.foods = options.foods.slice(0, 1);
  prepared.dhtAttribute = undefined;
  prepared.groups = prepared.groups.map(group => {
    if (group.name === "gcd") return group;
    const price = group.name === "det" ? detPrice : group.name === "crt" ? criticalPrice : 0;
    const classes = price === 0
      ? [{ min: 0, max: 20, value: 1, variable: `${group.name}_0`, q: 0 }]
      : Array.from({ length: 21 }, (_, value) =>
        ({ min: value, max: value, value: value + 1, variable: `${group.name}_${value}`, q: value * price }));
    return { ...group, classes };
  });
  prepared.model = buildLinearAttributeModel(options)!;
  return { options, prepared, variable, ordinary };
}

test("a verified shared allocation cap excludes a candidate that only a rectangle can support", () => {
  const { options, prepared } = allocationFixture(3, 3, 10, 10, [2, 2]);
  const cutoff = 40 - 100;
  expect(prepareSingleGcdIncumbentBound(options, prepared, cutoff, () => {})?.slotMasks[0])
    .toEqual(Uint8Array.of(0, 1));
  prepared.model.rows = prepared.model.rows.filter(({ name }) => !name.startsWith("rw_total_"));
  expect(prepareSingleGcdIncumbentBound(options, prepared, cutoff, () => {})?.slotMasks[0])
    .toEqual(Uint8Array.of(1, 1));
});

test("never trusts a tighter metadata cap than the actual common allocation row", () => {
  const { options, prepared } = allocationFixture(5, 3, 10, 10, [3, 2]);
  for (const variable of prepared.model.resistanceAllocationVariables) variable.maxTotalStats = 3;
  expect(prepareSingleGcdIncumbentBound(options, prepared, 50 - 100, () => {})?.slotMasks[0])
    .toEqual(Uint8Array.of(1, 1));
});

test.each([
  { label: "positive ties using the cap exactly", total: 3, cap: 3, det: 10, crit: 10, fixed: [2, 1] as const },
  { label: "a negative price and unused allocation", total: 3, cap: 1, det: -5, crit: 11, fixed: [0, 1] as const },
  { label: "nonbinding total for the priced axes", total: 6, cap: 1, det: -5, crit: 11, fixed: [0, 1] as const },
])("retains the exhaustive original witnesses for $label and an unpriced allocation axis", (entry) => {
  const { options, prepared, variable, ordinary } = allocationFixture(entry.total, entry.cap, entry.det, entry.crit, [...entry.fixed]);
  options.foods = [...options.foods, {
    itemId: 100, itemLevel: 700, key: "critical",
    baseParams: [{ baseParamId: 15, multiplier: 1.5, maxValue: 1, baseValue: 2 }],
  }];
  prepared.model = buildLinearAttributeModel(options)!;
  const assignments: { equipment: EquipInfo; index: number }[] = [{ equipment: ordinary, index: 1 }];
  for (let det = 0; det <= 3; det++) {
    for (let crt = 0; crt <= entry.cap; crt++) {
      for (let dht = 0; dht <= 3 && det + crt + dht <= entry.total; dht++) {
        const allocation = [
          { stat: "DET" as const, baseParamId: 13, value: det },
          { stat: "CRT" as const, baseParamId: 15, value: crt },
          { stat: "DHT" as const, baseParamId: 16, value: dht },
        ].filter(({ value }) => value > 0);
        assignments.push({ equipment: { ...variable, resistanceAllocation: allocation }, index: 0 });
      }
    }
  }
  const summaries = assignments.flatMap(({ equipment, index }) => options.foods.map((food, foodIndex) => {
    const values = getAttributeVector([equipment], food, options.attributeIds, undefined, options.statIndexes);
    const classes = prepared.groups.map((group, axis) =>
      group.classes.find(({ min, max }) => values[axis]! >= min && values[axis]! <= max)!);
    return { index, foodIndex, classes, score: classes.reduce((sum, { q }) => sum + q, 0) };
  }));
  const optimum = Math.max(...summaries.map(({ score }) => score));
  expect(new Set(summaries.filter(({ score }) => score === optimum).map(({ index }) => index)).size).toBe(2);
  for (const cutoff of [optimum - 10, optimum - 1, optimum]) {
    const retained = prepareSingleGcdIncumbentBound(options, prepared, cutoff, () => {});
    expect(retained).toBeDefined();
    for (const { index, foodIndex, classes, score } of summaries) {
      if (score < cutoff) continue;
      expect(retained!.slotMasks[0]![index]).toBe(1);
      expect(retained!.foodMask[foodIndex]).toBe(1);
      classes.forEach((factor, axis) => expect(retained!.groups[axis]!.classes).toContain(factor));
    }
  }
});

test("propagates cancellation while certifying the fixed food branches", () => {
  const { options, prepared } = foodInverseFixture();
  let coarseCheckpoints = 0;
  prepareSingleGcdSignatureBound(options, prepared, -100, () => { coarseCheckpoints++; });
  const cancelled = new Error("cancelled in fixed food refinement");
  let checkpoints = 0;
  expect(() => prepareSingleGcdIncumbentBound(options, prepared, -100, () => {
    if (++checkpoints > coarseCheckpoints + 1) throw cancelled;
  })).toThrow(cancelled);
});

test("retains qualifying resistance allocations when the domain requires sampled price proposals", () => {
  const input = fixture();
  const { options, prepared } = input;
  const variableWeapon: EquipInfo = {
    ...options.slots[0]![0]!,
    resistanceWeaponAdjust: { stats: ["CRT", "SKS", "TEN"], maxEachStat: 5, maxTotalStats: 5 },
  };
  const filler = options.slots[0]![2]!;
  options.statIndexes = new Map([["CRT", 4], ["SKS", 6], ["TEN", 3]]);
  options.slots = [Array.from({ length: 4_500 }, (_, index) => index === 133 ? variableWeapon : filler), options.slots[1]!];
  // Keep the variable weapon between predetermined sample positions and make
  // the combination of slot size and factor count require sampled proposals.
  const crit = prepared.groups[4]!;
  for (let value = crit.classes.length; value < 192; value++) {
    crit.classes.push({ min: value, max: value, q: value * value + 2 * value, value: value + 1, variable: `crt_${value}` });
  }
  prepared.model = buildLinearAttributeModel(options)!;
  const allocations: EquipInfo[] = [];
  for (let crt = 0; crt <= 5; crt++) {
    for (let speed = 0; speed <= 5 - crt; speed++) {
      for (let ten = 0; ten <= 5 - crt - speed; ten++) {
        allocations.push({ ...variableWeapon, resistanceAllocation: [
          { stat: "CRT" as const, baseParamId: 15, value: crt },
          { stat: "SKS" as const, baseParamId: 17, value: speed },
          { stat: "TEN" as const, baseParamId: 14, value: ten },
        ].filter(({ value }) => value > 0) });
      }
    }
  }
  expectCompleteThresholdCoverage(input, [filler, ...allocations]);
  const signatures = feasibleSignatures(input, [filler, ...allocations]);
  const bound = prepareSingleGcdIncumbentBound(options, prepared, Math.max(...signatures.map(({ score }) => score)), () => {});
  expect(bound?.slotMasks[0]![133]).toBe(1);
  prepared.model.equipmentAttributes[0]![133]![4] -= 1;
  expect(prepareSingleGcdSignatureBound(options, prepared, 100, () => {})).toBeUndefined();
});

type Fixture = ReturnType<typeof fixture>;
test.each<[string, (fixture: Fixture) => void]>([
  ["unspecified GCD", ({ options }) => { options.constraints = undefined; }],
  ["multiple GCD choices", ({ options }) => { options.constraints = { gcdChoices: [2.48, 2.49] }; }],
  ["mismatched speed coordinate", ({ options }) => { options.speedAttributeId = 16; }],
  ["missing original GCD range", ({ prepared }) => { prepared.model.gcdChoiceRanges.length = 0; }],
  ["missing original factor group", ({ prepared }) => { prepared.groups.pop(); }],
  ["GCD class disagrees with the request", ({ prepared }) => { prepared.groups[6]!.classes[1]!.value = 248; }],
  ["coupled weapon factor", ({ prepared }) => { prepared.groups[1]!.classes[0]!.auxiliary = 0; }],
  ["duplicate final attribute", ({ prepared }) => { prepared.weaponAttribute = prepared.mainAttribute; }],
  ["incomplete gear coordinate", ({ prepared }) => { prepared.model.fixedEquipmentAttributes[0]![0]!.length = 1; }],
  ["missing equipment upper bounds", ({ prepared }) => { prepared.model.equipmentAttributes.pop(); }],
  ["allocation indexed outside its slot", ({ prepared }) => {
    prepared.model.resistanceAllocationVariables.push({
      slotIndex: 0, candidateIndex: 3, attributeIndex: 4, maxValue: 5, maxTotalStats: 5,
      stat: "CRT", baseParamId: 15, variable: "rw_0_3_CRT",
    });
  }],
  ["incomplete food metadata", ({ options }) => { options.foods[1]!.baseParams.length = 0; }],
  ["invalid food bonus rate", ({ prepared }) => { prepared.model.foodBonuses[0]!.denominator = 0; }],
  ["inverted food raw interval", ({ prepared }) => { prepared.model.rawMinimums[4] = 1_000; }],
  ["unrepresentable integer support", ({ prepared }) => {
    prepared.groups[0]!.classes[1]!.q = Number.MAX_SAFE_INTEGER;
  }],
  ["excessive support work", ({ prepared }) => {
    prepared.model.fixedEquipmentAttributes[0]!.length = 600_000;
  }],
])("retains the native fallback for %s", (_, alter) => {
  const input = fixture();
  alter(input);
  expect(prepareSingleGcdSignatureBound(input.options, input.prepared, 100, () => {})).toBeUndefined();
});

test("discards an empty projected domain instead of signalling a proof", () => {
  const { options, prepared } = fixture();
  expect(prepareSingleGcdSignatureBound(options, prepared, 1_000_000, () => {})).toBeUndefined();
});

test("keeps a constant factor whose attribute does not exist for the job", () => {
  const { options, prepared } = fixture();
  prepared.tenAttribute = undefined;
  const constant: FactorClass = { variable: "ten_0", min: 0, max: 0, q: 0, value: 1 };
  prepared.groups[3]!.classes = [constant];
  const retained = prepareSingleGcdSignatureBound(options, prepared, 100, () => {});
  expect(retained?.[3]!.classes).toEqual([constant]);
});

test("propagates cancellation from the caller", () => {
  const { options, prepared } = fixture();
  const cancelled = new Error("cancelled");
  let checkpoints = 0;
  const checkActive = () => {
    if (++checkpoints === 4) throw cancelled;
  };
  expect(() => prepareSingleGcdSignatureBound(options, prepared, 100, checkActive)).toThrow(cancelled);
});
