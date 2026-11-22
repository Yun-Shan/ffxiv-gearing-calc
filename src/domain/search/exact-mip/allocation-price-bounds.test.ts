import { afterEach, expect, test, vi } from "vitest";
import type { Stat } from "../../types.ts";
import * as solver from "../core/highs-solver.ts";
import type { EquipInfo, FoodInfo } from "../types.ts";
import { bindAllocationPriceRows, prepareAllocationPriceBounds } from "./allocation-price-bounds.ts";
import { buildLinearAttributeModel } from "./attribute-model.ts";
import { getAttributeVector } from "./attributes.ts";
import { sparseMipStart } from "./initial-solution.ts";
import { prepareExactMipModel } from "./model-preparation.ts";
import { projectSingleGcdPricedIncumbent, verifiedSingleGcdScore } from "./single-gcd-incumbent.ts";
import { projectSingleGcdPrices } from "./single-gcd-price-projection.ts";
import { fixedFoodPriceDomain, fixedFoodPriceSupport, rawFoodClasses } from "./single-gcd-signature-bound.ts";
import type { ExactMipOptions, FactorGroup } from "./types.ts";

const attributeIds = [11, 12, 13, 14, 15, 16, 17];
const stats = ["PDMG", "STR", "DET", "TEN", "CRT", "DHT", "SKS"] as const;
const statIndexes = new Map<Stat, number>(stats.map((stat, index) => [stat, index]));
const factorNames = ["weapon", "main", "det", "ten", "crt", "dht", "gcd"];
const scale = 1_000_000_000;
const checkActive = () => {};
const gear = (itemId: number, values: number[]): EquipInfo => ({
  itemId, itemLevel: 700, PDMG: 0, MDMG: 0, DLY: 0, key: String(itemId),
  baseParams: values.map((value, axis) => ({ baseParamId: attributeIds[axis]!, value })),
});
const adjustable = (cap: number): EquipInfo => ({
  ...gear(1, [0, 0, 0, 0, 0, 0, 2]),
  resistanceWeaponAdjust: { stats: ["DET", "CRT"], maxEachStat: cap, maxTotalStats: cap },
});
const plain: FoodInfo = { itemId: 101, itemLevel: 700, key: "plain", baseParams: [] };
const bonus: FoodInfo = {
  ...plain, itemId: 102, key: "bonus",
  baseParams: [{ baseParamId: 13, multiplier: 2, maxValue: 1, baseValue: 1 }],
};

function optionsFor(slots: ExactMipOptions["slots"], foods: ExactMipOptions["foods"], speed: number): ExactMipOptions {
  return {
    job: "WAR", jobLevel: 100, clanIndex: 0, objective: "damage", attributeIds, statIndexes,
    slots, foods, speedAttributeId: 17, gcdToSpeedRange: () => ({ min: speed, max: speed }),
    constraints: { gcdChoices: [2.5] }, evaluationFunction: () => undefined,
  };
}

function fixture(slots: ExactMipOptions["slots"], foods: ExactMipOptions["foods"] = [plain]) {
  const options = optionsFor(slots, foods, slots.length * 2);
  const model = buildLinearAttributeModel(options)!;
  const prepared = {
    model,
    weaponAttribute: 0, mainAttribute: 1, detAttribute: 2, tenAttribute: 3, crtAttribute: 4,
    dhtAttribute: 5, speedAttribute: 6,
    groups: factorNames.map((name, axis): FactorGroup => ({
      name, classes: [{ min: 0, max: model.finalMaximums[axis]!, value: name === "gcd" ? 250 : 1,
        variable: `${name}_0`, q: 0 }],
    })),
  };
  return { options, prepared };
}

afterEach(() => vi.restoreAllMocks());

