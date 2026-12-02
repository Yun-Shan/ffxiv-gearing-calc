import { afterEach, expect, test, vi } from "vitest";
import { strictLogThresholdLoss } from "../core/exact-arithmetic.ts";
import { markCanonicalEvaluatorCandidateUpperBound } from "../exact-mip-candidate-upper-bound.ts";
import { factorObjectiveLogScore } from "../exact-mip/factor-model.ts";
import { necessaryJobRatio } from "../exact-mip/joint-arithmetic.ts";
import * as preparation from "../exact-mip/model-preparation.ts";
import * as pricing from "../exact-mip/single-gcd-signature-bound.ts";
import type { JointSearchOptions } from "../exact-mip/joint-types.ts";
import type { ExactMipOptions } from "../exact-mip/types.ts";
import { equippedSpeedRangeForGcd } from "../equipped-effects.ts";
import type { EquipInfo, FoodInfo } from "../types.ts";
import { applyFood, buildRawAttributes } from "./attributes.ts";
import { priceCoefficientSharedFoods, priceJointGcdCandidates } from "./coefficient-food-price.ts";
import { createExactScorer, integerDamageProduct, compareRational } from "./score.ts";
import { contextFor, equip, food, resultFor, statistics } from "./fixtures.helper.test.ts";
import { solveJointCoefficientPartitions } from "./coefficient-search.ts";
import type { JobContext, Rational } from "./types.ts";

afterEach(() => vi.restoreAllMocks());

test("the per-job necessary ratio subtracts the other exact bounds without floating-point rounding", () => {
  const denominator = 10n ** 30n;
  const needed = necessaryJobRatio({ numerator: 3n * denominator - 1n, denominator }, [
    { numerator: denominator - 1n, denominator },
    { numerator: 1n, denominator: 1n },
    { numerator: denominator - 2n, denominator },
  ], 1);
  expect(needed.numerator * denominator).toBe((denominator + 2n) * needed.denominator);
});

function mockFixture() {
  const foods = [food(201, 3), food(202, 3), food(203, 3)];
  const variants = [{ ...foods[0]!, key: "variant-1", physicalKey: "same" },
    { ...foods[0]!, key: "variant-2", physicalKey: "same" }, foods[1]!, foods[2]!];
  foods[0] = { ...foods[0]!, physicalKey: "same" };
  const contexts = [0, 1, 2].map((index) => contextFor(undefined, undefined, `job-${index}`));
  const jobs = contexts.map((context, index) => {
    const options: ExactMipOptions = { ...context.job.options, objective: "damage",
      foods: index === 1 ? variants : foods, constraints: { gcdChoices: [2.5] } };
    if (index === 1) markCanonicalEvaluatorCandidateUpperBound(options);
    return { ...context.job, options, baseline: context.factorEvaluator(buildRawAttributes(context, context.optimum.selection))! };
  });
  const source: JointSearchOptions = {
    jobs, commonSlots: ["body"], sharedFood: true, objective: "damage",
    equipmentIdentity: ({ key }) => key, foodIdentity: ({ physicalKey, key }) => physicalKey ?? key,
  };
  const args: Parameters<typeof priceCoefficientSharedFoods>[0] = {
    source, contexts, independentOptima: contexts.map(({ optimum }) => optimum),
    incumbent: { numerator: 29999n, denominator: 10000n }, fixedGcdJob: 1,
    remainingTimeLimit: () => 10_000, checkActive: () => {},
  };
  return { args, foods, variants, jobs, contexts };
}

function mockBound(mask: readonly number[]) {
  const prepared = {
    useDps: false, groups: Array.from({ length: 7 }, () => ({ name: "x", classes: [] })),
  } as unknown as NonNullable<Awaited<ReturnType<typeof preparation.prepareExactMipModel>>>;
  const prepare = vi.spyOn(preparation, "prepareExactMipModel").mockResolvedValue(prepared);
  const bound = vi.spyOn(pricing, "prepareSingleGcdIncumbentBound").mockReturnValue({
    foodMask: Uint8Array.from(mask), slotMasks: [], groups: [],
  });
  return { prepare, bound };
}

