import { expect, test } from "vitest";
import type { Stat } from "../../types.ts";
import { createDamageGcdVectorEvaluator, equippedSpeedRangeForGcd } from "../equipped-effects.ts";
import { markCanonicalEvaluatorCandidateUpperBound } from "../exact-mip-candidate-upper-bound.ts";
import type { EquipInfo } from "../types.ts";
import { getAttributeVector } from "./attributes.ts";
import { betterFactors, factorObjectiveLogScore } from "./factor-model.ts";
import { fixedWeaponPriceGroups } from "./fixed-weapon-price-groups.ts";
import { prepareExactMipModel } from "./model-preparation.ts";
import { projectSingleGcdPricedIncumbent } from "./single-gcd-incumbent.ts";
import { prepareMixedGcdSignatureBound } from "./single-gcd-signature-bound.ts";
import { findBestLoadoutExactMip } from "./single-search.ts";
import type { ExactMipOptions } from "./types.ts";

const stats = ["MDMG", "INT", "DET", "CRT", "DHT", "SPS"] as const;
const attributeIds = [-1, 1, 2, 3, 4, 5];
const statIndexes = new Map<Stat, number>(stats.map((stat, index) => [stat, index]));
const range = (gcd: number) => equippedSpeedRangeForGcd("BLU", 80, gcd, 0)!;
const active = () => {};
const gear = (id: number, values: Partial<Record<Stat, number>>): EquipInfo => ({
  itemId: id, key: String(id), itemLevel: 530, PDMG: 0, MDMG: values.MDMG ?? 0, DLY: 0,
  baseParams: stats.map((stat, i) => ({ baseParamId: attributeIds[i]!, value: values[stat] ?? 0 })),
});
function request(objective: "dps" | "damage", mode: "on" | "off" = "on") {
  return markCanonicalEvaluatorCandidateUpperBound<ExactMipOptions>({
    job: "BLU", jobLevel: 80, clanIndex: 0, objective, statIndexes, attributeIds,
    evaluationFunction: createDamageGcdVectorEvaluator("BLU", 80, statIndexes),
    slots: [[gear(1, { MDMG: 1, INT: 400 }), gear(2, { MDMG: 1, INT: 250 })],
      [gear(3, { INT: 700 }), gear(4, { INT: 680, SPS: range(2.44).min }), gear(5, { INT: 800, SPS: range(2.47).min })]],
    foods: [{ itemId: 101, key: "plain", itemLevel: 795, baseParams: [] },
      { itemId: 102, key: "int", itemLevel: 795, baseParams: [{ baseParamId: 1, multiplier: 1.05, maxValue: 60 }] }],
    constraints: { gcdChoices: [2.44, 2.5] }, gcdToSpeedRange: range, speedAttributeId: 5,
    strategies: { singleJobCandidateProjection: mode, candidateUpperBound: "off" },
  });
}

test.each(["damage", "dps"] as const)("preserves every physical %s score and proves the optimum with coupled weapon classes", async objective => {
  const options = request(objective);
  const prepared = (await prepareExactMipModel(options))!;
  const priced = fixedWeaponPriceGroups(prepared, active)!;
  const axes = [prepared.weaponAttribute, prepared.mainAttribute, prepared.detAttribute, prepared.tenAttribute,
    prepared.crtAttribute, prepared.dhtAttribute, prepared.speedAttribute];
  let best;
  for (const first of options.slots[0]!) for (const second of options.slots[1]!) for (const food of options.foods) {
    const vector = getAttributeVector([first, second], food, attributeIds, undefined, statIndexes);
    const factors = prepared.factorEvaluator(vector)!;
    const q = priced.reduce((sum, group, i) => {
      const axis = axes[i];
      const physical = axis === undefined ? 0 : vector[axis]!;
      return sum + group.classes.find(entry => entry.min <= physical && physical <= entry.max)!.q;
    }, 0);
    expect(q).toBe(factorObjectiveLogScore(factors, objective === "dps"));
    if (factors.gcdCentiseconds !== 247 && betterFactors(factors, best, objective === "dps")) best = factors;
  }
  const projection = await projectSingleGcdPricedIncumbent(options, prepared, undefined, () => {}, true);
  expect(projection).toBeDefined();
  const weapon = prepared.groups.find(group => group.name === "weapon")!;
  expect(weapon.classes.length).toBeGreaterThan(1);
  expect(projection!.factorValues.get("weapon")).toEqual(new Set(weapon.classes.map(entry => entry.value)));
  for (const mode of ["on", "off"] as const) {
    const result = (await findBestLoadoutExactMip(request(objective, mode), true))!;
    const vector = getAttributeVector(result.selection, result.food, attributeIds, undefined, statIndexes);
    expect(prepared.factorEvaluator(vector)).toEqual(best);
  }
});

