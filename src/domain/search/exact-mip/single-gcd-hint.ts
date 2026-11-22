import type { ExactMipOptions } from "./types.ts";
import type { prepareExactMipModel } from "./model-preparation.ts";
import { applyFoodParameter } from "./attributes.ts";
import { sparseMipStart, type GreedyMipStart } from "./initial-solution.ts";

type Prepared = NonNullable<Awaited<ReturnType<typeof prepareExactMipModel>>>;
type SelectionMasks = { slotMasks: readonly Uint8Array[]; foodMask: Uint8Array };
type HintSelection = "all-pairs" | "high-main-pairs" | SelectionMasks;
type Candidate = { index: number; attributes: number[]; uniqueRing: number };
type HintDomain = {
  slots: Candidate[][];
  foods: { index: number; costs: Float64Array[] }[];
  selected: Candidate[];
  initialFood: number;
  raw: number[];
  ringSlots: number[];
  passes: number;
};

const MAX_LOOKUP_ENTRIES = 500_000;
const MAX_PAIRS = 10_000_000;
const MAX_TRIPLES = 160_000_000;
const ZERO = [0, 0, 0, 0, 0, 0, 0];

function mainStatShortlist(
  vectors: readonly (readonly number[])[], mainAttribute: number, selected: number, checkActive: () => void,
): number[] | undefined {
  let maxMain = -Infinity;
  for (let index = 0; index < vectors.length; index++) {
    if ((index & 255) === 0) checkActive();
    const value = vectors[index]?.[mainAttribute];
    if (value === undefined || !Number.isSafeInteger(value) || value < 0) return;
    maxMain = Math.max(maxMain, value);
  }
  return vectors.flatMap((vector, index) => index === selected || vector[mainAttribute] === maxMain ? [index] : []);
}