test("uses the original job denominator and preserves every physical key with any surviving variant", async () => {
  const f = mockFixture();
  const { bound } = mockBound([0, 1, 0, 1]);
  const retained = await priceCoefficientSharedFoods(f.args);
  expect(retained).toEqual([f.foods[0], f.foods[2]]);
  const expected = BigInt(factorObjectiveLogScore(f.jobs[1]!.baseline, false)) - 7n -
    strictLogThresholdLoss(9999n, 10000n);
  expect(bound.mock.calls[0]![2]).toBe(Number(expected));
  expect(f.jobs[1]!.options.foods).toEqual(f.variants);
});

test.each(["no incumbent", "weak threshold", "above one", "strategy off", "custom extractor",
  "missing canonical marker", "inactive job", "short budget", "not fixed GCD", "two jobs", "independent food",
  "one food", "over twenty foods", "missing optimum", "mismatched objective"])(
  "declines optional pricing when %s", async (reason) => {
    const f = mockFixture();
    const { prepare } = mockBound([0, 1, 0, 1]);
    if (reason === "no incumbent") f.args.incumbent = undefined;
    if (reason === "weak threshold") f.args.incumbent = { numerator: 298999n, denominator: 100000n };
    if (reason === "above one") f.args.incumbent = { numerator: 30001n, denominator: 10000n };
    if (reason === "strategy off") f.args.source.strategies = { jointFactorCuts: "off" };
    if (reason === "custom extractor") f.jobs[1]!.options.equipmentAttributeExtractor = (item) => item.baseParams;
    if (reason === "missing canonical marker") f.jobs[1]!.options = { ...f.jobs[1]!.options };
    if (reason === "inactive job") f.contexts[1]!.active = false;
    if (reason === "short budget") f.args.remainingTimeLimit = () => 999;
    if (reason === "not fixed GCD") f.jobs[1]!.options.constraints = { gcdChoices: [2.4, 2.5] };
    if (reason === "two jobs") {
      f.args.contexts = f.contexts.slice(0, 2);
      f.args.source.jobs = f.jobs.slice(0, 2);
      f.args.independentOptima = f.args.independentOptima.slice(0, 2);
    }
    if (reason === "independent food") f.args.source.sharedFood = false;
    if (reason === "one food") f.jobs[0]!.options.foods = f.foods.slice(0, 1);
    if (reason === "over twenty foods") f.jobs[0]!.options.foods = Array.from({ length: 21 }, () => f.foods[0]!);
    if (reason === "missing optimum") f.args.independentOptima = f.args.independentOptima.slice(0, 2);
    if (reason === "mismatched objective") f.jobs[1]!.options.objective = "dps";
    expect(await priceCoefficientSharedFoods(f.args)).toBe(f.args.source.jobs[0]!.options.foods);
    expect(prepare).not.toHaveBeenCalled();
  },
);

test("the 99% boundary is inclusive and a partial or empty mask cannot exclude food", async () => {
  const f = mockFixture();
  f.args.incumbent = { numerator: 299n, denominator: 100n };
  const { prepare, bound } = mockBound([1, 0]);
  expect(await priceCoefficientSharedFoods(f.args)).toBe(f.foods);
  expect(prepare).toHaveBeenCalledTimes(1);
  bound.mockReturnValueOnce({ foodMask: new Uint8Array(4), slotMasks: [], groups: [] });
  expect(await priceCoefficientSharedFoods(f.args)).toBe(f.foods);
  bound.mockReturnValueOnce({ foodMask: Uint8Array.from([1, 0, 1]), slotMasks: [], groups: [] });
  f.jobs[1]!.options.foods = f.variants.slice(0, 3);
  expect(await priceCoefficientSharedFoods(f.args)).toBe(f.foods);
});

test("unsupported model or pricing returns the original food domain; model failures propagate", async () => {
  const f = mockFixture();
  const { prepare, bound } = mockBound([0, 1, 0, 1]);
  prepare.mockResolvedValueOnce(undefined);
  expect(await priceCoefficientSharedFoods(f.args)).toBe(f.foods);
  bound.mockReturnValueOnce(undefined);
  expect(await priceCoefficientSharedFoods(f.args)).toBe(f.foods);
  const failure = new Error("model preparation failed");
  prepare.mockRejectedValueOnce(failure);
  await expect(priceCoefficientSharedFoods(f.args)).rejects.toBe(failure);
});

