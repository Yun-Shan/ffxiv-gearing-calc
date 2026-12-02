import { describe, expect, test, vi } from "vitest";
import { createEquivalentAnchorSeedChoice, createSeedResults } from "./warm-start.ts";
import { applyFood, buildRawAttributes } from "./attributes.ts";
import type { CommonChoice, JobContext, JointLoadoutV3Options } from "./types.ts";
import type { SharedSlotProjection } from "../types.ts";
import type { ExactMipOptions } from "../exact-mip/types.ts";
import {
  choice,
  contextFor,
  equip,
  food,
  optionsFor,
} from "./fixtures.helper.test.ts";
import { equipmentIdentity } from "../equipment-identity.ts";
import { throwIfCancelled } from "../cancellation.ts";

function seedFor(
  context: JobContext,
  overrides: Partial<JointLoadoutV3Options> = {},
  projections = new Map<string, SharedSlotProjection>(),
) {
  return createSeedResults({
    options: { ...optionsFor([context]), ...overrides },
    contexts: [context],
    commonSlotProjections: projections,
  });
}

describe("seed feasibility and shared-choice reconstruction", () => {
  test("transfers a complete anchor only through destination candidates and checks the destination GCD", () => {
    const body = equip(11, [0, 100, 200, 0, 0, 60]);
    const anchorWeapon = equip(12, [100, 3_000, 200]);
    const otherWeapon = equip(13, [100, 3_000, 200]);
    const targetFavorite = equip(14, [100, 3_000, 900]);
    const anchor = contextFor([[anchorWeapon], [body]], ["weapon", "body"]);
    const target = contextFor([[body], [targetFavorite, otherWeapon]], ["body", "weapon"]);
    target.job.id = "target";
    const seed = seedFor(target);
    expect(seed(new Map(), undefined, anchor)?.[0]?.selection).toEqual([body, otherWeapon]);
    target.constraints = { speedMax: 59 };
    expect(seed(new Map(), undefined, anchor)).toBeUndefined();
  });

  test("reconstructs shared choices and preserves the original private choices", () => {
    const originalShared = equip(1, [100, 3000, 400]);
    const projectedShared = equip(2, [100, 3000, 200]);
    const privateOriginal = equip(3, [0, 0, 0], { variantKey: "empty" });
    const privateAlternative = equip(3, [0, 0, 200], { variantKey: "critical-meld" });
    const context = contextFor(
      [[originalShared, projectedShared], [privateOriginal, privateAlternative]],
      ["body", "head"],
    );
    const originalSelection = [...context.optimum.selection];
    const seed = seedFor(context)(
      new Map([["body", choice([context], projectedShared)]]),
      undefined,
    )!;
    expect(seed[0]!.selection).toEqual([projectedShared, privateOriginal]);
    const attributes = buildRawAttributes(context, seed[0]!.selection);
    expect(attributes).toEqual([100, 3000, 200, 0, 0, 0, 0]);
    expect(seed[0]!.damage).toBe(context.job.options.evaluationFunction(attributes)!.damage);
    expect(context.optimum.selection).toEqual(originalSelection);
  });

  test.each([
    { gcd: 9 },
    { gcdChoices: [9] },
    { speedMin: 101 },
    { speedMax: 99 },
    { toughMin: 1 },
    { toughnessMinPercent: 1 },
    { maxToughnessMode: true },
  ])("rejects a reconstructed seed that violates %j", (constraints) => {
    const context = contextFor();
    context.constraints = constraints;
    expect(seedFor(context)(new Map(), undefined)).toBeUndefined();
  });

  test("converted mitigation and global maximum toughness are checked against final food attributes", () => {
    const context = contextFor([
      [equip(1, [100, 3000, 400, 300, 200, 100, 10])],
    ]);
    context.constraints = {
      toughnessMinPercent: 10,
      maxToughnessMode: true,
      toughMin: 11,
    };
    context.job.options.toughnessPercentToMinimum = function (this: ExactMipOptions, percent) {
      expect(this).toBe(context.job.options);
      return percent + 2;
    };
    context.optimum.maximumToughness = 13;
    const toughFood = {
      itemId: 1,
      itemLevel: 795,
      key: "tough",
      baseParams: [{ baseParamId: 7, multiplier: 1.3, maxValue: 3 }],
    };
    expect(
      seedFor(context)(new Map(), {
        key: "tough",
        foods: new Map([[context.job.id, toughFood]]),
      })![0]!.food,
    ).toBe(toughFood);
    context.optimum.maximumToughness = 14;
    expect(
      seedFor(context)(new Map(), {
        key: "tough",
        foods: new Map([[context.job.id, toughFood]]),
      }),
    ).toBeUndefined();
  });

  test.each([
    "speed-unmapped",
    "speed-absent",
    "tough-unmapped",
    "tough-absent",
  ])("rejects incomplete constraint metadata: %s", (kind) => {
    const context = contextFor();
    context.constraints = kind.startsWith("speed")
      ? { speedMin: 0 }
      : { toughMin: 0 };
    if (kind === "speed-unmapped") context.job.options.speedAttributeId = 99;
    if (kind === "speed-absent") delete context.job.options.speedAttributeId;
    if (kind === "tough-unmapped")
      context.job.options.toughnessAttributeId = 99;
    if (kind === "tough-absent")
      delete context.job.options.toughnessAttributeId;
    expect(seedFor(context)(new Map(), undefined)).toBeUndefined();
  });

  test("rejects undefined factors, missing fixed identity, and nonfinite official evaluations", () => {
    const context = contextFor();
    expect(
      seedFor(context)(
        new Map([["body", choice([context], equip(999))]]),
        undefined,
      ),
    ).toBeUndefined();
    const originalEvaluator = context.factorEvaluator;
    context.factorEvaluator = () => undefined;
    expect(seedFor(context)(new Map(), undefined)).toBeUndefined();
    context.factorEvaluator = originalEvaluator;
    context.job.options.evaluationFunction = () => ({
      damage: Number.NaN,
      gcd: 2.5,
    });
    expect(seedFor(context)(new Map(), undefined)).toBeUndefined();
    context.job.options.evaluationFunction = () => undefined;
    expect(seedFor(context)(new Map(), undefined)).toBeUndefined();
  });

  test("projected ring replacements must exist as a complete ordered legal pair", () => {
    const a = equip(1);
    const b = equip(2);
    const c = equip(3);
    const ab = { ...equip(10), ringEquips: [a, b] as const };
    const cb = { ...equip(11), ringEquips: [c, b] as const };
    const context = contextFor([[ab, cb]], ["pair"]);
    const projections = new Map<string, SharedSlotProjection>([
      ["ring", { commonSlot: "ring", slotName: "pair", ringIndex: 0 }],
    ]);
    const fixed = new Map([["ring", choice([context], c)]]);
    expect(
      seedFor(
        context,
        { commonSlots: ["ring"] },
        projections,
      )(fixed, undefined)![0]!.selection,
    ).toEqual([cb]);
    expect(
      seedFor(
        context,
        { commonSlots: ["ring"] },
        projections,
      )(new Map([["ring", choice([context], equip(99))]]), undefined),
    ).toBeUndefined();
    context.optimum.selection = [equip(10)];
    expect(
      seedFor(
        context,
        { commonSlots: ["ring"] },
        projections,
      )(fixed, undefined),
    ).toBeUndefined();
    expect(equipmentIdentity(c)).not.toBe(equipmentIdentity(a));
  });

  test("factorized ring seeds enforce uniqueness even when only one ring was fixed", () => {
    const a = equip(1, undefined, { ringSlotIndex: 0, isUnique: true });
    const b = equip(2, undefined, { ringSlotIndex: 1, isUnique: true });
    const duplicated = { ...a, ringSlotIndex: 1 as const };
    const context = contextFor([[a], [b, duplicated]], ["ring", "ring2"]);
    const fixed = new Map([["ring2", choice([context], duplicated)]]);
    expect(
      seedFor(context, {
        commonSlots: ["ring2"],
        factorizedSharedRingPair: true,
      })(fixed, undefined),
    ).toBeUndefined();
    expect(
      seedFor(context, {
        commonSlots: ["ring"],
        factorizedSharedRingPair: true,
      })(new Map(), undefined),
    ).toHaveLength(1);
  });

  test("marked rings enforce uniqueness for direct seeds without factorized rings", () => {
    const first = equip(1, undefined, { ringSlotIndex: 0, isUnique: true });
    const original = equip(2, undefined, { ringSlotIndex: 1, isUnique: false });
    const duplicate = { ...first, ringSlotIndex: 1 as const };
    const context = contextFor([[first], [original, duplicate]], ["ring", "ring2"]);
    expect(seedFor(context)(new Map([["ring2", choice([context], duplicate)]]), undefined)).toBeUndefined();
  });

  test.each(["gcd", "gcdChoices"] as const)("checks mapped %s ranges against speed after food", (kind) => {
    const context = contextFor();
    const selectedFood = food(1, 6);
    const raw = buildRawAttributes(context, context.optimum.selection);
    const final = applyFood(raw, selectedFood, context.attributeIndexes);
    const gcd = context.factorEvaluator(final)!.gcdCentiseconds / 100;
    const actualSpeed = final[5]!;
    context.constraints = kind === "gcd" ? { gcd } : { gcdChoices: [gcd, gcd + 0.01] };
    context.job.options.gcdToSpeedRange = function (this: ExactMipOptions, choice) {
      expect(this).toBe(context.job.options);
      return choice === gcd ? { min: actualSpeed - 10, max: actualSpeed - 1 }
        : { min: actualSpeed + 1, max: actualSpeed + 10 };
    };
    const foodChoice = { key: selectedFood.key, foods: new Map([[context.job.id, selectedFood]]) };
    expect(seedFor(context)(new Map(), foodChoice)).toBeUndefined();
    context.job.options.gcdToSpeedRange = function (this: ExactMipOptions) {
      expect(this).toBe(context.job.options);
      return { min: actualSpeed, max: actualSpeed };
    };
    expect(seedFor(context)(new Map(), foodChoice)?.[0]?.food).toBe(selectedFood);
  });
});

