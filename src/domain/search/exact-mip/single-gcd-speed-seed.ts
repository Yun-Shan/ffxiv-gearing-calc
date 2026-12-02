import type { IntegerDamageFactors } from "../equipped-effects.ts";
import type { GcdSpeedRange } from "../search-types.ts";
import type { EquipInfo, FoodInfo } from "../types.ts";
import type { ResistanceAllocationVariable } from "./attribute-model.ts";
import { applyFoodParameter, getAttributeVector } from "./attributes.ts";
import { betterFactors, exactProduct } from "./factor-model.ts";
import { sparseMipStart, type GreedyMipStart } from "./initial-solution.ts";
import type { prepareExactMipModel } from "./model-preparation.ts";
import { hasRingPairProperty } from "./ring-domain.ts";
import { variableGcdSpeedRanges } from "./single-gcd-speed-ranges.ts";
import type { ExactMipOptions } from "./types.ts";

type Prepared = NonNullable<Awaited<ReturnType<typeof prepareExactMipModel>>>;
type Score = { weight: number; tenacity: number };
type EquipmentAllocation = NonNullable<EquipInfo["resistanceAllocation"]>;
type AllocationLimits = { speed?: ResistanceAllocationVariable; tenacity?: ResistanceAllocationVariable };
type Choice = Score & { speed: number; index: number; otherIndex?: number; allocation?: EquipmentAllocation };
type RingChoice = Choice & { itemId: number; unique: boolean };
type Part = { slot: number; otherSlot?: number; choices: Map<number, Choice> };
type RingPart = { slot: number; choices: Map<number, RingChoice[]> };
type Weight = { axis: number; value: number };
type Spend = (work: number) => boolean;
type PhysicalSelection = { selection: EquipInfo[]; equipped: EquipInfo[]; allocations: Map<number, EquipmentAllocation> };
type Selected = Omit<PhysicalSelection, "equipped"> & { food: FoodInfo | undefined; attributes: number[]; factors: IntegerDamageFactors };

const MAX_SLOTS = 16;
const MAX_CANDIDATES = 64_000;
const MAX_FOODS = 24;
const MAX_ATTRIBUTES = 32;
const MAX_SPEED_STATES = 4_096;
const MAX_WORK = 6_000_000;

function stronger(next: Score, current: Score | undefined): boolean {
  return current === undefined || next.weight > current.weight ||
    (next.weight === current.weight && next.tenacity > current.tenacity);
}

function keepRingChoice(rows: Map<number, RingChoice[]>, choice: RingChoice): void {
  const choices = rows.get(choice.speed);
  if (!choices) {
    rows.set(choice.speed, [choice]);
    return;
  }
  // For any fixed opposite ring at most one item ID is forbidden.
  const same = choices.findIndex(entry => entry.itemId === choice.itemId);
  const index = same >= 0 ? same : 1;
  if (!stronger(choice, choices[index])) return;
  choices[index] = choice;
  if (choices.length === 2 && stronger(choices[1]!, choices[0])) choices.reverse();
}

function pairRings(first: RingPart, second: RingPart, rawSpeedMax: number, spend: Spend): Part | undefined {
  const choices = new Map<number, Choice>();
  for (const [leftSpeed, left] of first.choices) {
    if (!spend(left.length * 2 * second.choices.size)) return;
    for (const [rightSpeed, right] of second.choices) {
      const speed = leftSpeed + rightSpeed;
      if (speed > rawSpeedMax) continue;
      for (const a of left) for (const b of right) {
        if (a.itemId === b.itemId && (a.unique || b.unique)) continue;
        const pair = { speed, index: a.index, otherIndex: b.index, weight: a.weight + b.weight, tenacity: a.tenacity + b.tenacity };
        if (stronger(pair, choices.get(speed))) choices.set(speed, pair);
      }
    }
  }
  return { slot: first.slot, otherSlot: second.slot, choices };
}