test("local budget exhaustion discards partial pricing while global errors propagate", async () => {
  const f = mockFixture();
  const { bound } = mockBound([0, 1, 0, 1]);
  const clock = vi.spyOn(performance, "now").mockReturnValue(0);
  bound.mockImplementationOnce((_options, _prepared, _minimum, check) => {
    clock.mockReturnValue(1_001);
    check();
    throw new Error("unreachable");
  });
  expect(await priceCoefficientSharedFoods(f.args)).toBe(f.foods);
  clock.mockReturnValue(0);
  const failure = new Error("global cancellation or timeout");
  let globalFailure: Error | undefined;
  f.args.checkActive = () => { if (globalFailure !== undefined) throw globalFailure; };
  bound.mockImplementationOnce((_options, _prepared, _minimum, check) => {
    globalFailure = failure;
    check();
    throw new Error("unreachable");
  });
  await expect(priceCoefficientSharedFoods(f.args)).rejects.toBe(failure);
});

test("real fixed-GCD pricing retains every food with a strictly better exhaustive joint score", async () => {
  const equipment = equip(301, [160, 5000, 2000, 700, 700, 100, 0]);
  const foods = [
    { ...food(401, 3, 1.5, 1000), physicalKey: "strong" },
    { ...food(402, 3, 1.5, 950), physicalKey: "incumbent" },
    { ...food(403, 3, 1.01, 10), physicalKey: "weak" },
  ];
  const contexts = [0, 1, 2].map((index) => {
    const context = contextFor([[equipment]], ["body"], `job-${index}`);
    const optimum = resultFor(context, [equipment], foods[0]);
    const final = applyFood(buildRawAttributes(context, optimum.selection), optimum.food, context.attributeIndexes);
    const factors = context.factorEvaluator(final)!;
    const gcd = factors.gcdCentiseconds / 100;
    context.job.options = markCanonicalEvaluatorCandidateUpperBound({ ...context.job.options,
      foods, constraints: { gcdChoices: [gcd] },
      gcdToSpeedRange: () => equippedSpeedRangeForGcd("SAM", 100, gcd),
    });
    context.optimum = optimum;
    context.optimumProduct = integerDamageProduct(factors);
    context.optimumGcd = factors.gcdCentiseconds;
    return context;
  });
  const source: JointSearchOptions = {
    jobs: contexts.map((context) => ({
      ...context.job,
      baseline: context.factorEvaluator(applyFood(buildRawAttributes(context, context.optimum.selection),
        context.optimum.food, context.attributeIndexes))!,
    })),
    commonSlots: ["body"], sharedFood: true, objective: "dps",
    equipmentIdentity: ({ key }) => key, foodIdentity: ({ physicalKey, key }) => physicalKey ?? key,
  };
  const score = createExactScorer(contexts, "dps");
  const incumbent = score(contexts.map((context) => resultFor(context, [equipment], foods[1])));
  const retained = await priceCoefficientSharedFoods({ source, contexts,
    independentOptima: contexts.map(({ optimum }) => optimum), incumbent, fixedGcdJob: 0,
    remainingTimeLimit: () => 10_000, checkActive: () => {},
  });
  expect(retained.map(({ itemId }) => itemId)).not.toContain(403);
  expect(retained.map(({ itemId }) => itemId)).toContain(401);
  for (const candidate of foods) {
    const value = score(contexts.map((context) => resultFor(context, [equipment], candidate)));
    if (compareRational(value, incumbent) > 0) expect(retained).toContain(candidate);
  }
});

