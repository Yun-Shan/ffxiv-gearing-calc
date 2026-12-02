import { expect, test } from "vitest";
import { gameData } from "../data.ts";
import { createIntegerDamageFactorEvaluator, createSearchIntegerDamageFactorEvaluator, integerDamageUtilityCertificate } from "./equipped-effects.ts";
import type { Stat } from "../types.ts";

const indexes = () => new Map<Stat, number>([["PDMG", 0], ["STR", 1], ["CRT", 2], ["DET", 3],
  ["DHT", 4], ["SKS", 5], ["TEN", 6], ["INT", 7], ["MDMG", 8], ["SPS", 9]]);

test("factory utility certificates bind copied coordinates and reject unregistered closures", () => {
  const original = indexes();
  const evaluator = createIntegerDamageFactorEvaluator("SAM", 100, original, 0);
  const values = [150, 3000, 600, 500, 400, 100, 0, 0, 0, 0];
  const factors = evaluator(values);
  const certificate = integerDamageUtilityCertificate(evaluator);
  expect(certificate).toBeDefined();
  original.set("STR", 0);
  expect(evaluator(values)).toEqual(factors);
  expect(integerDamageUtilityCertificate(evaluator)).toEqual(certificate);
  expect(integerDamageUtilityCertificate((attributes) => evaluator(attributes))).toBeUndefined();
  expect(integerDamageUtilityCertificate(createIntegerDamageFactorEvaluator("SAM", 100, original, 0))?.key).not.toBe(certificate!.key);
});

test("utility certificates capture the coefficients used by their evaluator", () => {
  const defaultEvaluator = createIntegerDamageFactorEvaluator("SAM", 100, indexes(), 0);
  const explicitDefault = createIntegerDamageFactorEvaluator("SAM", 100, indexes(), 0, { critical: 1, directHit: 1 });
  const coefficients = { critical: 1.0137, directHit: 0.9731 };
  const weighted = createIntegerDamageFactorEvaluator("SAM", 100, indexes(), 0, coefficients);
  const values = [150, 3000, 600, 500, 400, 100, 0, 0, 0, 0];
  const result = weighted(values);
  const certificate = integerDamageUtilityCertificate(weighted);
  expect(integerDamageUtilityCertificate(explicitDefault)).toEqual(integerDamageUtilityCertificate(defaultEvaluator));
  expect(certificate?.key).not.toBe(integerDamageUtilityCertificate(defaultEvaluator)?.key);
  coefficients.critical = 1;
  coefficients.directHit = 1;
  expect(weighted(values)).toEqual(result);
  expect(integerDamageUtilityCertificate(weighted)).toEqual(certificate);
});

test("utility equality distinguishes GCD assignments with the same weight pairs", () => {
  const job = { job: "SAM", jobLevel: 100, statIndexes: indexes(), clanIndex: 0 } as const;
  const first = { gcdChoices: [2.15, 2.16], critical: 0.5, directHit: 1 };
  const second = { gcdChoices: [2.14], critical: 2, directHit: 1 };
  const certificateFor = (damageCoefficientGroups: (typeof first)[]) =>
    integerDamageUtilityCertificate(createSearchIntegerDamageFactorEvaluator({ ...job, damageCoefficientGroups }));
  const certificate = certificateFor([first, second]);
  expect(certificateFor([second, first])).toEqual(certificate);
  expect(certificateFor([
    { ...first, gcdChoices: second.gcdChoices },
    { ...second, gcdChoices: first.gcdChoices },
  ])?.key).not.toBe(certificate?.key);
});

test("certificate keys reflect numerical formula dependencies and ignore trait constants", () => {
  const evaluator = createIntegerDamageFactorEvaluator("SAM", 100, indexes(), 0);
  const key = integerDamageUtilityCertificate(evaluator)!.key;
  expect(integerDamageUtilityCertificate(createIntegerDamageFactorEvaluator("SAM", 100, indexes(), 4))!.key).not.toBe(key);
  expect(integerDamageUtilityCertificate(createIntegerDamageFactorEvaluator("SAM", 90, indexes(), 0))!.key).not.toBe(key);
  expect(integerDamageUtilityCertificate(createIntegerDamageFactorEvaluator("BLU", 80, indexes(), 0))!.key).not.toBe(key);
  const level = gameData.jobLevelModifiers[100]!;
  for (const field of ["main", "sub", "div", "det", "detTrunc", "ap"] as const) {
    const previous = level[field];
    try {
      level[field] = previous + 1;
      expect(integerDamageUtilityCertificate(evaluator)!.key, field).not.toBe(key);
    } finally { level[field] = previous; }
  }
  const schema = gameData.jobSchemas.SAM!;
  const oldParty = schema.partyBonus;
  const oldTrait = schema.traitDamageMultiplier;
  const oldStrength = schema.statModifiers!.STR;
  try {
    schema.partyBonus = 1.11;
    expect(integerDamageUtilityCertificate(evaluator)!.key).not.toBe(key);
    schema.partyBonus = oldParty;
    schema.statModifiers!.STR = oldStrength! + 100;
    expect(integerDamageUtilityCertificate(evaluator)!.key).not.toBe(key);
    schema.statModifiers!.STR = oldStrength;
    schema.traitDamageMultiplier = oldTrait! + 1;
    expect(integerDamageUtilityCertificate(createIntegerDamageFactorEvaluator("SAM", 100, indexes(), 0))!.key).toBe(key);
  } finally {
    schema.partyBonus = oldParty; schema.traitDamageMultiplier = oldTrait;
    schema.statModifiers!.STR = oldStrength;
  }
});

test("the utility certificate binds the combat modifier captured by the evaluator", () => {
  const schema = gameData.jobSchemas.WAR;
  const original = schema.gcdModifier;
  const before = createIntegerDamageFactorEvaluator("WAR", 100, indexes(), 0);
  const key = integerDamageUtilityCertificate(before)!.key;
  try {
    schema.gcdModifier = 95;
    const after = createIntegerDamageFactorEvaluator("WAR", 100, indexes(), 0);
    expect(before([])?.gcdCentiseconds).toBe(250);
    expect(after([])?.gcdCentiseconds).toBe(237);
    expect(integerDamageUtilityCertificate(before)!.key).toBe(key);
    expect(integerDamageUtilityCertificate(after)!.key).not.toBe(key);
  } finally {
    schema.gcdModifier = original;
  }
});