function tenacityAllocationLimits(
  prepared: Prepared, tenacityAxis: number, spend: Spend, checkActive: () => void,
): Map<number, AllocationLimits>[] | undefined {
  const { model, speedAttribute } = prepared;
  if (!spend(model.resistanceAllocationVariables.length)) return;
  const bySlot = model.fixedEquipmentAttributes.map(() => new Map<number, AllocationLimits>());
  for (const [index, allocation] of model.resistanceAllocationVariables.entries()) {
    if ((index & 255) === 0) checkActive();
    const { slotIndex, candidateIndex, attributeIndex } = allocation;
    const axis = attributeIndex === speedAttribute ? "speed" : attributeIndex === tenacityAxis ? "tenacity" : undefined;
    if (axis === undefined) continue;
    const candidates = bySlot[slotIndex]!;
    const limits = candidates.get(candidateIndex) ?? {};
    if (limits[axis] !== undefined) return;
    limits[axis] = allocation;
    candidates.set(candidateIndex, limits);
  }
  return bySlot;
}

function selectSlotParts(
  options: ExactMipOptions, prepared: Prepared, tenacityAxis: number, rawSpeedMax: number,
  weights: readonly Weight[], allocateTenacity: boolean, spend: Spend, checkActive: () => void,
): Part[] | undefined {
  const { model, speedAttribute: speedAxis } = prepared;
  const maximumWeight = weights.reduce((sum, { axis, value }) => sum + model.rawMaximums[axis]! * value, 0);
  if (!Number.isSafeInteger(maximumWeight)) return;
  const allocationLimits = allocateTenacity ? tenacityAllocationLimits(prepared, tenacityAxis, spend, checkActive) : undefined;
  if (allocateTenacity && !allocationLimits) return;
  const parts: Part[] = [];
  const rings: RingPart[] = [];
  for (const [slot, candidates] of options.slots.entries()) {
    const vectors = model.fixedEquipmentAttributes[slot];
    if (candidates.length !== vectors?.length || !spend(candidates.length)) return;
    const side = candidates[0]?.ringSlotIndex;
    const slotLimits = allocationLimits?.[slot];
    const choices = new Map<number, Choice>();
    const ringChoices = new Map<number, RingChoice[]>();
    for (const [index, candidate] of candidates.entries()) {
      if ((index & 255) === 0) checkActive();
      if (hasRingPairProperty(candidate)) return;
      // Locked custom parameters have already become fixed attributes in the model.
      // Ring canonicalization exchanges identities, so keep allocation payloads out of those slots.
      if (candidate.resistanceAllocation?.length ||
          (candidate.resistanceWeaponAdjust !== undefined && (!allocateTenacity || side !== undefined))) continue;
      const vector = vectors[index]!;
      const speed = vector[speedAxis]!, tenacity = vector[tenacityAxis]!;
      if (!Number.isSafeInteger(speed) || speed < 0 || !Number.isSafeInteger(tenacity) || tenacity < 0) return;
      if (speed > rawSpeedMax) continue;
      let weight = 0;
      for (const { axis, value } of weights) {
        const attribute = vector[axis]!;
        if (!Number.isSafeInteger(attribute) || attribute < 0) return;
        weight += value * attribute;
      }
      if (side !== undefined) {
        keepRingChoice(ringChoices, { speed, index, weight, tenacity, itemId: candidate.itemId, unique: candidate.isUnique === true });
        continue;
      }
      const { speed: speedLimit, tenacity: tenacityLimit } = slotLimits?.get(index) ?? {};
      const budget = speedLimit?.maxTotalStats ?? tenacityLimit?.maxTotalStats ?? 0;
      const maxExtraSpeed = Math.min(speedLimit?.maxValue ?? 0, budget, rawSpeedMax - speed);
      if (maxExtraSpeed > 0 && !spend(maxExtraSpeed)) return;
      // With speed fixed, the first pass maximizes tenacity using only this item's remaining budget.
      for (let extraSpeed = 0; extraSpeed <= maxExtraSpeed; extraSpeed++) {
        const extraTenacity = Math.min(tenacityLimit?.maxValue ?? 0, budget - extraSpeed);
        const choice: Choice = { speed: speed + extraSpeed, index, weight: weight + extraTenacity, tenacity: tenacity + extraTenacity };
        if (!stronger(choice, choices.get(choice.speed))) continue;
        if (extraSpeed > 0 || extraTenacity > 0) {
          const allocation = [];
          if (extraSpeed > 0 && speedLimit) {
            allocation.push({ stat: speedLimit.stat, baseParamId: speedLimit.baseParamId, value: extraSpeed });
          }
          if (extraTenacity > 0 && tenacityLimit) {
            allocation.push({ stat: tenacityLimit.stat, baseParamId: tenacityLimit.baseParamId, value: extraTenacity });
          }
          choice.allocation = allocation;
        }
        choices.set(choice.speed, choice);
      }
    }
    if (side === undefined) parts.push({ slot, choices });
    else rings[side] = { slot, choices: ringChoices };
  }
  if (rings.length) {
    if (!rings[0] || !rings[1]) return;
    const pair = pairRings(rings[0], rings[1], rawSpeedMax, spend);
    if (pair === undefined) return;
    parts.push(pair);
  }
  return parts.sort((a, b) => a.choices.size - b.choices.size);
}