test("DPS pricing uses the original faster-GCD denominator outside the fixed partition", async () => {
  const slow = equip(501, [160, 5000, 2000, 700, 700, 100, 0]);
  const base = contextFor([[slow]]);
  const slowGcd = base.factorEvaluator(buildRawAttributes(base, [slow]))!.gcdCentiseconds;
  const fastSpeed = equippedSpeedRangeForGcd("SAM", 100, (slowGcd - 1) / 100)!.min;
  const fast = equip(502, [160, 5000, 2000, 700, 700, fastSpeed, 0]);
  const foods = [food(511, 3, 1.5, 1000), food(512, 3, 1.5, 975), food(513, 3, 1.01, 10)];
  const contexts = [0, 1, 2].map((index) => {
    const context = contextFor([index === 0 ? [slow, fast] : [slow]], ["body"], `job-${index}`);
    const optimum = resultFor(context, [index === 0 ? fast : slow], foods[0]);
    const factors = context.factorEvaluator(applyFood(buildRawAttributes(context, optimum.selection),
      optimum.food, context.attributeIndexes))!;
    context.optimum = optimum;
    context.optimumProduct = integerDamageProduct(factors);
    context.optimumGcd = factors.gcdCentiseconds;
    context.job.options = markCanonicalEvaluatorCandidateUpperBound({ ...context.job.options, foods,
      ...(index === 0 ? { constraints: { gcdChoices: [slowGcd / 100] },
        gcdToSpeedRange: () => equippedSpeedRangeForGcd("SAM", 100, slowGcd / 100) } : {}),
    });
    return context;
  });
  expect(contexts[0]!.optimumGcd).toBe(slowGcd - 1);
  const source: JointSearchOptions = {
    jobs: contexts.map((context) => ({ ...context.job,
      baseline: context.factorEvaluator(applyFood(buildRawAttributes(context, context.optimum.selection),
        context.optimum.food, context.attributeIndexes))! })),
    commonSlots: ["body"], sharedFood: true, objective: "dps",
    equipmentIdentity: ({ key }) => key, foodIdentity: ({ key }) => key,
  };
  const score = createExactScorer(contexts, "dps");
  const incumbent = score(contexts.map((context) => resultFor(context, [slow], foods[1])));
  const independentOptima = contexts.map((context) => resultFor(context, [slow], foods[0]));
  const retained = await priceCoefficientSharedFoods({ source, contexts, independentOptima, incumbent, fixedGcdJob: 0,
    remainingTimeLimit: () => 10_000, checkActive: () => {} });
  expect(compareRational(score(independentOptima), incumbent)).toBe(1);
  expect(retained.map(({ itemId }) => itemId)).toContain(511);
  expect(retained.map(({ itemId }) => itemId)).not.toContain(513);
  for (const candidate of foods) {
    const value = score(contexts.map((context) => resultFor(context, [slow], candidate)));
    if (compareRational(value, incumbent) > 0) expect(retained).toContain(candidate);
  }
});

test("exhaustive equipment and food combinations keep every strict improvement", async () => {
  const weapon = equip(601, [160, 5000, 1500, 700, 700, 100, 0]);
  const bodies = [equip(602, [0, 0, 500, 0, 0, 0, 0]), equip(603, [0, 0, 400, 0, 200, 0, 0])];
  const foods = [food(611, 3, 1.5, 1000), food(612, 3, 1.5, 975), food(613, 3, 1.01, 10)];
  const contexts = [0, 1, 2].map((index) => {
    const context = contextFor([[weapon], bodies], ["weapon", "body"], `job-${index}`);
    const all = bodies.flatMap((body) => foods.map((candidate) => resultFor(context, [weapon, body], candidate)));
    const product = (result: typeof all[number]) => integerDamageProduct(context.factorEvaluator(
      applyFood(buildRawAttributes(context, result.selection), result.food, context.attributeIndexes))!);
    const optimum = all.reduce((best, next) => product(next) > product(best) ? next : best);
    const factors = context.factorEvaluator(applyFood(buildRawAttributes(context, optimum.selection),
      optimum.food, context.attributeIndexes))!;
    const gcd = factors.gcdCentiseconds / 100;
    context.optimum = optimum;
    context.optimumProduct = integerDamageProduct(factors);
    context.optimumGcd = factors.gcdCentiseconds;
    context.job.options = markCanonicalEvaluatorCandidateUpperBound({ ...context.job.options,
      foods, constraints: { gcdChoices: [gcd] },
      gcdToSpeedRange: () => equippedSpeedRangeForGcd("SAM", 100, gcd),
    });
    return context;
  });
  const source: JointSearchOptions = {
    jobs: contexts.map((context) => ({ ...context.job,
      baseline: context.factorEvaluator(applyFood(buildRawAttributes(context, context.optimum.selection),
        context.optimum.food, context.attributeIndexes))! })),
    commonSlots: ["body"], sharedFood: true, objective: "dps",
    equipmentIdentity: ({ key }) => key, foodIdentity: ({ key }) => key,
  };
  const score = createExactScorer(contexts, "dps");
  const bestBody = contexts[0]!.optimum.selection[1]!;
  const incumbent = score(contexts.map((context) => resultFor(context, [weapon, bestBody], foods[1])));
  const retained = await priceCoefficientSharedFoods({ source, contexts,
    independentOptima: contexts.map(({ optimum }) => optimum), incumbent, fixedGcdJob: 0,
    remainingTimeLimit: () => 10_000, checkActive: () => {},
  });
  expect(retained.map(({ itemId }) => itemId)).not.toContain(613);
  for (const body of bodies) for (const candidate of foods) {
    const value = score(contexts.map((context) => resultFor(context, [weapon, body], candidate)));
    if (compareRational(value, incumbent) > 0) expect(retained).toContain(candidate);
  }
});

