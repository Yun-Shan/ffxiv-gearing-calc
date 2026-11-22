import type { CustomizableStat } from "../../types.ts";
import type { GcdSpeedRange } from "../search-types.ts";
import type { FoodInfo } from "../types.ts";
import { applyFoodParameter } from "./attributes.ts";
import type { GreedyMipStart } from "./initial-solution.ts";
import type { prepareExactMipModel } from "./model-preparation.ts";
import { makeSingleGcdHint } from "./single-gcd-hint.ts";
import { ascendingSpeedDistance, variableGcdSpeedRanges } from "./single-gcd-speed-ranges.ts";
import type { ExactMipOptions } from "./types.ts";

type Prepared = NonNullable<Awaited<ReturnType<typeof prepareExactMipModel>>>;
type Limit = { axis: number; stat: CustomizableStat; max: number };
type Choice = {
  index: number;
  attributes: number[];
  uniqueRing: number;
  limits: Limit[];
  total: number;
};
type FoodScores = { guide: Float64Array[]; exact: Float64Array[]; minimum: number[]; maximum: number[] };
type Layout = { selection: Choice[]; score: number };
type FoodTrial = { foodIndex: number; scores: FoodScores; layouts: Layout[] };
type Budget = { scans: number; splits: number };

const HARD_RANGE_PENALTY = 700_000_000;
const MAX_CANDIDATES = 16_000;
const MAX_LOOKUP_ENTRIES = 500_000;
const MAX_RESTARTS = 3_500;
const MAX_SWEEPS = 9;
const MAX_CANDIDATE_SCANS = 36_000_000;
const MAX_ALLOCATION_SPLITS = 1_000_000;
const STARTS_PER_FOOD = 16;
const EMPTY = [0, 0, 0, 0, 0, 0, 0];

function prepareFoodAxis(options: ExactMipOptions, prepared: Prepared, food: FoodInfo, index: number, axis: number,
  speedRanges: readonly GcdSpeedRange[] | undefined, checkActive: () => void) {
  checkActive();
  const { model, groups } = prepared;
  const group = groups[index]!;
  const parameter = food.baseParams.find(param => param.baseParamId === options.attributeIds[axis]);
  const range = model.ranges.get(axis);
  const lower = range?.min ?? 0;
  const upper = range?.max ?? Infinity;
  const length = model.rawMaximums[axis]! + 1;
  const guide = new Float64Array(length);
  const exact = new Float64Array(length).fill(-Infinity);
  let position = 0;
  const speedDistance = speedRanges === undefined ? undefined : ascendingSpeedDistance(speedRanges);
  let minimum = Infinity, maximum = -Infinity;
  for (let raw = 0; raw < length; raw++) {
    if ((raw & 4095) === 0) checkActive();
    const value = parameter ? applyFoodParameter(raw, parameter) : raw;
    while (position + 1 < group.classes.length && value >= group.classes[position + 1]!.min) position++;
    const entry = group.classes[position]!;
    const next = group.classes[position + 1];
    const violation = Math.max(speedDistance?.(value) ?? 0, lower - value, value - upper);
    // Reward progress within a factor class to guide moves across a score plateau.
    const progress = next && value >= entry.min
      ? 0.65 * (next.q - entry.q) * (value - entry.min) / (next.min - entry.min) : 0;
    guide[raw] = entry.q + progress - violation * HARD_RANGE_PENALTY;
    if (violation === 0 && value >= entry.min && value <= entry.max) {
      exact[raw] = entry.q;
      minimum = Math.min(minimum, raw);
      maximum = Math.max(maximum, raw);
    }
  }
  if (minimum !== Infinity) return { guide, exact, minimum, maximum };
}