function physicalSelection(
  options: ExactMipOptions, model: Prepared["model"], history: readonly {
    slot: number; otherSlot?: number; choices: readonly Choice[]; path: Int32Array;
  }[], speed: number,
): PhysicalSelection {
  const selected = new Array<number>(options.slots.length);
  const allocations = new Map<number, EquipmentAllocation>();
  for (let i = history.length - 1; i >= 0; i--) {
    const { slot, otherSlot, choices, path } = history[i]!;
    const choice = choices[path[speed]!]!;
    selected[slot] = choice.index;
    if (choice.allocation) allocations.set(slot, choice.allocation);
    if (otherSlot !== undefined) selected[otherSlot] = choice.otherIndex!;
    speed -= choice.speed;
  }
  const order = model.canonicalRingOrder;
  if (order) {
    const { firstSlotIndex: a, secondSlotIndex: b, firstRanks, secondRanks } = order;
    const first = firstRanks[selected[a]!]!, second = secondRanks[selected[b]!]!;
    if (first > second) {
      selected[a] = firstRanks.indexOf(second);
      selected[b] = secondRanks.indexOf(first);
    }
  }
  const selection = options.slots.map((slot, i) => slot[selected[i]!]!);
  const equipped = allocations.size ? selection.map((item, slot) => {
    const resistanceAllocation = allocations.get(slot);
    return resistanceAllocation ? { ...item, resistanceAllocation } : item;
  }) : selection;
  return { selection, equipped, allocations };
}

function containsSpeed(ranges: readonly GcdSpeedRange[], speed: number): boolean {
  let first = 0, last = ranges.length;
  while (first < last) {
    const middle = Math.floor((first + last) / 2);
    const range = ranges[middle]!;
    if (speed < range.min) last = middle;
    else if (speed > range.max) first = middle + 1;
    else return true;
  }
  return false;
}