test("ordinary joint GCD pricing retains every original variant in a strict improvement", async () => {
  const slowWeapon = equip(751, [160, 5000, 1500, 700, 700, 100, 0]);
  const alternateWeapon = { ...slowWeapon, variantKey: "alternate melds" };
  const weakWeapon = equip(752, [100, 4000, 1500, 700, 700, 100, 0]);
  const bodies = [equip(753, [0, 0, 500, 0, 0, 0, 0]), equip(754, [0, 0, 499, 0, 0, 0, 0]),
    equip(755, [0, 0, 0, 0, 0, 0, 0])];
  const reference = contextFor([[slowWeapon], bodies], ["weapon", "body"]);
  const slowGcd = reference.optimumGcd;
  const fastGcd = slowGcd - 1;
  const fastWeapon = equip(756, [160, 5000, 1500, 700, 700,
    equippedSpeedRangeForGcd("SAM", 100, fastGcd / 100)!.min, 0]);
  const bestFood = { ...food(761, 3, 1.5, 1000), physicalKey: "strong" };
  const alternateFood = { ...food(761, 3, 1.5, 995), key: "strong variant", physicalKey: "strong" };
  const incumbentFood = food(762, 3, 1.5, 975);
  const weakFood = food(763, 3, 1.01, 10);
  const asymmetricFoods = [food(764, 3, 1.01, 10), food(764, 3, 1.5, 1000)];
  const weapons = [slowWeapon, alternateWeapon, weakWeapon, fastWeapon];

  const evaluate = (context: JobContext, selection: EquipInfo[], meal: FoodInfo) => {
    const attributes = context.job.options.attributeIds.map((id) => selection.reduce((sum, item) =>
      sum + (item.baseParams.find(({ baseParamId }) => baseParamId === id)?.value ?? 0), 0));
    for (const { baseParamId, baseValue, multiplier, maxValue } of meal.baseParams) {
      const index = context.job.options.attributeIds.indexOf(baseParamId);
      const percent = Math.round(100 * (multiplier - 1));
      attributes[index] += Math.min(maxValue, Math.floor((attributes[index]! + (baseValue ?? 0)) * percent / 100));
    }
    const factors = context.factorEvaluator(attributes)!;
    const product = BigInt(factors.weaponDamage) * BigInt(factors.mainStat) * BigInt(factors.determination) *
      BigInt(factors.tenacity) * BigInt(factors.critical) * BigInt(factors.directHit);
    return { selection, food: meal, factors, product, gcd: BigInt(factors.gcdCentiseconds) };
  };
  type Candidate = ReturnType<typeof evaluate>;
  const bestDps = (candidates: Candidate[]) => candidates.reduce((best, candidate) =>
    candidate.product * best.gcd > best.product * candidate.gcd ? candidate : best);
  const jobs = asymmetricFoods.map((asymmetricFood, index) => {
    const context = contextFor([weapons, bodies], ["weapon", "body"], `job-${index}`);
    const foods = [bestFood, alternateFood, incumbentFood, weakFood, asymmetricFood];
    const all = weapons.flatMap((weapon) => bodies.flatMap((body) =>
      foods.map((meal) => evaluate(context, [weapon, body], meal))));
    const fixed = all.filter(({ gcd }) => gcd === BigInt(slowGcd));
    const optimum = bestDps(all.filter(({ gcd }) => gcd === BigInt(fastGcd) || gcd === BigInt(slowGcd)));
    const independent = bestDps(fixed);
    expect(optimum.gcd).toBe(BigInt(fastGcd));
    context.optimum = resultFor(context, optimum.selection, optimum.food);
    context.optimumProduct = optimum.product;
    context.optimumGcd = Number(optimum.gcd);
    context.job.options = markCanonicalEvaluatorCandidateUpperBound({
      ...context.job.options, foods, constraints: { gcdChoices: [slowGcd / 100] },
      gcdToSpeedRange: (gcd) => equippedSpeedRangeForGcd("SAM", 100, gcd),
    });
    return { context, fixed, optimum, independent };
  });
  const source: JointSearchOptions = {
    jobs: jobs.map(({ context, optimum }) => ({ ...context.job, baseline: optimum.factors })),
    commonSlots: ["body"], sharedFood: true, objective: "dps",
    equipmentIdentity: ({ key }) => key, foodIdentity: ({ physicalKey, itemId }) => physicalKey ?? String(itemId),
  };
  const score = (candidates: readonly Candidate[]) => candidates.reduce<Rational>((total, candidate, index) => {
    const optimum = jobs[index]!.optimum;
    const numerator = candidate.product * optimum.gcd;
    const denominator = optimum.product * candidate.gcd;
    return { numerator: total.numerator * denominator + numerator * total.denominator,
      denominator: total.denominator * denominator };
  }, { numerator: 0n, denominator: 1n });
  const incumbent = score(jobs.map(({ context }) => evaluate(context, [slowWeapon, bodies[0]!], incumbentFood)));
  const priced = await priceJointGcdCandidates({
    source, contexts: jobs.map(({ context }) => context), incumbent,
    independentOptima: jobs.map(({ context, independent }) => resultFor(context, independent.selection, independent.food)),
    remainingTimeLimit: () => 10_000, checkActive: () => {},
  });
  if (priced === undefined) throw new Error("pricing removed every feasible shared assignment");
  const remainingFoodKeys = new Set(priced.jobs[0]!.options.foods.map(source.foodIdentity));
  for (const [index, { options }] of priced.jobs.entries()) {
    expect(options.slots[0]).not.toContain(weakWeapon);
    expect(options.foods).not.toContain(weakFood);
    expect(options.foods).not.toContain(asymmetricFoods[index]);
    expect(new Set(options.foods.map(source.foodIdentity))).toEqual(remainingFoodKeys);
  }

  const improving: Candidate[][] = [];
  for (const left of jobs[0]!.fixed) for (const right of jobs[1]!.fixed) {
    if (left.selection[1] !== right.selection[1] || source.foodIdentity(left.food) !== source.foodIdentity(right.food)) continue;
    const value = score([left, right]);
    if (value.numerator * incumbent.denominator <= incumbent.numerator * value.denominator) continue;
    improving.push([left, right]);
    for (const [index, candidate] of [left, right].entries()) {
      const { slots, foods } = priced.jobs[index]!.options;
      expect(foods).toContain(candidate.food);
      for (const [slot, item] of candidate.selection.entries()) expect(slots[slot]).toContain(item);
    }
  }
  const improvingVariants = improving.flat();
  expect(improvingVariants.some(({ food }) => food === bestFood)).toBe(true);
  expect(improvingVariants.some(({ food }) => food === alternateFood)).toBe(true);
  expect(improvingVariants.some(({ selection }) => selection[0] === alternateWeapon && selection[1] === bodies[1])).toBe(true);
});

