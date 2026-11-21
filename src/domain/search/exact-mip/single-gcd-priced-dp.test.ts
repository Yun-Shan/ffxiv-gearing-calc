import { expect, test, vi } from "vitest";
import { roundedLog } from "../core/exact-arithmetic.ts";
import { enumeratePricedBranch, type ProofChoice } from "./single-gcd-priced-dp.ts";
import type { RawFactorInterval } from "./single-gcd-signature-bound.ts";

const zero = [0, 0, 0, 0, 0, 0, 0];
const active = () => {};
const budget = () => ({ setup: 0, transitions: 0 });
const sum = (left: number[], right: number[]) => left.map((n, i) => n + right[i]!);
const exactProduct = (factors: number[]) => factors.slice(0, 6).reduce((p, factor) => p * BigInt(factor), 1n);

function choices(slot: number, values: number[][]): ProofChoice[] {
  return values.map((v, index) => ({ v, picks: [[slot, index]] }));
}

test("keeps a slower GCD that wins by one DPS unit despite a lower rounded log score", () => {
  const n = 2_204_647;
  const point = (raw: number, value: number, sign = 1) => ({ min: raw, max: raw, value, q: sign * roundedLog(value) });
  // The two exact objectives simplify to n² and (n−1)(n+1).
  const classes = [
    [point(0, n * 250), point(1, (n - 1) * 249)], [point(0, n), point(1, n + 1)],
    ...Array.from({ length: 4 }, () => [point(0, 1)]), [point(0, 250, -1), point(1, 249, -1)],
  ];
  const fastQ = roundedLog((n - 1) * 249) + roundedLog(n + 1) - roundedLog(249);
  const leaves = new Map<number, { q: number; score: bigint }>();
  const slots = [choices(0, [zero, [1, 1, 0, 0, 0, 0, 1]])];
  expect(enumeratePricedBranch(slots, classes, zero, () => fastQ - classes.length, budget(), active,
    (_, values, q) => leaves.set(values[6]!, { q, score: exactProduct(values) / BigInt(values[6]!) }))).toBe(true);
  expect(leaves.get(249)).toEqual({ q: fastQ, score: BigInt(n) ** 2n - 1n });
  expect(leaves.get(250)).toEqual({ q: fastQ - 1, score: BigInt(n) ** 2n });
});

function fixture() {
  return [
    choices(0, [[5, 1, 0, 0, 1, 0, 0], [5, 2, 0, 1, 1, 0, 2], [6, 0, 1, 3, 0, 2, 1]]),
    choices(1, [[0, 8, 2, 4, 0, 3, 0], [0, 8, 3, 0, 3, 1, 1], [0, 8, 3, 0, 3, 1, 1]]),
    choices(2, [[0, 2, 2, 0, 7, 0, 1], [0, 3, 2, 2, 2, 0, 1], [0, 2, 2, 2, 2, 2, 2]]),
    choices(3, [[0, 3, 0, 4, 3, 0, 0], [0, 3, 2, 0, 0, 2, 2], [0, 3, 7, 2, 0, 0, 1]]),
  ];
}

function fixtureClasses(slots: ProofChoice[][], food: boolean, critMin: number, critMax: number) {
  return zero.map((_, axis) => {
    const limit = slots.reduce((total, slot) => total + Math.max(...slot.map(({ v }) => v[axis]!)), 0);
    const intervals: RawFactorInterval[] = [];
    for (let raw = 0; raw <= limit; raw++) {
      // Independent reference for capped food includes points on both sides of its cap.
      const bonus = food && (axis === 3 || axis === 4 || axis === 6)
        ? Math.min(axis === 6 ? 1 : 3, Math.floor((raw + 1) / 2)) : 0;
      const final = raw + bonus;
      if ((axis === 3 && final < 5) || (axis === 6 && (final < 2 || final > 4)) ||
        (axis === 4 && (final < critMin || final > critMax))) continue;
      const value = axis === 6 ? 248 : Math.floor(final / 2) + 20;
      const q = axis === 6 ? -29 : (value * (axis + 1)) % 11 - 7;
      const previous = intervals.at(-1);
      if (previous && previous.max === raw - 1 && q === previous.q && value === previous.value)
        previous.max = raw;
      else intervals.push({ min: raw, max: raw, q, value });
    }
    return intervals;
  });
}

function reference(raw: number[], classes: RawFactorInterval[][]) {
  const matched = raw.map((value, axis) => classes[axis]!.find(({ min, max }) => min <= value && value <= max));
  if (matched.some(entry => entry === undefined)) return;
  const q = matched.reduce((total, entry) => total + entry!.q, 0);
  return { q, values: matched.map(entry => entry!.value) };
}