function pickAtFinalSpeed(
  options: ExactMipOptions, prepared: Prepared, tenacityAxis: number,
  speedRanges: readonly GcdSpeedRange[], tenacityMin: number, tenacityMax: number, rawSpeedMax: number,
  weights: readonly Weight[], allocateTenacity: boolean, spend: Spend, checkActive: () => void,
): Selected | undefined {
  const parts = selectSlotParts(options, prepared, tenacityAxis, rawSpeedMax, weights, allocateTenacity, spend, checkActive);
  if (!parts || parts.some(part => part.choices.size === 0)) return;
  const { model, speedAttribute: speedAxis } = prepared;
  const history = [];
  let speeds = [0];
  let prefixWeights = new Float64Array(rawSpeedMax + 1);
  let prefixTenacity = new Float64Array(rawSpeedMax + 1);
  for (const { slot, otherSlot, choices: bySpeed } of parts) {
    const choices = [...bySpeed.values()];
    const nextSpeeds: number[] = [];
    const nextWeights = new Float64Array(rawSpeedMax + 1).fill(-Infinity);
    const nextTenacity = new Float64Array(rawSpeedMax + 1);
    const path = new Int32Array(rawSpeedMax + 1);
    for (const speed of speeds) {
      if (!spend(choices.length)) return;
      for (const [index, choice] of choices.entries()) {
        const sum = speed + choice.speed;
        if (sum > rawSpeedMax) continue;
        const weight = prefixWeights[speed]! + choice.weight;
        const tenacity = prefixTenacity[speed]! + choice.tenacity;
        const previous = nextWeights[sum]!;
        if (weight < previous || (weight === previous && tenacity <= nextTenacity[sum]!)) continue;
        if (previous === -Infinity) nextSpeeds.push(sum);
        nextWeights[sum] = weight;
        nextTenacity[sum] = tenacity;
        path[sum] = index;
      }
    }
    history.push({ slot, otherSlot, choices, path });
    speeds = nextSpeeds;
    prefixWeights = nextWeights;
    prefixTenacity = nextTenacity;
  }

  const foods: readonly (FoodInfo | undefined)[] = options.foods.length ? options.foods : [undefined];
  const trials = foods.map(food => ({ food,
    speedBonus: food?.baseParams.find(parameter => parameter.baseParamId === options.attributeIds[speedAxis]),
    tenacityBonus: food?.baseParams.find(parameter => parameter.baseParamId === options.attributeIds[tenacityAxis]),
  }));
  // Each endpoint/food trial charges the maximum number of interval probes.
  const workPerEndpoint = trials.length * (1 + Math.floor(Math.log2(speedRanges.length)));
  const maximizeTenacity = options.constraints?.maxToughnessMode === true;
  let best: Selected | undefined;
  for (const rawSpeed of speeds) {
    if (!spend(workPerEndpoint)) break;
    const rawTenacity = prefixTenacity[rawSpeed]!;
    let physical: PhysicalSelection | undefined;
    for (const { food, speedBonus, tenacityBonus } of trials) {
      const speed = speedBonus ? applyFoodParameter(rawSpeed, speedBonus) : rawSpeed;
      if (!containsSpeed(speedRanges, speed)) continue;
      const tenacity = tenacityBonus ? applyFoodParameter(rawTenacity, tenacityBonus) : rawTenacity;
      if (tenacity < tenacityMin || tenacity > tenacityMax) continue;
      const bestTenacity = maximizeTenacity ? best?.attributes[tenacityAxis] : undefined;
      if (bestTenacity !== undefined && tenacity < bestTenacity) continue;
      const { selection, equipped, allocations } = physical ??= physicalSelection(options, model, history, rawSpeed);
      const attributes = getAttributeVector(equipped, food, options.attributeIds, undefined, options.statIndexes);
      const factors = prepared.factorEvaluator(attributes);
      if (factors && ((bestTenacity !== undefined && tenacity > bestTenacity) || betterFactors(factors, best?.factors, prepared.useDps))) {
        best = { selection, allocations, food, attributes, factors };
      }
    }
  }
  return best;
}

function damageWeights(prepared: Prepared, tenacityAxis: number, attributes: readonly number[]): Weight[] {
  const axes = [prepared.weaponAttribute, prepared.mainAttribute, prepared.detAttribute, tenacityAxis,
    prepared.crtAttribute, prepared.dhtAttribute];
  const weights: Weight[] = [];
  const vector = [...attributes];
  for (const axis of axes) {
    if (axis === undefined) continue;
    const raw = attributes[axis]!;
    const step = axis === prepared.weaponAttribute ? 10 : 80;
    const low = Math.max(0, raw - step), high = raw + step;
    if (!Number.isSafeInteger(high)) continue;
    vector[axis] = low;
    const from = prepared.factorEvaluator(vector);
    vector[axis] = high;
    const to = prepared.factorEvaluator(vector);
    vector[axis] = raw;
    if (!from || !to) continue;
    const slope = (Math.log(Number(exactProduct(to))) - Math.log(Number(exactProduct(from)))) / (high - low);
    const value = Math.round(slope * 1e9 * (axis === tenacityAxis ? 2 : 1));
    if (Number.isSafeInteger(value) && value > 0) weights.push({ axis, value });
  }
  return weights;
}