function prepareFoodTrials(options: ExactMipOptions, prepared: Prepared, axes: readonly number[], speed: number,
  rangesByTrial: readonly (readonly GcdSpeedRange[])[], checkActive: () => void): FoodTrial[] {
  const trialsByRange = rangesByTrial.map((): FoodTrial[] => []);
  for (const [foodIndex, food] of options.foods.entries()) {
    const shared = axes.map((axis, index) => index === speed ? undefined
      : prepareFoodAxis(options, prepared, food, index, axis, undefined, checkActive));
    if (shared.some((scores, index) => index !== speed && scores === undefined)) continue;
    for (const [rangeIndex, ranges] of rangesByTrial.entries()) {
      const speedScores = prepareFoodAxis(options, prepared, food, speed, prepared.speedAttribute, ranges, checkActive);
      if (!speedScores) continue;
      const columns = shared.map(scores => scores ?? speedScores);
      trialsByRange[rangeIndex]!.push({ foodIndex, layouts: [], scores: {
        guide: columns.map(column => column.guide), exact: columns.map(column => column.exact),
        minimum: columns.map(column => column.minimum), maximum: columns.map(column => column.maximum),
      } });
    }
  }
  return trialsByRange.flat();
}

function score(tables: readonly Float64Array[], raw: readonly number[], added: readonly number[]): number {
  return tables[0]![raw[0]! + added[0]!]! + tables[1]![raw[1]! + added[1]!]! +
    tables[2]![raw[2]! + added[2]!]! + tables[3]![raw[3]! + added[3]!]! +
    tables[4]![raw[4]! + added[4]!]! + tables[5]![raw[5]! + added[5]!]! +
    tables[6]![raw[6]! + added[6]!]!;
}

function allocate(
  choice: Choice, raw: readonly number[], food: FoodScores, speed: number, speedTarget: number,
  tables: readonly Float64Array[], budget: Budget,
): Choice {
  if (choice.limits.length === 0) return choice;
  const attributes = [...choice.attributes];
  const free: number[] = [];
  const capacity: number[] = [];
  let total = 0, speedAmount = 0, otherCapacity = 0;
  for (const { axis, max } of choice.limits) {
    const target = axis === speed ? speedTarget : food.maximum[axis]!;
    const amount = Math.max(0, Math.min(max, target - raw[axis]! - attributes[axis]!));
    attributes[axis] += amount;
    total += amount;
    if (axis === speed) speedAmount = amount;
    else if (amount > 0) {
      free.push(axis);
      capacity.push(amount);
      otherCapacity += amount;
    }
  }
  let shortage = total - choice.total;
  if (shortage <= 0) return { ...choice, attributes };
  const reduceSpeed = Math.min(speedAmount, Math.max(0, shortage - otherCapacity));
  attributes[speed] -= reduceSpeed;
  shortage -= reduceSpeed;
  if (shortage === 0) return { ...choice, attributes };

  // Near the per-stat caps, split the required reductions across the other
  // axes. A coarse step and a shared work budget bound larger distributions.
  const step = Math.max(1, Math.ceil(shortage / 40));
  const localScores = free.map((axis, i) => tables[axis]!.subarray(
    raw[axis]! + attributes[axis]! - capacity[i]!, raw[axis]! + attributes[axis]! + 1,
  ));
  const suffix = new Array<number>(capacity.length + 1).fill(0);
  for (let i = capacity.length - 1; i >= 0; i--) suffix[i] = suffix[i + 1]! + capacity[i]!;
  const trial = [...capacity];
  let best = -Infinity;
  let reductions: number[] | undefined;
  const visit = (index: number, remaining: number, accumulated: number) => {
    if (budget.splits === 0) return;
    budget.splits--;
    if (index === free.length) {
      if (accumulated > best) {
        best = accumulated;
        reductions = [...trial];
      }
      return;
    }
    const lower = Math.max(0, remaining - suffix[index + 1]!);
    const upper = Math.min(remaining, capacity[index]!);
    for (let removed = lower; ; removed = Math.min(removed + step, upper)) {
      trial[index] = removed;
      visit(index + 1, remaining - removed, accumulated + localScores[index]![capacity[index]! - removed]!);
      if (removed === upper || budget.splits === 0) break;
    }
  };
  visit(0, shortage, 0);
  for (const [index, axis] of free.entries()) {
    const removed = reductions?.[index] ?? Math.min(shortage, capacity[index]!);
    attributes[axis] -= removed;
    shortage -= removed;
  }
  return { ...choice, attributes };
}

