import { expect, test, vi } from "vitest";
import { tightenPricedCoordinate } from "./priced-coordinate-support.ts";
import type { ProofChoice } from "./single-gcd-priced-dp.ts";
import type { RawFactorInterval } from "./single-gcd-signature-bound.ts";

const interval = (min: number, max: number, q: number): RawFactorInterval => ({ min, max, q, value: q + 10 });
const choices = (slot: number, ...vectors: number[][]): ProofChoice[] =>
  vectors.map((v, index) => ({ v, picks: [[slot, index]] }));
const integers = ({ min, max }: RawFactorInterval): number[] => Array.from({ length: max - min + 1 }, (_, i) => min + i);
const noCharge = () => {};

test.each([0, 1])("matches exhaustive one-coordinate support on axis %i with signed prices and gaps", (axis) => {
  const slots = [choices(0, [0, 2], [0, 0], [2, 1], [4, 0]), choices(1, [0, 1], [1, 0], [2, 2]),
    choices(2, [0, 0], [2, 1])];
  const classes = [
    [interval(0, 0, 2), interval(1, 2, 4), interval(4, 5, 8)],
    [interval(0, 1, 3), interval(2, 3, 5), interval(4, 5, 7)],
  ];
  const prices = [-3, 2];
  const other = 1 - axis;
  const otherResidual = Math.max(...classes[other]!.flatMap(entry => integers(entry).map(raw => entry.q - prices[other]! * raw)));
  const selections = slots.reduce<ProofChoice[][]>((prefixes, slot) =>
    prefixes.flatMap(prefix => slot.map(choice => [...prefix, choice])), [[]]);
  const scored = selections.flatMap(selection => {
    const raw = selection.reduce((sum, choice) => sum + choice.v[axis]!, 0);
    const factor = classes[axis]!.find(entry => entry.min <= raw && raw <= entry.max);
    if (!factor) return [];
    const otherRaw = selection.reduce((sum, choice) => sum + choice.v[other]!, 0);
    return [{ selection, raw, upper: factor.q + prices[other]! * otherRaw + otherResidual }];
  });

  for (let cutoff = 0; cutoff <= 28; cutoff++) {
    const supported = scored.filter(entry => entry.upper >= cutoff);
    const result = tightenPricedCoordinate(slots, classes, prices, cutoff, axis, noCharge);
    if (supported.length === 0) {
      expect(result).toBeUndefined();
      continue;
    }
    if (!result) throw new Error("missing support for a feasible coordinate");
    const kept = slots.map((slot, i) => slot.filter(choice => supported.some(entry => entry.selection[i] === choice)));
    expect(result.slots).toEqual(kept);
    result.slots.forEach((slot, index) => slot.forEach((choice, offset) => expect(choice).toBe(kept[index]![offset])));
    expect(new Set(result.classes[axis]!.flatMap(integers))).toEqual(new Set(supported.map(entry => entry.raw)));
    expect(result.classes[other]).toBe(classes[other]);
    for (const entry of result.classes[axis]!) {
      const original = classes[axis]!.find(factor => factor.min <= entry.min && factor.max >= entry.max);
      expect(entry.q).toBe(original?.q);
      expect(entry.value).toBe(original?.value);
    }
  }
});

test("cannot use two alternatives in the same physical slot to reach a coordinate", () => {
  expect(tightenPricedCoordinate([choices(0, [2], [3]), choices(1, [0])], [[interval(5, 5, 10)]],
    [0], 10, 0, noCharge)).toBeUndefined();
});

test("keeps a lower-gain choice with the same delta exactly at the cutoff", () => {
  const slots = [choices(0, [2, 0], [2, 1]), choices(1, [0, 0])];
  const classes = [[interval(2, 2, 10)], [interval(0, 1, 0)]];
  for (const [cutoff, index] of [[10, 0], [11, 1]] as const) {
    const result = tightenPricedCoordinate(slots, classes, [-4, 2], cutoff, 0, noCharge);
    expect(result && result.slots[0]).toEqual(slots[0]!.slice(index));
  }
});

test("declines unsafe integer arithmetic and out-of-limit inputs", () => {
  const spend = vi.fn();
  expect(tightenPricedCoordinate([choices(0, [2])], [[interval(0, 2, 1)]],
    [Number.MAX_SAFE_INTEGER], 0, 0, spend)).toBe(false);
  expect(tightenPricedCoordinate([choices(0, [0, 0])], [
    [{ ...interval(0, 0, 0), q: Number.MAX_SAFE_INTEGER }], [interval(0, 0, 1)],
  ], [0, 0], 0, 0, spend)).toBe(false);
  expect(tightenPricedCoordinate([choices(0, [0])], [[interval(0, 16_385, 1)]], [0], 0, 0, spend)).toBe(false);
});

test("propagates shared budget or cancellation failure", () => {
  const stopped = new Error("cancelled");
  const abort = vi.fn(() => { throw stopped; });
  expect(() => tightenPricedCoordinate([choices(0, [0])], [[interval(0, 0, 1)]], [1], 0, 0, abort)).toThrow(stopped);
  expect(abort).toHaveBeenCalledTimes(1);
});

test("declines a dense support calculation when the local work cap is reached", () => {
  const width = 8193;
  const dense = Array.from({ length: width }, (_, raw) => ({ v: [raw], picks: [] as ProofChoice["picks"] }));
  expect(tightenPricedCoordinate([dense, dense], [[interval(0, 16_384, 1)]], [0], 0, 0, noCharge)).toBe(false);
});
