import type { RawFactorInterval } from "./single-gcd-signature-bound.ts";
import { refinePricedBranch } from "./refine-priced-branch.ts";
import { tightenPricedCoordinate } from "./priced-coordinate-support.ts";

export type ProofChoice = { v: number[]; picks: [number, number][] };
type PriceChoice = ProofChoice & { full: number; other: number; code?: string };
type Window = { minTenacity: number; maxTenacity: number; minSpeed: number; maxSpeed: number; stride: number };
type Layer = { support: Float64Array; window: Window; envelope: Float64Array[] };
type State = { raw: number[]; other: number; path: string };
type Budget = { setup: number; transitions: number; buckets?: number; refineFollowingBranches?: boolean };
type Visit = (choices: ProofChoice[], values: number[], q: number) => void;
type Spend = (kind: "setup" | "transitions" | "buckets", amount: number) => void;

const AXIS_COUNT = 7;
const TENACITY = 3;
const SPEED = 6;
const OTHER_AXES = [0, 1, 2, 4, 5];
const MAX_ATTRIBUTE = 16_384;
const MAX_GROUPS = 16;
const MAX_CHOICES = 250_000;
const MAX_CELLS = 3_500_000;
const MAX_STATES = 250_000;
const BUDGET = { setup: 1_500_000_000, transitions: 110_000_000, buckets: 400_000_000 };

class Abandon extends Error {}
class WindowLimit extends Error {}

function coordinateMaximums(slots: readonly (readonly ProofChoice[])[], spend: Spend): number[] {
  const totals = new Array<number>(AXIS_COUNT).fill(0);
  let count = 0;
  for (const slot of slots) {
    count += slot.length;
    if (count > MAX_CHOICES) throw new Abandon();
    spend("setup", slot.length * AXIS_COUNT);
    const maximum = new Array<number>(AXIS_COUNT).fill(0);
    for (const { v } of slot) {
      if (v.length !== AXIS_COUNT) throw new Abandon();
      for (let axis = 0; axis < AXIS_COUNT; axis++) {
        const value = v[axis]!;
        if (!Number.isSafeInteger(value) || value < 0 || value > MAX_ATTRIBUTE) throw new Abandon();
        maximum[axis] = Math.max(maximum[axis]!, value);
      }
    }
    maximum.forEach((value, axis) => { totals[axis] += value; });
  }
  if (totals.some(value => value > MAX_ATTRIBUTE)) throw new Abandon();
  return totals;
}

function validatePrices(
  classes: readonly (readonly RawFactorInterval[])[], prices: readonly number[], maxima: readonly number[],
) {
  if (classes.length !== AXIS_COUNT || prices.length !== AXIS_COUNT || !prices.every(Number.isSafeInteger))
    throw new Abandon();
  let magnitude = 0n;
  for (const [axis, entries] of classes.entries()) {
    if (entries.length === 0 || entries.length > MAX_ATTRIBUTE + 1) throw new Abandon();
    let previous = -1;
    let score = 0;
    for (const { min, max, q, value } of entries) {
      if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max) || min <= previous || max < min ||
        max > MAX_ATTRIBUTE || !Number.isSafeInteger(q) || !Number.isSafeInteger(value) || value <= 0) throw new Abandon();
      previous = max;
      score = Math.max(score, Math.abs(q));
    }
    magnitude += BigInt(score) + BigInt(Math.abs(prices[axis]!)) * BigInt(Math.max(maxima[axis]!, previous));
  }
  const limit = BigInt(Number.MAX_SAFE_INTEGER) - 8n * magnitude;
  if (limit < 0n) throw new Abandon();
  return Number(limit);
}