function shuffle(order: number[], random: () => number): void {
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [order[i], order[j]] = [order[j]!, order[i]!];
  }
}

/** Propose a physical start with integer allocations. The caller's verifier checks every original row. */
export function improveResistanceSingleGcdHint(
  options: ExactMipOptions, prepared: Prepared, start: GreedyMipStart | undefined,
  checkActive: () => void, verify: (seed: GreedyMipStart) => number | undefined,
  variableGcd = false,
): GreedyMipStart | undefined {
  const { model, groups } = prepared;
  const count = options.slots.reduce((sum, slot) => sum + slot.length, 0);
  if (model.resistanceAllocationVariables.length === 0 || (!variableGcd && model.gcdChoiceRanges.length !== 1) ||
    options.constraints?.maxToughnessMode || options.equipmentAttributeExtractor !== undefined ||
    options.foods.length === 0 || count > MAX_CANDIDATES) return start;
  const speedRanges = variableGcd ? variableGcdSpeedRanges(options, model, prepared.speedAttribute, checkActive)
    : model.gcdChoiceRanges;
  if (!speedRanges?.length) return start;
  const attributeByGroup = new Map([
    ["weapon", prepared.weaponAttribute], ["main", prepared.mainAttribute], ["det", prepared.detAttribute],
    ["ten", prepared.tenAttribute], ["crt", prepared.crtAttribute], ["dht", prepared.dhtAttribute],
    ["gcd", prepared.speedAttribute],
  ]);
  const attributes = groups.map(group => attributeByGroup.get(group.name));
  if (attributes.length !== EMPTY.length || new Set(attributes).size !== attributes.length ||
    attributes.includes(undefined) || [...model.ranges.keys()].some(axis => !attributes.includes(axis)) ||
    groups.some(group => group.classes.length === 0 || group.classes.some(entry =>
      entry.auxiliary !== undefined || !Number.isSafeInteger(entry.q)))) return start;
  const axes = attributes as number[];
  const speed = axes.indexOf(prepared.speedAttribute);
  const lookupEntries = options.foods.length * 2 * axes.reduce((sum, axis) => sum + model.rawMaximums[axis]! + 1, 0);
  if (lookupEntries > MAX_LOOKUP_ENTRIES) return start;
  checkActive();
  // For DPS, give each disjoint speed range its own allocation target while
  // sharing the other tables and all restart budgets.
  const extraSpeedEntries = (speedRanges.length - 1) * options.foods.length * 2 *
    (model.rawMaximums[prepared.speedAttribute]! + 1);
  // Estimate a full set of starts per food and range. All trials still share
  // the same runtime scan and allocation budgets.
  const splitScanEstimate = count * options.foods.length * speedRanges.length * STARTS_PER_FOOD * MAX_SWEEPS;
  const splitSpeed = prepared.useDps && speedRanges.length > 1 && speedRanges.length <= STARTS_PER_FOOD &&
    splitScanEstimate <= MAX_CANDIDATE_SCANS && lookupEntries + extraSpeedEntries <= MAX_LOOKUP_ENTRIES &&
    model.resistanceAllocationVariables.some(
      allocation => allocation.attributeIndex === prepared.speedAttribute,
    );
  const rangesByTrial = splitSpeed ? speedRanges.toReversed().map(range => [range]) : [speedRanges];
  const trials = prepareFoodTrials(options, prepared, axes, speed, rangesByTrial, checkActive);
  if (trials.length === 0) return start;
  const startsPerTrial = Math.floor(STARTS_PER_FOOD / rangesByTrial.length);

  const slots = options.slots.map((slot, slotIndex) => slot.map((item, index): Choice => ({
    index, attributes: axes.map(axis => model.fixedEquipmentAttributes[slotIndex]![index]![axis]!),
    uniqueRing: item.ringSlotIndex !== undefined && item.isUnique ? item.itemId : 0,
    limits: [], total: 0,
  })));
  for (const { slotIndex, candidateIndex, attributeIndex, stat, maxValue, maxTotalStats } of model.resistanceAllocationVariables) {
    // Resistance equipment occupies independent weapon or offhand slots. Ring
    // canonicalization can exchange identities, so allocation payloads stay out of those slots.
    if (options.slots[slotIndex]![candidateIndex]!.ringSlotIndex !== undefined) return start;
    const axis = axes.indexOf(attributeIndex);
    if (axis < 0) continue;
    const choice = slots[slotIndex]![candidateIndex]!;
    choice.limits.push({ axis, stat, max: maxValue });
    choice.total = maxTotalStats;
  }
  const variable = slots.flatMap((slot, index) => {
    const adjustable = slot.filter(choice => choice.limits.length > 0);
    return adjustable.length === 0 ? [] : [{ index, adjustable }];
  });
  if (variable.length === 0) return start;
  const rings = [0, 1].map(index => options.slots.findIndex(slot => slot[0]?.ringSlotIndex === index));
  const oppositeRing = options.slots.map(slot => {
    const side = slot[0]?.ringSlotIndex;
    return side === undefined ? -1 : rings[1 - side]!;
  });
  const initial = slots.map((slot, index) => {
    const candidate = start?.selection[index];
    const position = candidate === undefined ? 0 : options.slots[index]!.indexOf(candidate);
    return slot[Math.max(0, position)]!;
  });
  const fallback = start ?? { selection: options.slots.map(slot => slot[0]!), food: undefined, hint: new Map() };
  let bestStart = start;
  let best = { selection: initial, score: start ? verify(start) ?? -Infinity : -Infinity };
  let bestTrial = Math.max(0, trials.findIndex(trial => options.foods[trial.foodIndex] === start?.food));

  const order = slots.map((_, index) => index);
  const budget = { scans: MAX_CANDIDATE_SCANS, splits: MAX_ALLOCATION_SPLITS };
  let state = 1;
  const random = () => {
    state = (Math.imul(1_664_525, state) + 1_013_904_223) >>> 0;
    return state / 4_294_967_296;
  };

  const consider = (selected: Choice[], trialIndex: number, raw: readonly number[]) => {
    const { foodIndex, scores, layouts } = trials[trialIndex]!;
    const value = score(scores.exact, raw, EMPTY);
    const first = selected[rings[0]!]?.uniqueRing ?? 0;
    if (!Number.isSafeInteger(value) || (first !== 0 && first === selected[rings[1]!]?.uniqueRing)) return;
    if ((layouts.length < startsPerTrial || value > layouts.at(-1)!.score) && !layouts.some(layout => layout.score === value)) {
      layouts.push({ selection: [...selected], score: value });
      layouts.sort((a, b) => b.score - a.score);
      if (layouts.length > startsPerTrial) layouts.pop();
    }
    if (value <= best.score) return;
    const candidate = makeSingleGcdHint(options, prepared, fallback, selected.map(choice => choice.index), foodIndex);
    if (candidate === fallback) return;
    const resistanceAllocations = new Map<number, ReadonlyMap<CustomizableStat, number>>();
    for (const { index } of variable) {
      const choice = selected[index]!;
      const base = slots[index]![choice.index]!.attributes;
      const amounts = new Map<CustomizableStat, number>();
      for (const { axis, stat } of choice.limits) {
        const amount = choice.attributes[axis]! - base[axis]!;
        if (amount > 0) amounts.set(stat, amount);
      }
      if (amounts.size) resistanceAllocations.set(index, amounts);
    }
    const proposed = resistanceAllocations.size ? { ...candidate, resistanceAllocations } : candidate;
    if (verify(proposed) !== value) return;
    bestStart = proposed;
    best = { selection: [...selected], score: value };
    bestTrial = trialIndex;
  };

  const firstTrial = bestTrial;
  for (let turn = 0; turn < MAX_RESTARTS && budget.scans >= count; turn++) {
    checkActive();
    const trialIndex = turn < trials.length ? (firstTrial + turn) % trials.length
      : random() < 0.25 ? bestTrial : turn % trials.length;
    const { scores: food, layouts } = trials[trialIndex]!;
    // The lower endpoint leaves allocation available for the other stats.
    // Try the faster endpoint on alternate passes through the shared budget.
    const minimumSpeed = food.minimum[speed]!;
    const maximumSpeed = food.maximum[speed]!;
    const tryFaster = variableGcd && prepared.useDps && Math.floor(turn / trials.length) % 2 === 1 &&
      food.exact[speed]![maximumSpeed]! > food.exact[speed]![minimumSpeed]!;
    const speedTarget = tryFaster ? maximumSpeed : minimumSpeed;
    const parent = layouts.length > 0 && random() < 0.8 ? layouts[Math.floor(random() * layouts.length)]! : best;
    const selected = [...parent.selection];
    shuffle(order, random);
    if (turn >= trials.length) {
      const changes = Math.min(order.length, 1 + Math.floor(random() * 5));
      for (let i = 0; i < changes; i++) {
        const index = order[i]!;
        selected[index] = slots[index]![Math.floor(random() * slots[index]!.length)]!;
      }
    }
    if (turn % 3 === 0) {
      for (const { index, adjustable } of variable) selected[index] = adjustable[Math.floor(random() * adjustable.length)]!;
    }
    const raw = [...EMPTY];
    selected.forEach(choice => choice.attributes.forEach((value, axis) => { raw[axis] += value; }));
    for (const { index } of variable) {
      const choice = selected[index]!;
      if (choice.limits.length === 0) continue;
      choice.attributes.forEach((value, axis) => { raw[axis] -= value; });
      const repaired = allocate(slots[index]![choice.index]!, raw, food, speed, speedTarget, food.guide, budget);
      selected[index] = repaired;
      repaired.attributes.forEach((value, axis) => { raw[axis] += value; });
    }
    for (let pass = 0; pass < MAX_SWEEPS && budget.scans >= count; pass++) {
      budget.scans -= count;
      shuffle(order, random);
      let changed = false;
      const exact = pass >= MAX_SWEEPS - 2;
      const tables = exact ? food.exact : food.guide;
      for (const index of order) {
        checkActive();
        const current = selected[index]!;
        const otherRing = selected[oppositeRing[index]!]?.uniqueRing;
        current.attributes.forEach((value, axis) => { raw[axis] -= value; });
        let winning = current;
        let highest = -Infinity;
        for (const choice of slots[index]!) {
          if (choice.uniqueRing !== 0 && choice.uniqueRing === otherRing) continue;
          const allocated = allocate(choice, raw, food, speed, speedTarget, tables, budget);
          const value = score(tables, raw, allocated.attributes);
          if (value > highest || (value !== -Infinity && value === highest && choice.index === current.index)) {
            highest = value;
            winning = allocated;
          }
        }
        selected[index] = winning;
        winning.attributes.forEach((value, axis) => { raw[axis] += value; });
        changed ||= winning.index !== current.index || winning.limits.length > 0 &&
          winning.attributes.some((value, axis) => value !== current.attributes[axis]);
      }
      consider(selected, trialIndex, raw);
      if (!changed) {
        if (exact) break;
        pass = MAX_SWEEPS - 3;
      }
    }
  }
  checkActive();
  return bestStart;
}