test.each([[false, false], [false, true], [true, false], [true, true]])(
  "matches exhaustive witnesses with food=%s, refinement=%s and signed prices", (food, refineFollowingBranches) => {
  const slots = fixture();
  let witnessCount = 0;
  for (const [critMin, critMax] of [[0, 6], [7, 15]] as const) {
    const classes = fixtureClasses(slots, food, critMin, critMax);
    const possible = slots.reduce((prefixes, slot) =>
      prefixes.flatMap(raw => slot.map(({ v }) => sum(raw, v))), [zero]);
    for (const cutoff of [-60, -52, -45]) {
      const expected = new Map(possible.flatMap(raw => {
        const result = reference(raw, classes);
        return result && result.q >= cutoff ? [[raw.join(","), result]] : [];
      }));
      const visited = new Map();
      const work = { ...budget(), refineFollowingBranches };
      expect(enumeratePricedBranch(slots, classes, [-7, 3, -8, 9, 4, -4, 18], () => cutoff, work, active,
        (selected, values, q) => {
          const raw = selected.reduce((total, { v }) => sum(total, v), zero);
          const pickedSlots = selected.flatMap(({ picks }) => picks.map(([slot]) => slot)).sort();
          expect(pickedSlots).toEqual([0, 1, 2, 3]);
          visited.set(raw.join(","), { q, values });
        })).toBe(true);
      expect(visited).toEqual(expected);
      witnessCount += visited.size;
    }
  }
  expect(witnessCount).toBeGreaterThan(0);
});

test("price refinement retains equal-cutoff points on both sides of unreachable scalar sums", () => {
  const slots = [choices(0, [zero, zero.with(0, 4)]), choices(1, [zero, zero.with(0, 2)])];
  const classes = zero.map((_, axis) => [{ min: 0, max: axis === 0 ? 6 : 0, q: 5, value: 7 }]);
  const raw = new Set<number>();
  expect(enumeratePricedBranch(slots, classes, zero.with(0, -3), () => 35,
    { ...budget(), refineFollowingBranches: true }, active,
    selected => raw.add(selected.reduce((total, { v }) => total + v[0]!, 0)))).toBe(true);
  expect(raw).toEqual(new Set([0, 2, 4, 6]));
});

test("keeps equal-Q witnesses with a strictly larger original integer product", () => {
  const slots = [choices(0, [[1, 0, 0, 0, 0, 0, 0], [2, 0, 0, 0, 0, 0, 0]])];
  const values = [10_000_000_000_001, 10_000_000_000_002];
  expect(roundedLog(values[0]!)).toBe(roundedLog(values[1]!));
  const classes = [
    values.map((value, i) => ({ min: i + 1, max: i + 1, q: roundedLog(value), value })),
    ...zero.slice(1).map(() => [{ min: 0, max: 0, q: roundedLog(1200), value: 1200 }]),
  ];
  const cutoff = classes.reduce((total, group) => total + group[0]!.q, 0);
  const visited: bigint[] = [];
  expect(enumeratePricedBranch(slots, classes, [-1, -2, 0, 3, 0, 5, 1], () => cutoff, budget(), active,
    (_, signature, q) => {
      expect(q).toBe(cutoff);
      visited.push(exactProduct(signature));
    })).toBe(true);
  expect(visited.sort()).toEqual(values.map(value => BigInt(value) * 1200n ** 5n));
});

test("rejects overlapping classes, invalid factor values and arithmetic outside the safe bound", () => {
  const slots = fixture();
  const classes = fixtureClasses(slots, false, 0, 15);
  const visit = vi.fn();
  const invalid = [
    classes.with(0, [classes[0]![0]!, ...classes[0]!]),
    classes.with(0, [{ ...classes[0]![0]!, value: 0 }]),
    classes.with(3, [{ min: -1, max: 7, q: 3, value: 20 }]),
  ];
  for (const domain of invalid)
    expect(enumeratePricedBranch(slots, domain, zero, () => -100, budget(), active, visit)).toBe(false);
  const unsafePrices = zero.with(0, Number.MAX_SAFE_INTEGER);
  expect(enumeratePricedBranch(slots, classes, unsafePrices, () => -100, budget(), active, visit)).toBe(false);
  expect(visit).not.toHaveBeenCalled();
});

test("reports budget exhaustion as incomplete and forwards cancellation", () => {
  const slots = fixture();
  const classes = fixtureClasses(slots, false, 0, 15);
  const depleted = { setup: Number.MAX_SAFE_INTEGER, transitions: 0 };
  const visit = vi.fn();
  expect(enumeratePricedBranch(slots, classes, zero, () => -100, depleted, active, visit)).toBe(false);
  expect(visit).not.toHaveBeenCalled();
  const cancelled = new Error("cancelled");
  expect(() => enumeratePricedBranch(slots, classes, zero, () => -100, budget(), () => { throw cancelled; }, visit))
    .toThrow(cancelled);
});