test("mixed-GCD pricing restores original weapon and main classes at the inclusive cutoff", async () => {
  const options = request("dps");
  const prepared = (await prepareExactMipModel(options))!;
  const legal: { main: number; q: number }[] = [];
  for (const first of options.slots[0]!) for (const second of options.slots[1]!) for (const food of options.foods) {
    const vector = getAttributeVector([first, second], food, attributeIds, undefined, statIndexes);
    const factors = prepared.factorEvaluator(vector)!;
    if (options.constraints!.gcdChoices!.includes(factors.gcdCentiseconds / 100)) {
      legal.push({ main: vector[prepared.mainAttribute]!, q: factorObjectiveLogScore(factors, true) });
    }
  }
  const cutoff = Math.max(...legal.map(({ q }) => q));
  const retained = prepareMixedGcdSignatureBound(options, prepared, cutoff, active)!;
  expect(retained.map(({ name }) => name)).toEqual(prepared.groups.map(({ name }) => name));
  const originalWeapon = prepared.groups.find(({ name }) => name === "weapon")!;
  expect(originalWeapon.classes.length).toBeGreaterThan(1);
  expect(retained.find(({ name }) => name === "weapon")).toBe(originalWeapon);
  for (const [index, group] of retained.entries()) {
    const original = prepared.groups[index]!;
    expect(group.classes.map(({ variable }) => variable)).toEqual(original.classes
      .filter(entry => group.classes.includes(entry)).map(({ variable }) => variable));
  }
  const originalMain = prepared.groups.find(({ name }) => name === "main")!;
  const retainedMain = retained.find(({ name }) => name === "main")!;
  expect(retainedMain.classes.length).toBeLessThan(originalMain.classes.length);
  for (const { main, q } of legal) {
    if (q === cutoff) expect(retainedMain.classes).toContain(originalMain.classes.find(({ min, max }) => min <= main && main <= max));
  }
});

test("requires fixed physical damage and a complete, matching original weapon relation", async () => {
  const prepared = (await prepareExactMipModel(request("damage")))!;
  const rowIndex = prepared.model.rows.findIndex(entry => entry.name === "weapon_total_sum");
  const row = prepared.model.rows[rowIndex]!;
  const weapon = prepared.groups.find(group => group.name === "weapon")!;
  const main = prepared.groups.find(group => group.name === "main")!;
  expect(fixedWeaponPriceGroups(prepared, active)).toBeDefined();
  expect(() => fixedWeaponPriceGroups(prepared, () => { throw new Error("cancelled"); })).toThrow("cancelled");
  prepared.model.rows[rowIndex] = { ...row, terms: new Map(row.terms).set("unexpected", 1) };
  expect(fixedWeaponPriceGroups(prepared, active)).toBeUndefined();
  prepared.model.rows[rowIndex] = row;
  weapon.classes.push(weapon.classes[0]!);
  expect(fixedWeaponPriceGroups(prepared, active)).toBeUndefined();
  weapon.classes.pop();
  const originalQ = main.classes[0]!.q;
  main.classes[0]!.q = Number.MAX_SAFE_INTEGER;
  expect(fixedWeaponPriceGroups(prepared, active)).toBeUndefined();
  main.classes[0]!.q = originalQ;
  prepared.model.finalMaximums[prepared.weaponAttribute]!++;
  expect(fixedWeaponPriceGroups(prepared, active)).toBeUndefined();
});