function prepareHintDomain(
  options: ExactMipOptions,
  prepared: Prepared,
  start: GreedyMipStart,
  checkActive: () => void,
  selection: HintSelection,
): HintDomain | undefined {
  const { model } = prepared;
  const masks = typeof selection === "object" ? selection : undefined;
  const speed = model.gcdChoiceRanges[0];
  if (!speed || model.gcdChoiceRanges.length !== 1 || options.foods.length === 0) return;
  if (masks !== undefined && (masks.slotMasks.length !== options.slots.length ||
    masks.foodMask.length !== options.foods.length ||
    options.slots.some((slot, i) => slot.length !== masks.slotMasks[i]!.length))) return;
  const axes = new Map([
    ["weapon", prepared.weaponAttribute], ["main", prepared.mainAttribute], ["det", prepared.detAttribute],
    ["ten", prepared.tenAttribute], ["crt", prepared.crtAttribute], ["dht", prepared.dhtAttribute],
    ["gcd", prepared.speedAttribute],
  ]);
  const attributes: number[] = [];
  for (const group of prepared.groups) {
    const axis = axes.get(group.name);
    if (axis === undefined || group.classes.some(entry => entry.auxiliary !== undefined)) return;
    attributes.push(axis);
  }
  if (attributes.length !== 7 || new Set(attributes).size !== attributes.length ||
    [...model.ranges.keys()].some(axis => !attributes.includes(axis))) return;
  const foodIndex = options.foods.indexOf(start.food!);
  const selectedIndexes = options.slots.map((slot, i) => slot.indexOf(start.selection[i]!));
  if (foodIndex < 0 || selectedIndexes.includes(-1) || start.selection.some(item => item.resistanceAllocation?.length)) return;
  const foodIndexes = options.foods.flatMap((_, index) => masks === undefined || masks.foodMask[index] === 1 ? [index] : []);
  const slotIndexes: number[][] = [];
  for (const [slotIndex, slot] of options.slots.entries()) {
    if (selection === "high-main-pairs") {
      const vectors = model.fixedEquipmentAttributes[slotIndex];
      if (vectors?.length !== slot.length) return;
      const shortlist = mainStatShortlist(vectors, prepared.mainAttribute, selectedIndexes[slotIndex]!, checkActive);
      if (shortlist === undefined) return;
      slotIndexes.push(shortlist);
    } else {
      slotIndexes.push(slot.flatMap((_, index) => masks === undefined || masks.slotMasks[slotIndex]![index] === 1 ? [index] : []));
    }
  }
  const initialFood = foodIndexes.indexOf(foodIndex);
  if (initialFood < 0 || slotIndexes.some((slot, i) => !slot.includes(selectedIndexes[i]!))) return;

  // The sums of the pair and triple products bound the complete candidate
  // passes, including attempts that the ring checks can skip.
  let representedCandidates = 0;
  let pairs = 0;
  let triples = 0;
  for (const slot of slotIndexes) {
    triples += pairs * slot.length;
    pairs += representedCandidates * slot.length;
    representedCandidates += slot.length;
  }
  const workPerPass = selection === "all-pairs" ? pairs
    : (selection === "high-main-pairs" ? pairs : triples) * foodIndexes.length;
  const maxWork = masks === undefined ? MAX_PAIRS : MAX_TRIPLES;
  if (!Number.isSafeInteger(workPerPass) || workPerPass === 0 || workPerPass > maxWork) return;
  const passes = Math.min(selection === "all-pairs" ? 5 : 3, Math.floor(maxWork / workPerPass));
  const lookupEntries = attributes.reduce((total, axis) =>
    total + model.finalMaximums[axis]! + 1 + (model.rawMaximums[axis]! + 1) * foodIndexes.length, 0);
  if (lookupEntries > MAX_LOOKUP_ENTRIES) return;

  const lookup = prepared.groups.map((group, j) => {
    checkActive();
    const axis = attributes[j]!;
    const range = model.ranges.get(axis);
    const min = Math.max(0, Math.ceil(range?.min ?? 0), axis === prepared.speedAttribute ? speed.min : 0);
    const max = Math.min(model.finalMaximums[axis]!, Math.floor(range?.max ?? Infinity),
      axis === prepared.speedAttribute ? speed.max : Infinity);
    const final = new Float64Array(model.finalMaximums[axis]! + 1).fill(-Infinity);
    for (const entry of group.classes) {
      const lo = Math.max(min, entry.min);
      const hi = Math.min(max, entry.max);
      if (lo <= hi) final.fill(entry.q, lo, hi + 1);
    }
    return foodIndexes.map(index => {
      const param = options.foods[index]!.baseParams.find(p => p.baseParamId === options.attributeIds[axis]);
      return Float64Array.from({ length: model.rawMaximums[axis]! + 1 }, (_, raw) =>
        final[param ? applyFoodParameter(raw, param) : raw] ?? -Infinity);
    });
  });
  const foods = foodIndexes.map((index, local) => ({ index, costs: lookup.map(axis => axis[local]!) }));
  const slots = slotIndexes.map((indexes, i) => indexes.map((index): Candidate => {
    const equipment = options.slots[i]![index]!;
    const vector = model.fixedEquipmentAttributes[i]![index]!;
    return {
      index, attributes: attributes.map(axis => vector[axis]!),
      uniqueRing: equipment.ringSlotIndex !== undefined && equipment.isUnique ? equipment.itemId : 0,
    };
  }));
  const selected = slots.map((slot, i) => slot.find(({ index }) => selectedIndexes[i] === index)!);
  const raw = attributes.map((_, axis) => selected.reduce((sum, item) => sum + item.attributes[axis]!, 0));
  const ringSlots = options.slots.flatMap((slot, index) => slot[0]?.ringSlotIndex === undefined ? [] : [index]);
  return { slots, foods, selected, initialFood, raw, ringSlots, passes };
}

function score(costs: readonly Float64Array[], base: readonly number[], extra: readonly number[] = ZERO): number {
  return costs[0]![base[0]! + extra[0]!]! + costs[1]![base[1]! + extra[1]!]! +
    costs[2]![base[2]! + extra[2]!]! + costs[3]![base[3]! + extra[3]!]! +
    costs[4]![base[4]! + extra[4]!]! + costs[5]![base[5]! + extra[5]!]! +
    costs[6]![base[6]! + extra[6]!]!;
}

function ringConflict(ring: number, first: number, second = 0, third = 0): boolean {
  return ring !== 0 && (ring === first || ring === second || ring === third);
}