/** Find a verified witness with a bounded raw-speed DP. */
export function proposeSpeedRangeSeed(
  options: ExactMipOptions, prepared: Prepared, checkActive: () => void, verify: (start: GreedyMipStart) => number | undefined,
): GreedyMipStart | undefined {
  const { model, speedAttribute, tenAttribute } = prepared;
  const tenacityRange = tenAttribute === undefined ? undefined : model.ranges.get(tenAttribute);
  const maximizeTenacity = options.constraints?.maxToughnessMode === true;
  if ((model.gcdChoiceRanges.length === 0 && !model.ranges.has(speedAttribute)) ||
      tenAttribute === undefined || (!maximizeTenacity && tenacityRange?.min === undefined) || options.equipmentAttributeExtractor ||
      [...model.ranges.keys()].some(axis => axis !== speedAttribute && axis !== tenAttribute) ||
      options.slots.length === 0 || options.slots.length > MAX_SLOTS || options.foods.length > MAX_FOODS ||
      options.attributeIds.length > MAX_ATTRIBUTES || options.slots.reduce((sum, slot) => sum + slot.length, 0) > MAX_CANDIDATES) return;
  const speedRanges = variableGcdSpeedRanges(options, model, speedAttribute, checkActive);
  const lastSpeedRange = speedRanges?.at(-1);
  if (!speedRanges || !lastSpeedRange) return;
  // Valid food adds a nonnegative bonus. Only raw speeds at or below the final maximum are useful.
  const rawSpeedMax = Math.min(lastSpeedRange.max, model.rawMaximums[speedAttribute]!);
  if (!Number.isSafeInteger(rawSpeedMax) || rawSpeedMax < 0 || rawSpeedMax >= MAX_SPEED_STATES) return;

  let work = MAX_WORK;
  const spend: Spend = amount => {
    checkActive();
    work -= amount;
    return work >= 0;
  };
  const pick = (weights: readonly Weight[], allocateTenacity = false) => pickAtFinalSpeed(options, prepared, tenAttribute, speedRanges,
    tenacityRange?.min ?? 0, tenacityRange?.max ?? Infinity, rawSpeedMax, weights, allocateTenacity, spend, checkActive);
  const verified = (choice: Selected): GreedyMipStart | undefined => {
    const { selection, food, allocations } = choice;
    const hint = sparseMipStart(options.slots, options.foods, model.slotVariables, model.foodVariables, selection, food);
    if (!hint) return;
    const start: GreedyMipStart = { selection, food, hint };
    if (allocations.size) {
      start.resistanceAllocations = new Map([...allocations].map(([slot, values]) => [slot,
        new Map(values.map(({ stat, value }) => [stat, value])),
      ]));
    }
    checkActive();
    const score = verify(start);
    checkActive();
    return Number.isSafeInteger(score) ? start : undefined;
  };
  const feasible = pick([{ axis: tenAttribute, value: 1 }], maximizeTenacity);
  if (!feasible) return;
  const first = verified(feasible);
  if (!first || maximizeTenacity || work <= 0) return first;

  // Reweight around the first legal loadout to seek a stronger incumbent.
  // These finite differences only order proposals. Full-model verification supplies the cutoff.
  const weights = damageWeights(prepared, tenAttribute, feasible.attributes);
  if (!weights.length) return first;
  const better = pick(weights);
  return better && betterFactors(better.factors, feasible.factors, prepared.useDps) ? verified(better) ?? first : first;
}