test("keeps every allocation at or above the cutoff across foods, slots and critical partitions", async () => {
  const weapon = adjustable(3);
  const removed = gear(2, [0, 0, 0, 0, 0, 0, 2]);
  const strong = gear(3, [0, 0, 4, 0, 0, 0, 2]);
  const weak = gear(4, [0, 0, 2, 0, 0, 0, 2]);
  const { options, prepared } = fixture([[removed, weapon, strong], [weapon, weak]], [plain, bonus]);
  for (const [axis, price] of [[2, 10], [4, -1]] as const) {
    const group = prepared.groups[axis]!;
    group.classes = Array.from({ length: prepared.model.finalMaximums[axis]! + 1 }, (_, value) => ({
      min: value, max: value, value: value + 1, variable: `${group.name}_${value}`, q: price * value * scale,
    }));
  }
  vi.spyOn(solver, "linearPriceProposal").mockResolvedValue([0, 0, 10, 0, -1, 0, 0]);
  const threshold = 48 * scale;
  const projection = (await projectSingleGcdPrices(options, prepared, threshold, checkActive))!;
  expect(projection.slotMasks).toEqual([Uint8Array.of(0, 1, 1), Uint8Array.of(1, 1)]);
  expect(projection.foodMask).toEqual(Uint8Array.of(1, 1));
  const slots = options.slots.map((slot, index) => slot.filter((_, i) => projection.slotMasks[index]![i]));
  const model = buildLinearAttributeModel({ ...options, slots })!;
  bindAllocationPriceRows(slots, projection.allocationBounds!)!(model, checkActive);
  const rows = model.rows.filter(row => /_price_/.test(row.name));
  expect(rows.map(row => [row.name, row.sense, [...row.terms], row.rhs])).toEqual([
    ["rw_0_0_DET_price_min", ">=", [["rw_0_0_DET", 1], ["e_0_0", -1]], 0],
    ["rw_0_0_CRT_price_max", "<=", [["rw_0_0_CRT", 1], ["e_0_0", -2]], 0],
    ["rw_1_0_CRT_price_max", "<=", [["rw_1_0_CRT", 1], ["e_1_0", -2]], 0],
  ]);

  const allocations = Array.from({ length: 4 }, (_, det) => Array.from({ length: 4 - det }, (_, crt) => ({
    det, crt,
    equipped: { ...weapon, resistanceAllocation: [
      { stat: "DET" as const, baseParamId: 13, value: det },
      { stat: "CRT" as const, baseParamId: 15, value: crt },
    ].filter(({ value }) => value > 0) },
  }))).flat();
  const variants = (item: EquipInfo) => item === weapon ? allocations : [{ det: 0, crt: 0, equipped: item }];
  const tiedFoods = new Set<FoodInfo>();
  let bothUnselected = false;
  for (const [firstIndex, first] of options.slots[0]!.entries()) {
    for (const [secondIndex, second] of options.slots[1]!.entries()) {
      for (const food of options.foods) {
        for (const a of variants(first)) {
          for (const b of variants(second)) {
            const vector = getAttributeVector([a.equipped, b.equipped], food, attributeIds, undefined, statIndexes);
            const q = (10 * vector[2]! - vector[4]!) * scale;
            if (q < threshold) continue;
            if (q === threshold) tiedFoods.add(food);
            const selectedA = Number(first === weapon);
            const selectedB = Number(second === weapon);
            const values = new Map([
              ["e_0_0", selectedA], ["e_1_0", selectedB], ["rw_0_0_DET", a.det],
              ["rw_0_0_CRT", a.crt], ["rw_1_0_CRT", b.crt],
            ]);
            expect(projection.slotMasks[0]![firstIndex]).toBe(1);
            expect(projection.slotMasks[1]![secondIndex]).toBe(1);
            for (const { terms, sense, rhs } of rows) {
              const lhs = [...terms].reduce((sum, [column, coefficient]) => sum + coefficient * values.get(column)!, 0);
              if (sense === ">=") expect(lhs).toBeGreaterThanOrEqual(rhs);
              else expect(lhs).toBeLessThanOrEqual(rhs);
              if (!selectedA && !selectedB) expect(lhs).toBe(0);
            }
            bothUnselected ||= !selectedA && !selectedB;
          }
        }
      }
    }
  }
  expect(tiedFoods).toEqual(new Set([plain, bonus]));
  expect(bothUnselected).toBe(true);
});