test("handles a tightening target and refuses to certify a widening target", () => {
  const slots = fixture();
  const classes = fixtureClasses(slots, false, 0, 15);
  let cutoff = -100;
  let visited = 0;
  expect(enumeratePricedBranch(slots, classes, zero, () => cutoff, budget(), active, () => {
    visited++;
    cutoff = 100;
  })).toBe(true);
  expect(visited).toBe(1);
  cutoff = -100;
  expect(enumeratePricedBranch(slots, classes, zero, () => cutoff, budget(), active, () => { cutoff--; })).toBe(false);
});

test("uses legal prefix windows even when the raw speed and tenacity rectangle is large", () => {
  const slots = [
    choices(0, [[0, 0, 0, 0, 0, 0, 0], [0, 0, 0, 4_500, 0, 0, 3_100]]),
    choices(1, [[0, 0, 0, 0, 0, 0, 0], [0, 0, 0, 4_501, 0, 0, 3_101]]),
  ];
  const classes = zero.map((_, axis) => {
    const final = axis === 3 ? 9001 : axis === 6 ? 6201 : 0;
    return [{ min: final, max: final, q: 1, value: 2 }];
  });
  const visit = vi.fn();
  expect(enumeratePricedBranch(slots, classes, zero, () => 7, budget(), active, visit)).toBe(true);
  expect(visit).toHaveBeenCalledTimes(1);
  expect(visit.mock.calls[0]![0].flatMap(({ picks }: ProofChoice) => picks)).toEqual([[0, 1], [1, 1]]);
});

test("leaves a genuinely wide prefix window to the fallback", () => {
  const n = 3000;
  const slots = [
    choices(0, [[0, 0, 0, 0, 0, 0, 0], [0, 0, 0, n, 0, 0, n]]),
    choices(1, [[0, 0, 0, 0, 0, 0, 0], [0, 0, 0, n, 0, 0, n]]),
  ];
  const classes = zero.map((_, axis) => [{ min: 0, max: axis === 3 || axis === 6 ? 2 * n : 0, q: 1, value: 2 }]);
  const visit = vi.fn();
  expect(enumeratePricedBranch(slots, classes, zero, () => 7, budget(), active, visit)).toBe(false);
  expect(visit).not.toHaveBeenCalled();
});

test("retries a full frontier with the remaining budget and preserves the sole physical witness", () => {
  const axes = [0, 1, 2, 4, 5];
  const slots = axes.map((axis, slot) =>
    choices(slot, Array.from({ length: 13 }, (_, index) => zero.with(axis, 2 * index))));
  slots.push(choices(axes.length, Array.from({ length: 14 }, (_, index) =>
    zero.map((_, axis) => axes.includes(axis) ? 2 * index : 0))));

  // 13^5 distinct even prefixes can reach a high-scoring odd coordinate in the
  // independent interval relaxation. No physical extension has an odd sum.
  const classes = zero.map((_, axis) => {
    if (!axes.includes(axis)) return [{ min: 0, max: 0, value: 1, q: 0 }];
    return Array.from({ length: 51 }, (_, raw) => {
      const evenScore = raw === 0 ? 3 : 0;
      return { min: raw, max: raw, value: raw + 1, q: raw % 2 === 1 ? 100 : evenScore };
    });
  });
  const cutoff = () => 15;
  const work = { ...budget(), refineFollowingBranches: false };
  const witnesses: [number, number][][] = [];
  expect(enumeratePricedBranch(slots, classes, zero, cutoff, work, active, selected => {
    witnesses.push(selected.flatMap(choice => choice.picks).sort(([left], [right]) => left - right));
  })).toBe(true);
  expect(work.refineFollowingBranches).toBe(true);
  expect(witnesses).toEqual([slots.map((_, slot) => [slot, 0])]);

  const transitionLimit = 110_000_000;
  const short = { ...budget(), transitions: transitionLimit - work.transitions + 1, refineFollowingBranches: false };
  expect(enumeratePricedBranch(slots, classes, zero, cutoff, short, active, () => {})).toBe(false);
  expect(short.refineFollowingBranches).toBe(true);

  const interrupted = { ...budget(), refineFollowingBranches: false };
  const cancellation = new Error("cancelled at frontier retry");
  const check = () => { if (interrupted.refineFollowingBranches) throw cancellation; };
  const visit = vi.fn();
  expect(() => enumeratePricedBranch(slots, classes, zero, cutoff, interrupted, check, visit)).toThrow(cancellation);
  expect(visit).not.toHaveBeenCalled();
});