function lockedRing(
  ringSlots: readonly number[], selected: readonly Candidate[], a: number, b: number, c = -1,
): number {
  const locked = ringSlots.find(slot => slot !== a && slot !== b && slot !== c);
  return locked === undefined ? 0 : selected[locked]!.uniqueRing;
}

export function makeSingleGcdHint(
  options: ExactMipOptions, prepared: Prepared, original: GreedyMipStart,
  selectedIndexes: readonly number[], foodIndex: number,
): GreedyMipStart {
  const selected = [...selectedIndexes];
  const rings = prepared.model.canonicalRingOrder;
  if (rings) {
    const { firstSlotIndex: a, secondSlotIndex: b, firstRanks, secondRanks } = rings;
    const first = firstRanks[selected[a]!]!, second = secondRanks[selected[b]!]!;
    if (first > second) {
      selected[a] = firstRanks.indexOf(second);
      selected[b] = secondRanks.indexOf(first);
      if (selected[a]! < 0 || selected[b]! < 0) return original;
    }
  }
  const selection = options.slots.map((slot, i) => slot[selected[i]!]!);
  const food = options.foods[foodIndex]!;
  const hint = sparseMipStart(options.slots, options.foods, prepared.model.slotVariables, prepared.model.foodVariables, selection, food);
  return hint === undefined ? original : { selection, food, hint };
}

function makeHint(
  options: ExactMipOptions, prepared: Prepared, original: GreedyMipStart,
  chosen: readonly Candidate[], foodIndex: number,
): GreedyMipStart {
  return makeSingleGcdHint(options, prepared, original, chosen.map(({ index }) => index), foodIndex);
}

type PairState = { selected: Candidate[]; raw: number[]; value: number };

function exchangeSlotPairs(domain: HintDomain, state: PairState, costs: readonly Float64Array[], checkActive: () => void): void {
  const { slots, ringSlots } = domain;
  const { selected } = state;
  let checkedCombinations = 0;
  for (let i = 0; i < slots.length; i++) {
    for (let j = i + 1; j < slots.length; j++) {
      checkActive();
      let left = selected[i]!, right = selected[j]!;
      const rest = state.raw.map((sum, k) => sum - left.attributes[k]! - right.attributes[k]!);
      const locked = lockedRing(ringSlots, selected, i, j);
      for (const a of slots[i]!) {
        if (ringConflict(a.uniqueRing, locked)) continue;
        const prefix = rest.map((sum, k) => sum + a.attributes[k]!);
        for (const b of slots[j]!) {
          if ((checkedCombinations++ & 16_383) === 0) checkActive();
          if (ringConflict(b.uniqueRing, locked, a.uniqueRing)) continue;
          const value = score(costs, prefix, b.attributes);
          if (value > state.value && Number.isFinite(value)) {
            state.value = value;
            left = a;
            right = b;
          }
        }
      }
      selected[i] = left;
      selected[j] = right;
      state.raw = rest.map((sum, k) => sum + left.attributes[k]! + right.attributes[k]!);
    }
  }
}

/** Improve a hint by exchanging two slots together. The caller validates all original rows. */
export function improveSingleGcdHint(
  options: ExactMipOptions, prepared: Prepared, start: GreedyMipStart, checkActive: () => void,
): GreedyMipStart {
  const domain = prepareHintDomain(options, prepared, start, checkActive, "all-pairs");
  if (domain === undefined) return start;
  const { foods, selected, passes } = domain;
  let food = domain.initialFood;
  const initial = score(foods[food]!.costs, domain.raw);
  if (!Number.isFinite(initial)) return start;
  const state = { selected, raw: domain.raw, value: initial };
  // Optional weapon parameters remain at zero. A selected witness must pass
  // validation against the original model including the allocation constraints.
  for (let pass = 0; pass < passes; pass++) {
    const previous = state.value;
    exchangeSlotPairs(domain, state, foods[food]!.costs, checkActive);
    for (const [index, { costs }] of foods.entries()) {
      const value = score(costs, state.raw);
      if (value > state.value) { state.value = value; food = index; }
    }
    if (state.value === previous) break;
  }
  return state.value > initial ? makeHint(options, prepared, start, selected, foods[food]!.index) : start;
}