test("keeps ordinary pricing when the coordinate preflight exceeds its work budget", async () => {
  const weapon = adjustable(500_000);
  const ordinary = gear(2, [0, 0, 99, 0, 0, 0, 2]);
  const { options, prepared } = fixture([[weapon, ordinary]]);
  prepared.groups[2]!.classes = [
    { min: 0, max: 99, q: 0, value: 1, variable: "det_0" },
    { min: 100, max: 500_000, q: 100, value: 2, variable: "det_1" },
  ];
  const proposal = vi.spyOn(solver, "linearPriceProposal").mockResolvedValue([0, 0, 1 / scale, 0, 0, 0, 0]);
  const projection = await projectSingleGcdPrices(options, prepared, 100, checkActive);
  expect(proposal).toHaveBeenCalled();
  expect(projection?.slotMasks).toEqual([Uint8Array.of(1, 0)]);
  expect(projection?.allocationBounds).toBeUndefined();
});

test("leaves unverified coupled rows and aggregated allocation columns unbounded", async () => {
  const weapon = adjustable(3);
  weapon.resistanceWeaponAdjust!.stats = ["DET", "DHT", "CRT"];
  const options = optionsFor([[weapon]], [plain], 2);
  options.statIndexes = new Map(statIndexes).set("DHT", 2);
  const { prepared } = fixture([[weapon]]);
  prepared.model = buildLinearAttributeModel(options)!;
  prepared.groups[2]!.classes = [{ min: 2, max: 6, q: 2, value: 1, variable: "det_1" }];
  prepared.groups[5]!.classes = [{ min: 0, max: 0, q: 0, value: 1, variable: "dht_0" }];
  vi.spyOn(solver, "linearPriceProposal").mockResolvedValue([0, 0, 1 / scale, 0, 0, 0, 0]);
  const projection = await projectSingleGcdPrices(options, prepared, 2, checkActive);
  expect(projection?.allocationBounds?.[0]?.get(weapon)).toEqual(new Map([[4, { min: 0, max: 1, cap: 3 }]]));
  prepared.model.rows = prepared.model.rows.filter(row => row.name !== "rw_total_0_0");
  const box = await projectSingleGcdPrices(options, prepared, 2, checkActive);
  expect(box?.slotMasks).toEqual([Uint8Array.of(1)]);
  expect(box?.allocationBounds).toBeUndefined();
});

test("does not transfer certified ranges between ambiguous occurrences in a slot", async () => {
  const weapon: EquipInfo = {
    ...adjustable(3),
    resistanceWeaponAdjust: { stats: ["DET", "CRT", "DHT"], maxEachStat: 3, maxTotalStats: 3, statMaximums: { DET: 1 } },
  };
  const ordinary = gear(2, [0, 0, 0, 0, 0, 0, 2]);
  const { options, prepared } = fixture([[weapon, weapon], [weapon], [ordinary]]);
  const withoutDht = { ...prepared, dhtAttribute: undefined };
  prepared.groups[2]!.classes = [
    { min: 0, max: 1, q: 0, value: 1, variable: "det_0" },
    { min: 2, max: 2, q: 2, value: 2, variable: "det_1" },
  ];
  prepared.model.rows = prepared.model.rows.filter(row => row.name !== "rw_total_0_0");
  vi.spyOn(solver, "linearPriceProposal").mockResolvedValue([0, 0, 1 / scale, 0, 0, 0, 0]);
  const projection = await projectSingleGcdPrices(options, withoutDht, 2, checkActive);
  expect(projection?.allocationBounds?.map(slot => slot.size)).toEqual([0, 1, 0]);
  expect(projection?.allocationBounds?.[1]?.get(weapon)).toEqual(new Map([
    [2, { min: 1, max: 1, cap: 1 }], [4, { min: 0, max: 2, cap: 3 }],
  ]));
  expect(bindAllocationPriceRows([[weapon, weapon], [ordinary], [ordinary]], projection!.allocationBounds!)).toBeUndefined();
  const unconstrained = await projectSingleGcdPrices(options, withoutDht, 0, checkActive);
  expect(unconstrained?.allocationBounds).toBeUndefined();
});