describe("shared anchor seeds with an absent equipment key", () => {
  function ringFixture() {
    const source = equip(1, [0, 0, 100], { ringSlotIndex: 0, isUnique: true });
    const opposite = equip(2, [0, 0, 20], { ringSlotIndex: 1, isUnique: true });
    const duplicate = equip(2, [0, 0, 100], { ringSlotIndex: 0, isUnique: true });
    const equivalent = equip(3, [0, 0, 100], { ringSlotIndex: 0, isUnique: false });
    const different = equip(4, [0, 0, 100, 0, 0, 20], { ringSlotIndex: 0, isUnique: false });
    const slots = [[equip(9)], [source, different, duplicate, equivalent], [opposite]];
    const slotNames = ["weapon", "ring", "ring2"];
    const contexts = [contextFor(slots, slotNames, "anchor"), contextFor(slots, slotNames, "other")];
    const commonSlots = ["ring", "ring2"];
    const options: JointLoadoutV3Options = { ...optionsFor(contexts), commonSlots, foodStrategy: "shared" };
    const commonChoicesByName = new Map([
      ["ring", [different, duplicate, equivalent].map(item => choice(contexts, item))],
      ["ring2", [choice(contexts, opposite)]],
    ]);
    const args = {
      options, contexts, commonChoicesByName, commonSlotProjections: new Map<string, SharedSlotProjection>(),
      checkBudget: vi.fn(),
    };
    return { args, contexts, source, equivalent, opposite, commonChoicesByName };
  }

  test.each(["on", "auto"] as const)("uses a real compatible variant when feasibleSeeds is %s", (mode) => {
    const { args, contexts, source, equivalent, opposite, commonChoicesByName } = ringFixture();
    args.options.strategies = { feasibleSeeds: mode };
    const fixed = new Map<string, CommonChoice>();
    const find = createEquivalentAnchorSeedChoice(args)!;
    expect(commonChoicesByName.get("ring")?.some(({ key }) => key === equipmentIdentity(source))).toBe(false);
    const selected = find(contexts[0]!, "ring", fixed);
    expect(selected?.key).toBe(equipmentIdentity(equivalent));
    fixed.set("ring", selected!);
    fixed.set("ring2", commonChoicesByName.get("ring2")![0]!);
    const build = createSeedResults(args);
    expect(build(fixed, undefined)?.map(({ selection }) => selection.slice(1))).toEqual([
      [equivalent, opposite], [equivalent, opposite],
    ]);
    expect(contexts[0]!.optimum.selection[1]).toBe(source);
    expect(commonChoicesByName.get("ring")).toHaveLength(3);
  });

  test("rejects an anchor with only unequal or incompatible surviving variants", () => {
    const { args, contexts, commonChoicesByName } = ringFixture();
    commonChoicesByName.get("ring")!.pop();
    expect(createEquivalentAnchorSeedChoice(args)?.(contexts[0]!, "ring", new Map())).toBeUndefined();
  });

  test("uses the already fixed counterpart to check an equivalent second ring", () => {
    const { args, contexts, opposite, commonChoicesByName } = ringFixture();
    const anchor = contexts[0]!;
    const original = { ...opposite, itemId: 11 };
    const [weapon, first] = anchor.job.options.slots;
    anchor.job.options.slots = [weapon!, first!, [original, opposite]];
    anchor.optimum.selection[2] = original;
    const find = createEquivalentAnchorSeedChoice(args)!;
    expect(find(anchor, "ring2", new Map())).toBeUndefined();
    const fixed = new Map([["ring", commonChoicesByName.get("ring")!.at(-1)!]]);
    expect(find(anchor, "ring2", fixed)?.key).toBe(equipmentIdentity(opposite));
    commonChoicesByName.delete("ring");
    expect(find(anchor, "ring2", fixed)).toBeUndefined();
  });

  test("matches an ordinary non-ring slot without a counterpart", () => {
    const source = equip(1);
    const replacement = equip(2);
    const anchor = contextFor([[source, replacement]], ["body"], "anchor");
    const contexts = [anchor, contextFor([[replacement]], ["body"], "other")];
    const selected = choice(contexts, replacement);
    const find = createEquivalentAnchorSeedChoice({
      options: { foodStrategy: "shared" },
      contexts,
      commonChoicesByName: new Map([["body", [selected]]]),
      commonSlotProjections: new Map(),
      checkBudget: () => {},
    });
    expect(find?.(anchor, "body", new Map())).toBe(selected);
  });

  test("strategy off skips candidate inspection", () => {
    const { args } = ringFixture();
    args.options.strategies = { feasibleSeeds: "off" };
    expect(createEquivalentAnchorSeedChoice(args)).toBeUndefined();
    expect(args.checkBudget).not.toHaveBeenCalled();
  });

  test("skips custom extractors and dynamic private equipment", () => {
    const { args, contexts } = ringFixture();
    contexts[0]!.job.options.equipmentAttributeExtractor = (item) => item.baseParams;
    expect(createEquivalentAnchorSeedChoice(args)).toBeUndefined();
    delete contexts[0]!.job.options.equipmentAttributeExtractor;
    const [weapon, ...rings] = contexts[0]!.job.options.slots;
    contexts[0]!.job.options.slots = [[{
      ...weapon![0]!,
      resistanceWeaponAdjust: { stats: ["CRT"], maxEachStat: 1, maxTotalStats: 1 },
    }], ...rings];
    expect(createEquivalentAnchorSeedChoice(args)).toBeUndefined();
  });

  test("skips ring projections and oversized private or common domains", () => {
    const { args, contexts, commonChoicesByName } = ringFixture();
    args.commonSlotProjections.set("ring", { commonSlot: "ring", slotName: "pair", ringIndex: 0 });
    expect(createEquivalentAnchorSeedChoice(args)).toBeUndefined();
    args.commonSlotProjections.clear();
    const [weapon, ...rings] = contexts[0]!.job.options.slots;
    contexts[0]!.job.options.slots = [Array.from({ length: 65 }, () => weapon![0]!), ...rings];
    expect(createEquivalentAnchorSeedChoice(args)).toBeUndefined();
    contexts[0]!.job.options.slots = [weapon!, ...rings];
    commonChoicesByName.set("ring", Array.from({ length: 65 }, () => choice(contexts, equip(20))));
    expect(createEquivalentAnchorSeedChoice(args)?.(contexts[0]!, "ring", new Map())).toBeUndefined();
  });

  test("checks cancellation while preparing the bounded private menus", () => {
    const { args } = ringFixture();
    const cancelled = () => true;
    expect(() => createEquivalentAnchorSeedChoice({ ...args, checkBudget: () => throwIfCancelled(cancelled) }))
      .toThrow(expect.objectContaining({ name: "AbortError" }));
  });

  test("reverts to the normal fallback when the local inspection time expires", () => {
    const { args, contexts } = ringFixture();
    const clock = vi.spyOn(performance, "now").mockReturnValue(0);
    try {
      const find = createEquivalentAnchorSeedChoice(args)!;
      clock.mockReturnValue(2_000);
      expect(find(contexts[0]!, "ring", new Map())).toBeUndefined();
    } finally {
      clock.mockRestore();
    }
  });
});
