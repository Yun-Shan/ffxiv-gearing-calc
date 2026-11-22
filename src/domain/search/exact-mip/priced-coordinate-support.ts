import type { ProofChoice } from "./single-gcd-priced-dp.ts";
import type { RawFactorInterval } from "./single-gcd-signature-bound.ts";

const MAX_RAW = 16_384;
const MAX_AXES = 7;
const MAX_SLOTS = 16;
const MAX_CHOICES = 250_000;
const MAX_WORK = 40_000_000;

class CoordinateWorkLimit extends Error {}

/**
 * Retain all candidates and raw intervals that can reach the inclusive Q cutoff.
 * One coordinate is exact, while each other factor contributes an independent
 * residual upper bound. `undefined` certifies emptiness and `false` declines the check.
 */
export function tightenPricedCoordinate(
  slots: readonly (readonly ProofChoice[])[], classes: readonly (readonly RawFactorInterval[])[],
  prices: readonly number[], cutoff: number, axis: number, spend: (work: number) => void,
): { slots: readonly (readonly ProofChoice[])[]; classes: readonly (readonly RawFactorInterval[])[] } | undefined | false {
  const dimensions = prices.length;
  if (dimensions === 0 || dimensions > MAX_AXES || classes.length !== dimensions ||
      !Number.isInteger(axis) || axis < 0 || axis >= dimensions || !Number.isSafeInteger(cutoff) ||
      !prices.every(Number.isSafeInteger) || slots.length === 0 || slots.length > MAX_SLOTS ||
      slots.reduce((count, slot) => count + slot.length, 0) > MAX_CHOICES) return false;

  let work = 0;
  const charge = (amount: number) => {
    work += amount;
    if (work > MAX_WORK) throw new CoordinateWorkLimit();
    spend(amount);
  };
  try {
    let otherResidual = 0;
    let magnitude = 0;
    for (const [coordinate, entries] of classes.entries()) {
      if (entries.length > MAX_RAW + 1) return false;
      if (entries.length === 0) return;
      charge(entries.length);
      const price = prices[coordinate]!;
      let maximum = -Infinity;
      let absolute = 0;
      let previous = -1;
      for (const { min, max, q } of entries) {
        if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max) || min <= previous || max < min ||
            max > MAX_RAW || !Number.isSafeInteger(q) || !Number.isSafeInteger(price * max)) return false;
        const first = q - price * min;
        const last = q - price * max;
        if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last)) return false;
        maximum = Math.max(maximum, first, last);
        absolute = Math.max(absolute, Math.abs(first), Math.abs(last));
        previous = max;
      }
      if (coordinate !== axis) otherResidual += maximum;
      magnitude += absolute;
    }
    if (!Number.isSafeInteger(magnitude)) return false;

    const axisClasses = classes[axis]!;
    const maximumRaw = axisClasses.at(-1)!.max;
    const gainsBySlot: Float64Array[] = [];
    const bestByDelta: Map<number, number>[] = [];
    const maximumBySlot: number[] = [];
    for (const slot of slots) {
      if (slot.length === 0) return;
      charge(slot.length);
      const gains = new Float64Array(slot.length);
      const best = new Map<number, number>();
      let upperDelta = 0;
      let absolute = 0;
      for (const [index, { v }] of slot.entries()) {
        charge(dimensions);
        if (v.length !== dimensions) return false;
        let gain = 0;
        for (let coordinate = 0; coordinate < dimensions; coordinate++) {
          const raw = v[coordinate]!;
          const term = raw * prices[coordinate]!;
          if (!Number.isSafeInteger(raw) || raw < 0 || raw > MAX_RAW || !Number.isSafeInteger(term)) return false;
          gain += term;
          if (!Number.isSafeInteger(gain)) return false;
        }
        const delta = v[axis]!;
        gains[index] = gain;
        if (delta > maximumRaw) continue;
        if (gain > (best.get(delta) ?? -Infinity)) best.set(delta, gain);
        upperDelta = Math.max(upperDelta, delta);
        absolute = Math.max(absolute, Math.abs(gain));
      }
      gainsBySlot.push(gains);
      bestByDelta.push(best);
      maximumBySlot.push(upperDelta);
      magnitude += absolute;
    }
    // Every support expression uses at most one choice from each slot and one
    // residual from each coordinate. Its finite intermediates are exact integers.
    if (!Number.isSafeInteger(magnitude)) return false;
    if (bestByDelta.some(best => best.size === 0)) return;

    // Each layer selects exactly one choice in the next physical slot.
    const prefixes = [Float64Array.of(0)];
    for (const [index, best] of bestByDelta.entries()) {
      const prefix = prefixes[index]!;
      const length = Math.min(maximumRaw + 1, prefix.length + maximumBySlot[index]!);
      charge(length);
      const next = new Float64Array(length).fill(-Infinity);
      for (const [delta, gain] of best) {
        const end = Math.min(prefix.length, length - delta);
        charge(end);
        for (let raw = 0; raw < end; raw++) {
          const score = prefix[raw]! + gain;
          if (score > next[raw + delta]!) next[raw + delta] = score;
        }
      }
      prefixes.push(next);
    }

    const terminal = prefixes.at(-1)!;
    charge(terminal.length);
    let tail = new Float64Array(terminal.length).fill(-Infinity);
    const retained: RawFactorInterval[] = [];
    for (const entry of axisClasses) {
      const end = Math.min(entry.max, terminal.length - 1);
      if (end < entry.min) break;
      charge(end - entry.min + 1);
      let begin: number | undefined;
      for (let raw = entry.min; raw <= end; raw++) {
        const residual = entry.q - prices[axis]! * raw;
        if (terminal[raw]! + residual + otherResidual >= cutoff) {
          tail[raw] = residual;
          begin ??= raw;
        } else if (begin !== undefined) {
          retained.push({ ...entry, min: begin, max: raw - 1 });
          begin = undefined;
        }
      }
      if (begin !== undefined) retained.push(begin === entry.min && end === entry.max ? entry : { ...entry, min: begin, max: end });
    }
    if (retained.length === 0) return;

    const supported = slots.slice();
    for (let index = slots.length - 1; index >= 0; index--) {
      const prefix = prefixes[index]!;
      charge(prefix.length);
      const previous = new Float64Array(prefix.length).fill(-Infinity);
      const supportByDelta = new Map<number, number>();
      for (const [delta, gain] of bestByDelta[index]!) {
        const end = Math.min(prefix.length, tail.length - delta);
        charge(end);
        let support = -Infinity;
        for (let raw = 0; raw < end; raw++) {
          const suffix = tail[raw + delta]!;
          const withoutChoice = prefix[raw]! + suffix;
          if (withoutChoice > support) support = withoutChoice;
          const withBest = suffix + gain;
          if (withBest > previous[raw]!) previous[raw] = withBest;
        }
        supportByDelta.set(delta, support);
      }
      const slot = slots[index]!;
      charge(slot.length);
      const gains = gainsBySlot[index]!;
      // Grouped gains serve the other slots. The tested choice pays its own gain.
      const kept = slot.filter(({ v }, choice) =>
        (supportByDelta.get(v[axis]!) ?? -Infinity) + gains[choice]! + otherResidual >= cutoff);
      if (kept.length === 0) return;
      if (kept.length !== slot.length) supported[index] = kept;
      tail = previous;
    }
    const nextClasses = classes.slice();
    nextClasses[axis] = retained;
    return { slots: supported, classes: nextClasses };
  } catch (error) {
    if (!(error instanceof CoordinateWorkLimit)) throw error;
    return false;
  }
}