function priceChoices(
  slots: readonly (readonly ProofChoice[])[], classes: readonly (readonly RawFactorInterval[])[],
  prices: readonly number[], maxTenacity: number, maxSpeed: number, cutoff: number, spend: Spend,
): PriceChoice[][] {
  const maximums: number[] = [];
  const groups = slots.map(slot => {
    let maximum = -Infinity;
    const choices: PriceChoice[] = [];
    spend("setup", slot.length * AXIS_COUNT);
    for (const choice of slot) {
      const v = choice.v;
      if (v[TENACITY]! > maxTenacity || v[SPEED]! > maxSpeed) continue;
      let other = 0;
      for (const axis of OTHER_AXES) other += v[axis]! * prices[axis]!;
      const full = other + v[TENACITY]! * prices[TENACITY]! + v[SPEED]! * prices[SPEED]!;
      maximum = Math.max(maximum, full);
      choices.push({ ...choice, full, other });
    }
    maximums.push(maximum);
    return choices;
  });
  if (maximums.includes(-Infinity)) return [];
  let ceiling = maximums.reduce((sum, entry) => sum + entry, 0);
  for (const [axis, entries] of classes.entries()) {
    const price = prices[axis]!;
    let maximum = -Infinity;
    for (const span of entries) maximum = Math.max(maximum, span.q - price * (price >= 0 ? span.min : span.max));
    ceiling += maximum;
  }
  if (ceiling < cutoff) return [];
  return groups.map((slot, index) => slot.filter(choice => ceiling - maximums[index]! + choice.full >= cutoff))
    .sort((left, right) => left.length - right.length);
}

/** Max of each residual over the interval the suffix can contribute to a prefix. */
function intervalMaximum(residual: Float64Array, min: number, max: number): Float64Array {
  const result = new Float64Array(residual.length).fill(-Infinity);
  const deque = new Int32Array(residual.length);
  let head = 0, tail = 0, end = 0;
  for (let prefix = 0; prefix < result.length; prefix++) {
    const limit = Math.min(residual.length - 1, prefix + max);
    while (end <= limit) {
      while (tail > head && residual[deque[tail - 1]!]! <= residual[end]!) tail--;
      deque[tail++] = end++;
    }
    while (head < tail && deque[head]! < prefix + min) head++;
    if (head < tail) result[prefix] = residual[deque[head]!]!;
  }
  return result;
}

function groupRanges(buckets: readonly Map<number, PriceChoice[]>[], spend: Spend) {
  return buckets.map(group => {
    const min = new Array<number>(AXIS_COUNT).fill(Infinity);
    const max = new Array<number>(AXIS_COUNT).fill(0);
    for (const choices of group.values()) {
      spend("setup", choices.length * AXIS_COUNT);
      for (const { v } of choices) {
        for (let axis = 0; axis < AXIS_COUNT; axis++) {
          min[axis] = Math.min(min[axis]!, v[axis]!);
          max[axis] = Math.max(max[axis]!, v[axis]!);
        }
      }
    }
    return { min, max };
  });
}

function size(window: Window): number {
  return (window.maxTenacity - window.minTenacity + 1) * window.stride;
}

function windowForSuffix(
  minimum: readonly number[], maximum: readonly number[],
  prefixMin: readonly number[], prefixMax: readonly number[],
  suffixMin: readonly number[], suffixMax: readonly number[],
): Window {
  const minTenacity = Math.max(prefixMin[TENACITY]!, minimum[TENACITY]! - suffixMax[TENACITY]!);
  const maxTenacity = Math.min(prefixMax[TENACITY]!, maximum[TENACITY]! - suffixMin[TENACITY]!);
  const minSpeed = Math.max(prefixMin[SPEED]!, minimum[SPEED]! - suffixMax[SPEED]!);
  const maxSpeed = Math.min(prefixMax[SPEED]!, maximum[SPEED]! - suffixMin[SPEED]!);
  return { minTenacity, maxTenacity, minSpeed, maxSpeed, stride: maxSpeed - minSpeed + 1 };
}

function supportAt(layer: Layer, tenacity: number, speed: number): number {
  const { minTenacity, maxTenacity, minSpeed, maxSpeed, stride } = layer.window;
  if (tenacity < minTenacity || tenacity > maxTenacity || speed < minSpeed || speed > maxSpeed) return -Infinity;
  return layer.support[(tenacity - minTenacity) * stride + speed - minSpeed]!;
}