test("checks cancellation within an individual coordinate scan", () => {
  const { options, prepared } = fixture([[adjustable(300)]]);
  const domain = fixedFoodPriceDomain(options, prepared, checkActive)!;
  const classes = rawFoodClasses(domain.groups.map(group => group.classes), domain.foods[0]!, domain.raw);
  const prices = [0, 0, 1, 0, 0, 0, 0];
  const support = fixedFoodPriceSupport(domain.slots, classes, prices);
  const cancelled = new Error("cancelled");
  let ticks = 0;
  const collector = prepareAllocationPriceBounds(options.slots, domain, prepared.model.resistanceAllocationVariables, 1, () => {
    if (++ticks === 3) throw cancelled;
  })!;
  ticks = 0;
  expect(() => collector.record({ ...support, prices }, 0)).toThrow(cancelled);
});

test("a verified seed enables a rows-only priced projection under the candidate strategy", async () => {
  const weapon: EquipInfo = {
    ...gear(1, [140, 1000, 0, 0, 0, 0, 0]),
    resistanceWeaponAdjust: { stats: ["DET", "SKS"], maxEachStat: 1, maxTotalStats: 1 },
  };
  const options: ExactMipOptions = {
    ...optionsFor([[weapon]], [plain], 0),
    // Keep the model's real score verifier while making the supplied witness deterministic.
    equipmentAttributeExtractor: item => item.baseParams,
    strategies: { singleJobCandidateProjection: "on", candidateDominance: "off" },
  };
  const prepared = (await prepareExactMipModel(options))!;
  const hint = sparseMipStart(options.slots, options.foods, prepared.model.slotVariables, prepared.model.foodVariables, [weapon], plain)!;
  const seed = { selection: [weapon], food: plain, hint };
  const q = verifiedSingleGcdScore(options, prepared, seed);
  expect(q).toEqual(expect.any(Number));
  const price = vi.spyOn(solver, "linearPriceProposal").mockResolvedValue([0, 0, 0, 0, 0, 0, -1]);
  const invalid = { ...seed, resistanceAllocations: new Map([[0, new Map([["SKS" as const, 1]])]]) };
  expect(await projectSingleGcdPricedIncumbent(options, prepared, invalid, checkActive)).toBeUndefined();
  const disabled: ExactMipOptions = { ...options, strategies: { singleJobCandidateProjection: "off" } };
  expect(await projectSingleGcdPricedIncumbent(disabled, prepared, seed, checkActive)).toBeUndefined();
  expect(price).not.toHaveBeenCalled();

  const projection = (await projectSingleGcdPricedIncumbent(options, prepared, seed, checkActive))!;
  expect(projection.options.slots).toEqual(options.slots);
  expect(projection.options.foods).toEqual(options.foods);
  expect(projection.factorValues).toEqual(new Map(prepared.groups.map(group =>
    [group.name, new Set(group.classes.map(entry => entry.value))])));
  const rebuilt = (await prepareExactMipModel(projection.options, false, undefined, projection.factorValues))!;
  projection.addAllocationRows!(rebuilt.model, checkActive);
  expect(rebuilt.model.rows.filter(row => /_price_/.test(row.name))).toEqual([
    { name: "rw_0_0_SKS_price_max", sense: "<=", terms: new Map([["rw_0_0_SKS", 1]]), rhs: 0 },
  ]);
  expect(verifiedSingleGcdScore(projection.options, rebuilt, projection.start)).toBe(q);
});