test("the coefficient proof keeps the legal incumbent and matches exhaustive shared foods after pricing", async () => {
  const weapon = equip(701, [160, 5000, 2000, 700, 700, 0, 0]);
  const slow = equip(702, [0, 0, 0, 0, 0, 100, 0]);
  const reference = contextFor([[weapon], [slow]], ["weapon", "body"]);
  const slowGcd = reference.factorEvaluator(buildRawAttributes(reference, [weapon, slow]))!.gcdCentiseconds;
  const fastSpeed = equippedSpeedRangeForGcd("SAM", 100, (slowGcd - 1) / 100)!.min;
  const fast = equip(703, [0, 0, 0, 0, 0, fastSpeed, 0]);
  const contexts = [0, 1, 2].map((index) => {
    const context = contextFor([[weapon], [slow, fast]], ["weapon", "body"], `job-${index}`);
    const foods = [
      { ...food(711, 3, 1.5, index === 0 ? 1000 : 975), physicalKey: "A" },
      { ...food(712, 3, 1.5, index === 0 ? 975 : 1000), physicalKey: "B" },
      { ...food(713, 3, 1.01, 10), physicalKey: "C" },
    ];
    const optimum = resultFor(context, [weapon, slow], foods[index === 0 ? 0 : 1]);
    const factors = context.factorEvaluator(applyFood(buildRawAttributes(context, optimum.selection),
      optimum.food, context.attributeIndexes))!;
    context.optimum = optimum;
    context.optimumProduct = integerDamageProduct(factors);
    context.optimumGcd = factors.gcdCentiseconds;
    context.job.options = markCanonicalEvaluatorCandidateUpperBound({ ...context.job.options, foods, objective: "damage" });
    context.coefficientDomainOptima = [{ result: optimum, model: {
      evaluationFunction: context.job.options.evaluationFunction,
      ...(index === 0 ? { constraints: { gcdChoices: [slowGcd / 100] },
        gcdToSpeedRange: () => equippedSpeedRangeForGcd("SAM", 100, slowGcd / 100) } : {}),
    } }];
    return context;
  });
  const model: JointSearchOptions = {
    jobs: contexts.map((context) => ({ ...context.job,
      baseline: context.factorEvaluator(applyFood(buildRawAttributes(context, context.optimum.selection),
        context.optimum.food, context.attributeIndexes))! })),
    commonSlots: ["body"], sharedFood: true, objective: "damage",
    equipmentIdentity: ({ key }) => key, foodIdentity: ({ physicalKey }) => physicalKey!,
  };
  const score = createExactScorer(contexts, "damage");
  const shared = [0, 1, 2].map((foodIndex) => contexts.map((context) =>
    resultFor(context, [weapon, slow], context.job.options.foods[foodIndex])));
  const optimum = shared.reduce((best, next) => compareRational(score(next), score(best)) > 0 ? next : best);
  let incumbent = { score: score(optimum), results: optimum };
  const original = incumbent;
  const progress: string[] = [];
  await solveJointCoefficientPartitions({
    contexts, model, projections: new Map(), incumbent: () => incumbent, exactScore: score,
    updateBest: (value, results) => {
      if (compareRational(value, incumbent.score) > 0) incumbent = { score: value, results: [...results] };
    },
    mutable: statistics(), onProgress: (message) => progress.push(message), baselineExecutor: undefined,
    baselineConcurrency: 1, remainingTimeLimit: () => 10_000, assertWithinBudget: () => {},
  });
  expect(progress.some((message) => message.includes("严格改进必要上界排除了"))).toBe(true);
  expect(incumbent).toBe(original);
  for (const results of shared) expect(compareRational(score(results), incumbent.score)).toBeLessThanOrEqual(0);
  const withoutPricing: string[] = [];
  model.strategies = { jointFactorCuts: "off" };
  await solveJointCoefficientPartitions({
    contexts, model, projections: new Map(), incumbent: () => incumbent, exactScore: score,
    updateBest: (value, results) => {
      if (compareRational(value, incumbent.score) > 0) incumbent = { score: value, results: [...results] };
    },
    mutable: statistics(), onProgress: (message) => withoutPricing.push(message), baselineExecutor: undefined,
    baselineConcurrency: 1, remainingTimeLimit: () => 10_000, assertWithinBudget: () => {},
  });
  expect(withoutPricing.some((message) => message.includes("严格改进必要上界排除了"))).toBe(false);
  expect(incumbent).toBe(original);
});