function prepareSuffix(
  buckets: readonly Map<number, PriceChoice[]>[], qByRaw: Float64Array[], prices: readonly number[],
  minimumFinal: readonly number[], maximumFinal: readonly number[], spend: Spend,
) {
  const residual = OTHER_AXES.map(axis => qByRaw[axis]!.map((q, raw) => q - prices[axis]! * raw));
  const envelopeCells = residual.reduce((sum, values) => sum + values.length, 0);
  const ranges = groupRanges(buckets, spend);
  const prefixMin = minimumFinal.map(() => 0);
  const prefixMax = maximumFinal.map(() => 0);
  const suffixMinimum = minimumFinal.map((_, axis) => ranges.reduce((sum, entry) => sum + entry.min[axis]!, 0));
  const suffixMaximum = maximumFinal.map((_, axis) => ranges.reduce((sum, entry) => sum + entry.max[axis]!, 0));
  const layouts = [];
  let memoryCells = envelopeCells * (buckets.length + 1);
  for (let index = 0; index <= buckets.length; index++) {
    // Every legal prefix must both be attainable by its own slots and
    // admit enough remaining stats to reach a legal terminal coordinate.
    const window = windowForSuffix(minimumFinal, maximumFinal, prefixMin, prefixMax, suffixMinimum, suffixMaximum);
    if (window.minTenacity > window.maxTenacity || window.minSpeed > window.maxSpeed) return;
    memoryCells += size(window);
    if (memoryCells > MAX_CELLS) throw new WindowLimit();
    layouts.push({
      window, residualMinimum: OTHER_AXES.map(axis => suffixMinimum[axis]!),
      residualMaximum: OTHER_AXES.map(axis => suffixMaximum[axis]!),
    });
    const range = ranges[index];
    if (range) {
      for (let axis = 0; axis < AXIS_COUNT; axis++) {
        prefixMin[axis] += range.min[axis]!;
        prefixMax[axis] += range.max[axis]!;
        suffixMinimum[axis] -= range.min[axis]!;
        suffixMaximum[axis] -= range.max[axis]!;
      }
    }
  }
  const layers: Layer[] = [];
  for (let index = buckets.length; index >= 0; index--) {
    const { window, residualMinimum, residualMaximum } = layouts[index]!;
    const { minTenacity, maxTenacity, minSpeed, maxSpeed, stride } = window;
    const cellCount = size(window);
    spend("setup", cellCount + envelopeCells * 3);
    const envelope = residual.map((values, i) => intervalMaximum(values, residualMinimum[i]!, residualMaximum[i]!));
    const support = new Float64Array(cellCount).fill(-Infinity);
    if (index === buckets.length) {
      for (let tenacity = minTenacity; tenacity <= maxTenacity; tenacity++) {
        const first = (tenacity - minTenacity) * stride;
        const base = qByRaw[TENACITY]![tenacity]!;
        for (let speed = minSpeed; speed <= maxSpeed; speed++) {
          support[first + speed - minSpeed] = base + qByRaw[SPEED]![speed]!;
        }
      }
    } else {
      const { support: next, window: later } = layers[index + 1]!;
      for (const choices of buckets[index]!.values()) {
        // The best price among choices with the same hard coordinates
        // bounds the whole bucket.
        const { v, other } = choices[0]!;
        const tenacityDelta = v[TENACITY]!, speedDelta = v[SPEED]!;
        const firstTenacity = Math.max(minTenacity, later.minTenacity - tenacityDelta);
        const lastTenacity = Math.min(maxTenacity, later.maxTenacity - tenacityDelta);
        const firstSpeed = Math.max(minSpeed, later.minSpeed - speedDelta);
        const lastSpeed = Math.min(maxSpeed, later.maxSpeed - speedDelta);
        if (firstTenacity > lastTenacity || firstSpeed > lastSpeed) continue;
        spend("setup", (lastTenacity - firstTenacity + 1) * (lastSpeed - firstSpeed + 1));
        for (let tenacity = firstTenacity; tenacity <= lastTenacity; tenacity++) {
          const first = (tenacity - minTenacity) * stride - minSpeed;
          const shifted = (tenacity + tenacityDelta - later.minTenacity) * later.stride + speedDelta - later.minSpeed;
          const offset = shifted - first;
          for (let cell = first + firstSpeed; cell <= first + lastSpeed; cell++) {
            const value = next[cell + offset]! + other;
            if (value > support[cell]!) support[cell] = value;
          }
        }
      }
    }
    layers[index] = { support, window, envelope };
  }
  return layers;
}