/**
 * Find a stronger warm start on broad domains. The main-stat shortlist is
 * only for hint construction. Original candidate arrays and constraints
 * remain the domain on which the caller validates the hint.
 */
export function improveBroadSingleGcdHint(
  options: ExactMipOptions, prepared: Prepared, start: GreedyMipStart, checkActive: () => void,
): GreedyMipStart {
  const domain = prepareHintDomain(options, prepared, start, checkActive, "high-main-pairs");
  if (domain === undefined) return start;
  const originalScore = score(domain.foods[domain.initialFood]!.costs, domain.raw);
  if (!Number.isFinite(originalScore)) return start;
  let best: { selected: Candidate[]; food: number; value: number } | undefined;
  for (const { index, costs } of domain.foods) {
    checkActive();
    const initial = score(costs, domain.raw);
    const state = { selected: [...domain.selected], raw: domain.raw, value: Number.isFinite(initial) ? initial : -Infinity };
    for (let pass = 0; pass < domain.passes; pass++) {
      const previous = state.value;
      exchangeSlotPairs(domain, state, costs, checkActive);
      if (state.value === previous) break;
    }
    if (state.value > (best?.value ?? originalScore)) {
      best = { selected: state.selected, food: index, value: state.value };
    }
  }
  return best === undefined ? start : makeHint(options, prepared, start, best.selected, best.food);
}

/** Explore a three-slot neighborhood independently for each retained food. */
export function improveReducedSingleGcdHint(
  options: ExactMipOptions, prepared: Prepared, start: GreedyMipStart,
  masks: SelectionMasks, checkActive: () => void,
): GreedyMipStart {
  const domain = prepareHintDomain(options, prepared, start, checkActive, masks);
  if (domain === undefined) return start;
  const { slots, foods, ringSlots, passes } = domain;
  const initial = score(foods[domain.initialFood]!.costs, domain.raw);
  if (!Number.isFinite(initial)) return start;
  let bestValue = initial;
  let bestChoice = domain.selected;
  let bestFood = foods[domain.initialFood]!.index;
  let checkedCombinations = 0;
  for (const { index: foodIndex, costs } of foods) {
    const selected = [...domain.selected];
    let raw = domain.raw;
    let value = score(costs, raw);
    for (let pass = 0; pass < passes; pass++) {
      const previous = value;
      for (let i = 0; i < slots.length; i++) {
        for (let j = i + 1; j < slots.length; j++) {
          for (let k = j + 1; k < slots.length; k++) {
            checkActive();
            let first = selected[i]!, second = selected[j]!, third = selected[k]!;
            const rest = raw.map((sum, axis) => sum - first.attributes[axis]! - second.attributes[axis]! - third.attributes[axis]!);
            const locked = lockedRing(ringSlots, selected, i, j, k);
            for (const a of slots[i]!) {
              if (ringConflict(a.uniqueRing, locked)) continue;
              const left = rest.map((sum, axis) => sum + a.attributes[axis]!);
              for (const b of slots[j]!) {
                if (ringConflict(b.uniqueRing, locked, a.uniqueRing)) continue;
                const prefix = left.map((sum, axis) => sum + b.attributes[axis]!);
                for (const c of slots[k]!) {
                  if ((checkedCombinations++ & 16_383) === 0) checkActive();
                  if (ringConflict(c.uniqueRing, locked, a.uniqueRing, b.uniqueRing)) continue;
                  const next = score(costs, prefix, c.attributes);
                  if (next > value) { value = next; first = a; second = b; third = c; }
                }
              }
            }
            selected[i] = first;
            selected[j] = second;
            selected[k] = third;
            raw = rest.map((sum, axis) => sum + first.attributes[axis]! + second.attributes[axis]! + third.attributes[axis]!);
          }
        }
      }
      if (value === previous) break;
    }
    if (value > bestValue) {
      bestValue = value;
      bestChoice = selected;
      bestFood = foodIndex;
    }
  }
  return bestValue > initial ? makeHint(options, prepared, start, bestChoice, bestFood) : start;
}