function residualCeiling(raw: readonly number[], envelope: readonly Float64Array[]): number {
  return (envelope[0]![raw[0]!] ?? -Infinity) + (envelope[1]![raw[1]!] ?? -Infinity) +
    (envelope[2]![raw[2]!] ?? -Infinity) + (envelope[3]![raw[4]!] ?? -Infinity) +
    (envelope[4]![raw[5]!] ?? -Infinity);
}

/** Enumerate the whole surviving Q band for one fixed food and factor partition. */
export function enumeratePricedBranch(
  slots: readonly (readonly ProofChoice[])[], classes: readonly (readonly RawFactorInterval[])[], prices: readonly number[],
  minimumQ: () => number, budget: Budget, checkActive: () => void, visit: Visit,
): boolean {
  if (!budget.refineFollowingBranches) {
    const result = enumerate(slots, classes, prices, minimumQ, budget, checkActive, visit, false);
    if (result !== "capacity-limit") return result;
    budget.refineFollowingBranches = true;
  }
  return enumerate(slots, classes, prices, minimumQ, budget, checkActive, visit, true) === true;
}

function enumerate(
  slots: readonly (readonly ProofChoice[])[], classes: readonly (readonly RawFactorInterval[])[], prices: readonly number[],
  minimumQ: () => number, budget: Budget, checkActive: () => void, visit: Visit, refine: boolean,
): boolean | "capacity-limit" {
  try {
    checkActive();
    if (slots.length === 0 || slots.length > MAX_GROUPS || slots.some(slot => slot.length === 0)) return false;
    let untilCheck = 8192;
    const spend: Spend = (kind, amount) => {
      const next = (budget[kind] ?? 0) + amount;
      if (next > BUDGET[kind]) throw new Abandon();
      budget[kind] = next;
      untilCheck -= amount;
      if (untilCheck <= 0) {
        checkActive();
        untilCheck = 8192;
      }
    };
    const maxima = coordinateMaximums(slots, spend);
    const cutoffLimit = validatePrices(classes, prices, maxima);
    let cutoff = minimumQ();
    if (!Number.isSafeInteger(cutoff) || Math.abs(cutoff) > cutoffLimit) return false;
    if (refine) {
      const domain = refinePricedBranch(slots, classes, prices, cutoff, maxima, work => spend("setup", work));
      if (!domain) return true;
      ({ slots, classes } = domain);
      for (let pass = 0; pass < 2; pass++) {
        for (const axis of [SPEED, TENACITY, 4, 2, 5, 1, 0]) {
          const supported = tightenPricedCoordinate(slots, classes, prices, cutoff, axis, work => spend("setup", work));
          if (supported === undefined) return true;
          if (supported) ({ slots, classes } = supported);
        }
      }
    }
    const limits = classes.map(entries => entries.at(-1)!.max);
    const maxTenacity = limits[TENACITY]!, maxSpeed = limits[SPEED]!;
    const groups = priceChoices(slots, classes, prices, maxTenacity, maxSpeed, cutoff, spend);
    if (groups.length === 0 || groups.some(group => group.length === 0)) return true;
    const stride = maxSpeed + 1;
    const buckets = groups.map(group => {
      const result = new Map<number, PriceChoice[]>();
      for (const [index, choice] of group.entries()) {
        const { v } = choice;
        choice.code = String.fromCharCode(index >>> 16, index & 65535);
        const key = v[TENACITY]! * stride + v[SPEED]!;
        const bucket = result.get(key);
        if (bucket) bucket.push(choice);
        else result.set(key, [choice]);
      }
      for (const bucket of result.values()) bucket.sort((left, right) => right.other - left.other);
      return result;
    });
    const qByRaw: Float64Array[] = [], factors: Float64Array[] = [];
    for (const [axis, entries] of classes.entries()) {
      const scores = new Float64Array(limits[axis]! + 1).fill(-Infinity);
      const values = new Float64Array(scores.length);
      for (const { min, max, q, value } of entries) {
        scores.fill(q, min, max + 1);
        values.fill(value, min, max + 1);
      }
      qByRaw.push(scores);
      factors.push(values);
    }
    const minimumFinal = classes.map(entries => entries[0]!.min);
    const layers = prepareSuffix(buckets, qByRaw, prices, minimumFinal, limits, spend);
    if (layers === undefined) return true;
    const zero = new Array<number>(AXIS_COUNT).fill(0);
    if (supportAt(layers[0]!, 0, 0) + residualCeiling(zero, layers[0]!.envelope) < cutoff) return true;
    let states = new Map<string, State>([["", { raw: zero, other: 0, path: "" }]]);
    const stateRaw = new Array<number>(AXIS_COUNT).fill(0);
    for (const [index, slotBuckets] of buckets.entries()) {
      const next = new Map<string, State>();
      const terminal = index + 1 === groups.length;
      const suffix = layers[index + 1]!;
      const choicesByPair = [...slotBuckets.values()];
      for (const state of states.values()) {
        spend("buckets", choicesByPair.length);
        const parent = residualCeiling(state.raw, layers[index]!.envelope);
        for (const bucket of choicesByPair) {
          const tenacity = state.raw[TENACITY]! + bucket[0]!.v[TENACITY]!;
          const speed = state.raw[SPEED]! + bucket[0]!.v[SPEED]!;
          const support = supportAt(suffix, tenacity, speed);
          if (support === -Infinity) continue;
          let visited = 0;
          // Each child's residual interval is contained in its parent's.
          for (const choice of bucket) {
            const other = state.other + choice.other;
            if (other + parent + support < cutoff) break;
            visited++;
            for (let axis = 0; axis < AXIS_COUNT; axis++) stateRaw[axis] = state.raw[axis]! + choice.v[axis]!;
            if (other + support + residualCeiling(stateRaw, suffix.envelope) < cutoff) continue;
            if (terminal) {
              let q = 0;
              for (let axis = 0; axis < AXIS_COUNT; axis++) q += qByRaw[axis]![stateRaw[axis]!] ?? -Infinity;
              if (q < cutoff) continue;
              const values = factors.map((table, axis) => table[stateRaw[axis]!]!);
              const path = state.path;
              const picks = groups.slice(0, index).map((group, i) =>
                group[path.charCodeAt(2 * i) * 65536 + path.charCodeAt(2 * i + 1)]!);
              visit([...picks, choice], values, q);
              const threshold = minimumQ();
              if (!Number.isSafeInteger(threshold) || threshold < cutoff || Math.abs(threshold) > cutoffLimit) return false;
              cutoff = threshold;
            } else {
              const key = stateRaw.join(",");
              if (!next.has(key)) {
                if (next.size >= MAX_STATES) {
                  spend("transitions", visited);
                  return "capacity-limit";
                }
                next.set(key, { raw: [...stateRaw], other, path: state.path + choice.code! });
              }
            }
          }
          spend("transitions", visited);
        }
      }
      if (next.size === 0) break;
      states = next;
    }
    checkActive();
    return true;
  } catch (error) {
    if (error instanceof WindowLimit) return "capacity-limit";
    if (!(error instanceof Abandon)) throw error;
    return false;
  }
}
