import type { GcdSpeedRange } from "../search-types.ts";
import { fixedWeaponPriceGroups } from "./fixed-weapon-price-groups.ts";
import type { prepareExactMipModel } from "./model-preparation.ts";
import { variableGcdSpeedRanges } from "./single-gcd-speed-ranges.ts";
import type { ExactMipOptions, FactorClass, FactorGroup } from "./types.ts";

type ProductionModel = NonNullable<Awaited<ReturnType<typeof prepareExactMipModel>>>;
type PreparedModel = Pick<ProductionModel, "groups" | "weaponAttribute" | "mainAttribute" |
  "detAttribute" | "tenAttribute" | "crtAttribute" | "dhtAttribute" | "speedAttribute"> & {
    model: Pick<ProductionModel["model"], "gcdChoiceRanges" | "gcdChoiceVariables" | "finalVariables" |
      "ranges" | "fixedEquipmentAttributes" |
      "equipmentAttributes" | "resistanceAllocationVariables" | "rawMinimums" | "foodBonuses" | "rows" | "slotVariables">;
  };
type Options = Pick<ExactMipOptions, "attributeIds" | "constraints" | "foods" | "speedAttributeId">;
export type PricedClass = { original: FactorClass; min: number; max: number };
type PricedGroup = { original: FactorGroup; attribute: number | undefined; classes: PricedClass[] };
export type AttributeBounds = { min: number[]; max: number[]; allocationTotal?: number };
type AllocationMetadata = { limits: Map<number, number>; variables: Set<string>; total: number | undefined };
type RationalFoodBonus = { base: bigint; numerator: bigint; denominator: bigint; cap: bigint };
type FoodBounds = AttributeBounds & { bonuses: (RationalFoodBonus | undefined)[] };
type SelectionMasks = { slotMasks: Uint8Array[]; foodMask: Uint8Array };
type BoundResult = { groups: FactorGroup[]; selectionMasks: SelectionMasks | undefined };

const MAX_SUPPORT_WORK = 32_000_000;
const MAX_PARTITIONS = 8;
const MAX_PRICE_PASSES = 4;
const PRICE_SAMPLE_PER_SLOT = 128;
const PRICE_STEPS = [-2, -1, -0.5, 0.5, 1, 2];
const MAX_FIXED_FOOD_CHOICES = 8;
const MAX_FIXED_FOOD_WORK = 96_000_000;
const MAX_SUBGRADIENT_STEPS = 128;
const MIN_SUBGRADIENT_STEPS = 24;
const MAX_PROPOSED_PRICE = 100_000_000_000;

function nonnegativeInteger(value: number | undefined): value is number {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0;
}

function preparePricedGroups(
  options: Options, prepared: PreparedModel, checkActive: () => void, variableGcd = false,
): PricedGroup[] | undefined {
  let speedRanges: readonly GcdSpeedRange[];
  let fixedGcd: number | undefined;
  if (variableGcd) {
    const ranges = variableGcdSpeedRanges(options, prepared.model, prepared.speedAttribute, checkActive);
    if (!ranges?.length) return;
    speedRanges = ranges;
  } else {
    const [requestedGcd] = options.constraints?.gcdChoices ?? [];
    const [speed] = prepared.model.gcdChoiceRanges;
    if (options.constraints?.gcdChoices?.length !== 1 || prepared.model.gcdChoiceRanges.length !== 1 ||
      requestedGcd === undefined || !Number.isFinite(requestedGcd) || requestedGcd <= 0 ||
      options.speedAttributeId === undefined || options.attributeIds[prepared.speedAttribute] !== options.speedAttributeId ||
      speed === undefined || !nonnegativeInteger(speed.min) || !nonnegativeInteger(speed.max) || speed.min > speed.max) return;
    speedRanges = [speed];
    fixedGcd = Math.round(requestedGcd * 100);
  }
  const attributesByName = new Map([
    ["weapon", prepared.weaponAttribute], ["main", prepared.mainAttribute], ["det", prepared.detAttribute],
    ["ten", prepared.tenAttribute], ["crt", prepared.crtAttribute], ["dht", prepared.dhtAttribute],
    ["gcd", prepared.speedAttribute],
  ]);
  const groups: PricedGroup[] = [];
  if (prepared.groups.length !== attributesByName.size) return;
  for (const original of prepared.groups) {
    if (!attributesByName.has(original.name)) return;
    const attribute = attributesByName.get(original.name);
    attributesByName.delete(original.name);
    const range = attribute === undefined ? undefined : prepared.model.ranges.get(attribute);
    const rangeMin = Math.ceil(range?.min ?? -Infinity);
    const rangeMax = Math.floor(range?.max ?? Infinity);
    if (variableGcd && ((range?.min !== undefined && !Number.isSafeInteger(rangeMin)) ||
      (range?.max !== undefined && !Number.isSafeInteger(rangeMax)))) return;
    const classes: PricedClass[] = [];
    let previousEnd = -1;
    let firstSpeedRange = 0;
    for (const [index, entry] of original.classes.entries()) {
      if (variableGcd && (index & 4095) === 0) checkActive();
      // An auxiliary contribution makes a factor coordinate differ from the
      // associated final attribute. Only the direct-coordinate model is used here.
      if (entry.auxiliary !== undefined || !nonnegativeInteger(entry.min) || !nonnegativeInteger(entry.max) ||
        entry.min > entry.max || !Number.isSafeInteger(entry.q) ||
        (variableGcd && (entry.min <= previousEnd || !Number.isSafeInteger(entry.value) || entry.value <= 0))) return;
      previousEnd = entry.max;
      const min = Math.max(rangeMin, entry.min);
      const max = Math.min(rangeMax, entry.max);
      if (min > max) continue;
      if (!nonnegativeInteger(min) || !nonnegativeInteger(max)) return;
      if (original.name !== "gcd") {
        classes.push({ original: entry, min, max });
        continue;
      }
      if (variableGcd) {
        while (firstSpeedRange < speedRanges.length && speedRanges[firstSpeedRange]!.max < min) firstSpeedRange++;
      }
      for (let i = firstSpeedRange; i < speedRanges.length && speedRanges[i]!.min <= max; i++) {
        const speed = speedRanges[i]!;
        const first = Math.max(speed.min, min);
        const last = Math.min(speed.max, max);
        if (first > last) continue;
        if (fixedGcd !== undefined && entry.value !== fixedGcd) return;
        classes.push({ original: entry, min: first, max: last });
      }
    }
    if (classes.length === 0) return;
    groups.push({ original, attribute, classes });
  }
  return groups;
}

function foodBonus(raw: bigint, parameter: RationalFoodBonus): bigint {
  const amount = (raw + parameter.base) * parameter.numerator / parameter.denominator;
  return amount < parameter.cap ? amount : parameter.cap;
}

function foodBounds(options: Options, prepared: PreparedModel, groups: readonly PricedGroup[]): FoodBounds[] | undefined {
  const foods = Array.from({ length: Math.max(1, options.foods.length) }, (): FoodBounds => ({
    min: groups.map(() => 0),
    max: groups.map(() => 0),
    bonuses: groups.map(() => undefined),
  }));
  for (const bonus of prepared.model.foodBonuses) {
    const axis = groups.findIndex((group) => group.attribute === bonus.attribute);
    if (axis < 0) continue;
    const food = options.foods[bonus.foodIndex];
    const attributeId = options.attributeIds[bonus.attribute];
    const params = food?.baseParams.filter((param) => param.baseParamId === attributeId);
    if (params?.length !== 1) return;
    const base = params[0]!.baseValue ?? 0;
    const minimumRaw = prepared.model.rawMinimums[bonus.attribute];
    const { numerator, denominator, cap, maximumRaw } = bonus;
    if (!nonnegativeInteger(base) || !nonnegativeInteger(minimumRaw) || !nonnegativeInteger(maximumRaw) ||
      !nonnegativeInteger(cap) || !nonnegativeInteger(numerator) || !nonnegativeInteger(denominator) ||
      denominator === 0) return;
    const parameter = {
      base: BigInt(base), numerator: BigInt(numerator), denominator: BigInt(denominator), cap: BigInt(cap),
    };
    const foodBounds = foods[bonus.foodIndex]!;
    if (foodBounds.bonuses[axis] !== undefined || BigInt(minimumRaw) + parameter.base > BigInt(maximumRaw)) return;
    foodBounds.bonuses[axis] = parameter;
    foodBounds.min[axis] = Number(foodBonus(BigInt(minimumRaw), parameter));
    foodBounds.max[axis] = Number(foodBonus(BigInt(maximumRaw) - parameter.base, parameter));
  }
  return foods;
}

function equipmentBounds(
  options: Options,
  prepared: PreparedModel,
  groups: readonly PricedGroup[],
  absoluteCoordinates: bigint[],
  checkActive: () => void,
): { slots: AttributeBounds[][]; coupledCandidates: number } | undefined {
  const { fixedEquipmentAttributes, equipmentAttributes, resistanceAllocationVariables, rows, slotVariables } = prepared.model;
  if (equipmentAttributes.length !== fixedEquipmentAttributes.length) return;
  const allocationBySlot = fixedEquipmentAttributes.map(() => new Map<number, AllocationMetadata>());
  for (const allocation of resistanceAllocationVariables) {
    const { slotIndex, candidateIndex, attributeIndex, maxValue, maxTotalStats, variable } = allocation;
    if (!nonnegativeInteger(slotIndex) || !nonnegativeInteger(candidateIndex) || !nonnegativeInteger(attributeIndex) ||
      !nonnegativeInteger(maxValue) || candidateIndex >= (fixedEquipmentAttributes[slotIndex]?.length ?? 0) ||
      attributeIndex >= options.attributeIds.length) return;
    const slot = allocationBySlot[slotIndex]!;
    const candidate = slot.get(candidateIndex) ?? {
      limits: new Map<number, number>(), variables: new Set<string>(),
      total: nonnegativeInteger(maxTotalStats) ? maxTotalStats : undefined,
    };
    if (candidate.total !== maxTotalStats || maxValue > maxTotalStats || candidate.variables.has(variable)) {
      candidate.total = undefined;
    }
    candidate.variables.add(variable);
    const sum = (candidate.limits.get(attributeIndex) ?? 0) + maxValue;
    if (!Number.isSafeInteger(sum)) return;
    candidate.limits.set(attributeIndex, sum);
    slot.set(candidateIndex, candidate);
  }
  const totalRows = resistanceAllocationVariables.length === 0 ? undefined
    : new Map(rows?.filter(({ name }) => name.startsWith("rw_total_")).map(row => [row.name, row]));
  const slots: AttributeBounds[][] = [];
  let coupledCandidates = 0;
  for (let slotIndex = 0; slotIndex < fixedEquipmentAttributes.length; slotIndex++) {
    checkActive();
    const fixed = fixedEquipmentAttributes[slotIndex]!;
    const upper = equipmentAttributes[slotIndex];
    if (fixed.length === 0 || upper?.length !== fixed.length) return;
    const maximums = groups.map(() => 0);
    const vectors: AttributeBounds[] = [];
    for (let candidateIndex = 0; candidateIndex < fixed.length; candidateIndex++) {
      const fixedVector = fixed[candidateIndex];
      const upperVector = upper[candidateIndex];
      if (fixedVector?.length !== options.attributeIds.length || upperVector?.length !== options.attributeIds.length) return;
      const allocations = allocationBySlot[slotIndex]!.get(candidateIndex);
      const min: number[] = [];
      const max: number[] = [];
      for (const [axis, { attribute }] of groups.entries()) {
        const lowerValue = attribute === undefined ? 0 : fixedVector[attribute];
        const upperValue = attribute === undefined ? 0 : upperVector[attribute];
        if (!nonnegativeInteger(lowerValue) || !nonnegativeInteger(upperValue) ||
          upperValue !== lowerValue + (attribute === undefined ? 0 : allocations?.limits.get(attribute) ?? 0)) return;
        maximums[axis] = Math.max(maximums[axis]!, upperValue);
        min.push(lowerValue);
        max.push(upperValue);
      }
      const bounds: AttributeBounds = { min, max: allocations === undefined ? min : max };
      const total = allocations?.total;
      if (total !== undefined && max.reduce((sum, value, axis) => sum + (value - min[axis]!), 0) > total) {
        const row = totalRows?.get(`rw_total_${slotIndex}_${candidateIndex}`);
        const selection = slotVariables?.[slotIndex]?.[candidateIndex];
        // A missing or different row leaves the complete original box bound.
        // Unit costs make the price order exact for integer allocation.
        if (row?.sense === "<=" && row.rhs === 0 && selection !== undefined &&
          row.terms.size === allocations!.variables.size + 1 && row.terms.get(selection) === -total &&
          [...allocations!.variables].every((variable) => row.terms.get(variable) === 1)) {
          bounds.allocationTotal = total;
          coupledCandidates++;
        }
      }
      vectors.push(bounds);
    }
    slots.push(vectors);
    maximums.forEach((value, axis) => { absoluteCoordinates[axis] = absoluteCoordinates[axis]! + BigInt(value); });
  }
  return { slots, coupledCandidates };
}

function positivePriceOrder(prices: readonly number[]): number[] {
  return prices.flatMap((price, axis) => price > 0 ? [axis] : [])
    .sort((left, right) => prices[right]! - prices[left]!);
}

function allocationSupport(
  bounds: AttributeBounds,
  prices: readonly number[],
  order: readonly number[],
  gradient?: number[],
): number {
  let remaining = bounds.allocationTotal!;
  let gain = 0;
  // Unpriced or negatively priced allocations can remain zero under a
  // maximum-total limit. The optimal increments are a linear fill in
  // decreasing positive-price order, including when prices tie.
  for (const axis of order) {
    const amount = Math.min(remaining, bounds.max[axis]! - bounds.min[axis]!);
    gain += amount * prices[axis]!;
    if (gradient !== undefined) gradient[axis] = gradient[axis]! + amount;
    remaining -= amount;
    if (remaining === 0) break;
  }
  return gain;
}

function signedSupport(bounds: AttributeBounds, prices: readonly number[], order?: readonly number[]): number {
  let value = 0;
  if (bounds.allocationTotal !== undefined && order !== undefined) {
    for (let axis = 0; axis < prices.length; axis++) value += prices[axis]! * bounds.min[axis]!;
    return value + allocationSupport(bounds, prices, order);
  }
  for (let axis = 0; axis < prices.length; axis++) {
    const price = prices[axis]!;
    value += price * (price >= 0 ? bounds.max[axis]! : bounds.min[axis]!);
  }
  return value;
}

export function supportingAttributePoint(bounds: AttributeBounds, prices: readonly number[], order: readonly number[]) {
  if (bounds.allocationTotal === undefined) {
    return prices.map((price, axis) => price >= 0 ? bounds.max[axis]! : bounds.min[axis]!);
  }
  const point = [...bounds.min];
  allocationSupport(bounds, prices, order, point);
  return point;
}

export function classSupport(entry: PricedClass, price: number): number {
  return entry.original.q - price * (price >= 0 ? entry.min : entry.max);
}

export function retainChoices(
  choices: readonly AttributeBounds[],
  mask: Uint8Array,
  prices: readonly number[],
  upper: number,
  qMinimum: number,
  order?: readonly number[],
): void {
  let maximum = -Infinity;
  const supports = choices.map((entry) => {
    const value = signedSupport(entry, prices, order);
    maximum = Math.max(maximum, value);
    return value;
  });
  const other = upper - maximum;
  supports.forEach((value, index) => {
    if (other + value >= qMinimum) mask[index] = 1;
  });
}

export function rawFoodClasses(
  classes: readonly (readonly PricedClass[])[],
  food: FoodBounds,
  raw: AttributeBounds,
): PricedClass[][] {
  return classes.map((entries, axis) => {
    const parameter = food.bonuses[axis];
    const rawMin = raw.min[axis]!;
    const rawMax = raw.max[axis]!;
    const lowerBound = (target: bigint): number => {
      let min = rawMin;
      let max = rawMax + 1;
      while (min < max) {
        const middle = min + Math.floor((max - min) / 2);
        const value = BigInt(middle);
        if (value + foodBonus(value, parameter!) < target) min = middle + 1;
        else max = middle;
      }
      return min;
    };
    // Food bonus and raw attribute are both nondecreasing, so a closed final
    // interval has one closed integer preimage in the possible raw range.
    return entries.flatMap((entry) => {
      const min = parameter === undefined ? Math.max(rawMin, entry.min) : lowerBound(BigInt(entry.min));
      const max = parameter === undefined ? Math.min(rawMax, entry.max) : lowerBound(BigInt(entry.max) + 1n) - 1;
      return min <= max ? [{ ...entry, min, max }] : [];
    });
  });
}

export function fixedFoodPriceDomain(
  options: Options, prepared: PreparedModel, checkActive: () => void, variableGcd = false,
) {
  if (options.constraints?.maxToughnessMode) return;
  const priced = preparePricedGroups(options, prepared, checkActive, variableGcd);
  if (!priced) return;
  const order = ["weapon", "main", "det", "ten", "crt", "dht", "gcd"];
  const groups = order.map(name => priced.find(group => group.original.name === name)!);
  const attributes = groups.flatMap(group => group.attribute === undefined ? [] : [group.attribute]);
  if (new Set(attributes).size !== attributes.length ||
    (variableGcd && [...prepared.model.ranges.keys()].some(axis => !attributes.includes(axis)))) return;
  const maximums = groups.map(() => 0n);
  const equipment = equipmentBounds(options, prepared, groups, maximums, checkActive);
  const foods = foodBounds(options, prepared, groups);
  if (!equipment || !foods) return;
  // Leave room for the exclusive endpoint used by the food preimage search.
  if (maximums.some(value => value >= BigInt(Number.MAX_SAFE_INTEGER))) return;
  const raw = { min: groups.map(() => 0), max: maximums.map(Number) };
  for (const slot of equipment.slots) {
    checkActive();
    for (let axis = 0; axis < groups.length; axis++) {
      let minimum = Infinity;
      for (const choice of slot) minimum = Math.min(minimum, choice.min[axis]!);
      raw.min[axis] += minimum;
    }
  }
  return { groups, ...equipment, foods, raw };
}

export type RawFactorInterval = { min: number; max: number; q: number; value: number };

/** Invert the same canonical food rows and factor classes used by the integer bound. */
export function fixedFoodProofDomain(
  options: Options, prepared: PreparedModel, checkActive: () => void, variableGcd = false,
) {
  if (prepared.model.resistanceAllocationVariables.length > 0) return;
  const domain = fixedFoodPriceDomain(options, prepared, checkActive, variableGcd);
  if (!domain) return;
  const { groups, foods, raw } = domain;
  // Bounds also limit the size of dense lookup tables used by the enumeration.
  if (raw.max.some(value => value > 16_384)) return;
  const slots = domain.slots.map(slot => slot.map(choice => choice.min));
  const classes = groups.map(group => group.classes);
  const branches = foods.flatMap((food, foodIndex) => {
    checkActive();
    const rawClasses = rawFoodClasses(classes, food, raw).map(entries => entries.map(
      ({ min, max, original: { q, value } }): RawFactorInterval => ({ min, max, q, value }),
    ));
    if (rawClasses.some(entries => entries.length === 0)) return [];
    const critical = rawClasses[4]!;
    const count = Math.min(MAX_PARTITIONS, critical.length);
    return Array.from({ length: count }, (_, i) => ({
      foodIndex, classes: rawClasses.map((entries, axis) => axis === 4
        ? critical.slice(Math.floor(i * critical.length / count), Math.floor((i + 1) * critical.length / count))
        : entries),
    }));
  });
  return { slots, branches, maximums: raw.max };
}

function rawSupport(
  slots: readonly (readonly AttributeBounds[])[],
  classes: readonly (readonly PricedClass[])[],
  prices: readonly number[],
  order: readonly number[] | undefined,
  gradient?: number[],
  factorMaximums?: number[],
  slotMaximizers?: AttributeBounds[],
): number {
  let total = 0;
  for (const slot of slots) {
    let maximum = -Infinity;
    let maximizer = slot[0]!;
    for (const choice of slot) {
      const value = signedSupport(choice, prices, order);
      if (value > maximum) {
        maximum = value;
        maximizer = choice;
      }
    }
    total += maximum;
    slotMaximizers?.push(maximizer);
    if (gradient !== undefined) {
      const coupled = maximizer.allocationTotal !== undefined && order !== undefined;
      for (const [axis, price] of prices.entries()) {
        gradient[axis] = gradient[axis]! + (coupled || price < 0 ? maximizer.min[axis]! : maximizer.max[axis]!);
      }
      if (coupled) allocationSupport(maximizer, prices, order, gradient);
    }
  }
  for (const [axis, entries] of classes.entries()) {
    const price = prices[axis]!;
    let maximum = -Infinity;
    let coordinate = 0;
    for (const entry of entries) {
      const point = price >= 0 ? entry.min : entry.max;
      const value = entry.original.q - price * point;
      if (value > maximum) {
        maximum = value;
        coordinate = point;
      }
    }
    total += maximum;
    if (gradient !== undefined) gradient[axis] = gradient[axis]! - coordinate;
    if (factorMaximums !== undefined) factorMaximums[axis] = maximum;
  }
  return total;
}

export function fixedFoodPriceSupport(
  slots: readonly (readonly AttributeBounds[])[],
  classes: readonly (readonly PricedClass[])[],
  prices: readonly number[],
) {
  const order = positivePriceOrder(prices);
  const factorMaximums: number[] = [];
  const slotMaximizers: AttributeBounds[] = [];
  const upper = rawSupport(slots, classes, prices, order, undefined, factorMaximums, slotMaximizers);
  return { upper, order, factorMaximums, slotMaximizers };
}

function refineFixedFoodSelections(
  groups: readonly PricedGroup[],
  slots: readonly (readonly AttributeBounds[])[],
  foods: readonly FoodBounds[],
  preliminary: SelectionMasks,
  possible: ReadonlySet<FactorClass>,
  qMinimum: number,
  exactArithmetic: (prices: readonly number[]) => boolean,
  checkActive: () => void,
  variableGcd: boolean,
): { masks: SelectionMasks; possible: Set<FactorClass> } | undefined {
  const foodIndexes = [...preliminary.foodMask.keys()].filter((i) => preliminary.foodMask[i]);
  if (foodIndexes.length < 2 || foodIndexes.length > (variableGcd ? 17 : MAX_FIXED_FOOD_CHOICES)) return;
  const slotIndexes = preliminary.slotMasks.map((mask) => [...mask.keys()].filter((i) => mask[i]));
  const candidateCount = slotIndexes.reduce((sum, slot) => sum + slot.length, 0);
  if (slotIndexes.some((slot) => slot.length === 0)) return;
  const classes = groups.map((group) => group.classes.filter((entry) => possible.has(entry.original)));
  if (classes.some((entries) => entries.length === 0)) return;
  const splitAxis = groups.findIndex(({ original }) => original.name === "crt");
  const partitions = Math.min(MAX_PARTITIONS, Math.ceil(classes[splitAxis]!.length / 24));
  const classCount = classes.reduce((sum, entries) => sum + entries.length, 0);
  const domain = slotIndexes.map((indexes, slot) => indexes.map((index) => slots[slot]![index]!));
  const coupledCandidates = domain.reduce((sum, slot) =>
    sum + slot.filter(candidate => candidate.allocationTotal !== undefined).length, 0);
  const workPerScan = (candidateCount + coupledCandidates) * groups.length + classCount;
  const scans = Math.floor(MAX_FIXED_FOOD_WORK / (foodIndexes.length * partitions * workPerScan));
  const iterations = Math.min(MAX_SUBGRADIENT_STEPS, scans - 2);
  if (iterations < MIN_SUBGRADIENT_STEPS) return;

  const raw = { min: groups.map(() => 0), max: groups.map(() => 0) };
  for (const slot of domain) {
    for (let axis = 0; axis < groups.length; axis++) {
      let minimum = Infinity;
      let maximum = 0;
      for (const choice of slot) {
        minimum = Math.min(minimum, choice.min[axis]!);
        maximum = Math.max(maximum, choice.max[axis]!);
      }
      raw.min[axis] = raw.min[axis]! + minimum;
      raw.max[axis] = raw.max[axis]! + maximum;
    }
  }
  if (raw.max.some((maximum) => !Number.isSafeInteger(maximum + 1))) return;

  const retained = new Set<FactorClass>();
  const masks = {
    slotMasks: domain.map((slot) => new Uint8Array(slot.length)),
    foodMask: new Uint8Array(preliminary.foodMask.length),
  };
  const priceMargin = Math.max(1, Math.abs(qMinimum) / 100_000);
  for (const foodIndex of foodIndexes) {
    checkActive();
    const foodClasses = rawFoodClasses(classes, foods[foodIndex]!, raw);
    if (foodClasses.some((entries) => entries.length === 0)) continue;
    const split = foodClasses[splitAxis]!;
    const count = Math.min(partitions, split.length);
    for (let partition = 0; partition < count; partition++) {
      checkActive();
      const conditioned = foodClasses.map((entries, axis) => axis === splitAxis
        ? split.slice(Math.floor(partition * split.length / count), Math.floor((partition + 1) * split.length / count))
        : entries);
      let prices = conditioned.map((entries) => {
        const first = entries[0]!;
        const last = entries.at(-1)!;
        return (last.original.q - first.original.q) / Math.max(1, last.max - first.min);
      });
      let bestPrices = prices;
      let bestUpper = Infinity;
      for (let iteration = 0; iteration < iterations; iteration++) {
        if ((iteration & 15) === 0) checkActive();
        const gradient = groups.map(() => 0);
        const order = coupledCandidates > 0 ? positivePriceOrder(prices) : undefined;
        const upper = rawSupport(domain, conditioned, prices, order, gradient);
        if (upper < bestUpper) {
          bestUpper = upper;
          bestPrices = prices;
        }
        const norm = gradient.reduce((sum, component) => sum + component * component, 0);
        if (upper < qMinimum || norm === 0) break;
        const step = (upper - qMinimum + priceMargin) * Math.max(0.125, 1 - iteration / iterations) / norm;
        prices = prices.map((price, axis) => Math.max(-MAX_PROPOSED_PRICE,
          Math.min(MAX_PROPOSED_PRICE, price - step * gradient[axis]!)));
      }
      const rounded = bestPrices.map(Math.round);
      if (!exactArithmetic(rounded)) return;
      const factorMaximums: number[] = [];
      const order = coupledCandidates > 0 ? positivePriceOrder(rounded) : undefined;
      const upper = rawSupport(domain, conditioned, rounded, order, undefined, factorMaximums);
      if (upper < qMinimum) continue;
      masks.foodMask[foodIndex] = 1;
      domain.forEach((slot, index) => retainChoices(slot, masks.slotMasks[index]!, rounded, upper, qMinimum, order));
      conditioned.forEach((entries, axis) => {
        for (const entry of entries) {
          if (upper - factorMaximums[axis]! + classSupport(entry, rounded[axis]!) >= qMinimum) {
            retained.add(entry.original);
          }
        }
      });
    }
  }
  checkActive();
  if (!masks.foodMask.some(Boolean) || masks.slotMasks.some((mask) => !mask.some(Boolean))) return;
  const slotMasks = preliminary.slotMasks.map((mask, slot) => {
    const result = new Uint8Array(mask.length);
    slotIndexes[slot]!.forEach((index, compact) => { result[index] = masks.slotMasks[slot]![compact]!; });
    return result;
  });
  return { masks: { slotMasks, foodMask: masks.foodMask }, possible: retained };
}

/**
 * For one fixed price vector and partition, Q is bounded above by the sum of
 * max(q - p*x) over factor groups plus max(p*x) over gear and food. Fixing
 * one class, gear candidate or food replaces its choice group's maximum with
 * the bound for that entry. Ring identity and correlations can only tighten
 * the resulting bound.
 */
function prepareSingleGcdBound(
  options: Options,
  prepared: PreparedModel,
  qMinimum: number,
  checkActive: () => void,
  includeSelections: boolean,
  variableGcd = false,
): BoundResult | undefined {
  checkActive();
  if (!Number.isSafeInteger(qMinimum)) return;
  const groups = preparePricedGroups(options, prepared, checkActive, variableGcd);
  if (groups === undefined) return;
  const attributeAxes = groups.flatMap((group, axis) => group.attribute === undefined ? [] : [axis]);
  const factorAttributes = new Set(attributeAxes.map(axis => groups[axis]!.attribute));
  if (factorAttributes.size !== attributeAxes.length ||
      (variableGcd && [...prepared.model.ranges.keys()].some(axis => !factorAttributes.has(axis)))) return;
  const candidateCount = prepared.model.fixedEquipmentAttributes.reduce((sum, slot) => sum + slot.length, 0);
  const classCount = groups.reduce((sum, group) => sum + group.classes.length, 0);
  const baseScanWork = (candidateCount + Math.max(1, options.foods.length)) * groups.length + classCount;
  if (candidateCount === 0 || baseScanWork > MAX_SUPPORT_WORK / MAX_PARTITIONS) return;
  const absoluteCoordinates = groups.map((group) =>
    BigInt(group.classes.reduce((upper, entry) => Math.max(upper, entry.max), 0)));
  const absoluteScore = groups.reduce((sum, group) => sum +
    BigInt(group.classes.reduce((upper, entry) => Math.max(upper, Math.abs(entry.original.q)), 0)), 0n);
  const equipment = equipmentBounds(options, prepared, groups, absoluteCoordinates, checkActive);
  if (equipment === undefined) return;
  const { slots, coupledCandidates } = equipment;
  const workPerScan = baseScanWork + coupledCandidates * groups.length;
  const foods = foodBounds(options, prepared, groups);
  if (foods === undefined) return;
  for (const axis of attributeAxes) {
    const maximumBonus = foods.reduce((maximum, food) => Math.max(maximum, food.max[axis]!), 0);
    absoluteCoordinates[axis] = absoluteCoordinates[axis]! + BigInt(maximumBonus);
  }
  const maximumSafeInteger = BigInt(Number.MAX_SAFE_INTEGER);
  const exactArithmetic = (prices: readonly number[]): boolean => {
    let magnitude = absoluteScore;
    for (const [axis, price] of prices.entries()) {
      if (!Number.isSafeInteger(price)) return false;
      magnitude += BigInt(Math.abs(price)) * absoluteCoordinates[axis]!;
    }
    // The box bounds all absolute terms, including the split fixed and
    // allocated terms and all conditional subtotals.
    return magnitude <= maximumSafeInteger;
  };

  const splitAxis = groups.findIndex(({ original }) => original.name === "crt");
  const splitClasses = groups[splitAxis]!.classes;
  const partitions = Math.min(MAX_PARTITIONS, Math.ceil(splitClasses.length / 24));
  const scansPerPass = attributeAxes.length * PRICE_STEPS.length;
  const partitionBudget = MAX_SUPPORT_WORK / partitions;
  const completeScans = includeSelections ? 3 : 2;
  if (completeScans * workPerScan > partitionBudget) return;
  const selectionMasks = includeSelections ? {
    slotMasks: slots.map((slot) => new Uint8Array(slot.length)),
    foodMask: new Uint8Array(options.foods.length),
  } : undefined;
  const useSample = (completeScans + MAX_PRICE_PASSES * (1 + scansPerPass)) * workPerScan > partitionBudget;
  const sample = useSample ? slots.map((slot) => {
    if (slot.length <= PRICE_SAMPLE_PER_SLOT) return slot;
    return Array.from({ length: PRICE_SAMPLE_PER_SLOT }, (_, index) =>
      slot[Math.floor(index * (slot.length - 1) / (PRICE_SAMPLE_PER_SLOT - 1))]!);
  }) : slots;
  const sampleWork = (sample.reduce((sum, slot) => sum + slot.length + MAX_PRICE_PASSES + 1, 0) + foods.length +
    (useSample ? coupledCandidates : 0)) * groups.length + classCount;
  const passWork = (useSample ? sampleWork : workPerScan) * (1 + scansPerPass) + (useSample ? workPerScan : 0);
  const passes = Math.min(MAX_PRICE_PASSES, Math.floor((partitionBudget - completeScans * workPerScan) / passWork));
  const possible = new Set<FactorClass>();
  for (let partition = 0; partition < partitions; partition++) {
    checkActive();
    const classes = groups.map((group, axis) => axis === splitAxis
      ? splitClasses.slice(Math.floor(partition * splitClasses.length / partitions),
        Math.floor((partition + 1) * splitClasses.length / partitions))
      : group.classes);
    const prices = classes.map((entries, axis) => {
      const first = entries[0]!;
      const last = entries.at(-1)!;
      const span = last.max - first.min;
      return groups[axis]!.attribute === undefined || span <= 0
        ? 0 : Math.round((last.original.q - first.original.q) / span);
    });
    const proposedSlots = useSample ? sample.map((slot) => [...slot]) : slots;
    const support = (
      selectedPrices: readonly number[],
      domain: readonly (readonly AttributeBounds[])[],
      factorMaximums?: number[],
      collectFullMaximizers = false,
    ): number => {
      let total = 0;
      const order = coupledCandidates > 0 ? positivePriceOrder(selectedPrices) : undefined;
      for (let slotIndex = 0; slotIndex < domain.length; slotIndex++) {
        let maximum = -Infinity;
        let maximizer: AttributeBounds | undefined;
        for (const candidate of domain[slotIndex]!) {
          const value = signedSupport(candidate, selectedPrices, order);
          if (value > maximum) {
            maximum = value;
            maximizer = candidate;
          }
        }
        if (collectFullMaximizers && maximizer !== undefined && !proposedSlots[slotIndex]!.includes(maximizer)) {
          proposedSlots[slotIndex]!.push(maximizer);
        }
        total += maximum;
      }
      let maximumFood = -Infinity;
      for (const food of foods) maximumFood = Math.max(maximumFood, signedSupport(food, selectedPrices));
      total += maximumFood;
      for (const [axis, entries] of classes.entries()) {
        let maximum = -Infinity;
        for (const entry of entries) maximum = Math.max(maximum, classSupport(entry, selectedPrices[axis]!));
        if (factorMaximums !== undefined) factorMaximums[axis] = maximum;
        total += maximum;
      }
      return total;
    };
    const nonzeroSlopes = prices.map(Math.abs).filter((price) => price > 0).sort((a, b) => a - b);
    const minimumStep = Math.max(1, (nonzeroSlopes[Math.floor(nonzeroSlopes.length / 2)] ?? 1) / 3);
    let bestPrices = [...prices];
    let bestFull = support(prices, slots, undefined, useSample);
    for (let pass = 0; pass < passes; pass++) {
      let best = support(prices, proposedSlots);
      for (const axis of attributeAxes) {
        checkActive();
        const initial = prices[axis]!;
        const width = Math.max(Math.abs(initial) * 0.3, minimumStep) / 2 ** pass;
        let selected = initial;
        for (const step of PRICE_STEPS) {
          const trial = Math.round(initial + width * step);
          if (!Number.isSafeInteger(trial)) continue;
          prices[axis] = trial;
          const upper = support(prices, proposedSlots);
          if (upper < best) {
            best = upper;
            selected = trial;
          }
        }
        prices[axis] = selected;
      }
      const full = useSample ? support(prices, slots, undefined, true) : best;
      if (full < bestFull) {
        bestFull = full;
        bestPrices = [...prices];
      }
    }

    // Price search only proposes a vector. Recompute its bound after certifying
    // exact integer arithmetic for every operation involving that vector.
    if (!exactArithmetic(bestPrices)) return;
    const factorMaximums: number[] = [];
    const upper = support(bestPrices, slots, factorMaximums);
    if (upper < qMinimum) continue;
    if (selectionMasks !== undefined) {
      const order = coupledCandidates > 0 ? positivePriceOrder(bestPrices) : undefined;
      for (const [index, candidates] of slots.entries()) {
        retainChoices(candidates, selectionMasks.slotMasks[index]!, bestPrices, upper, qMinimum, order);
      }
      if (selectionMasks.foodMask.length > 0) {
        retainChoices(foods, selectionMasks.foodMask, bestPrices, upper, qMinimum);
      }
    }
    for (const [axis, entries] of classes.entries()) {
      const other = upper - factorMaximums[axis]!;
      for (const entry of entries) {
        if (other + classSupport(entry, bestPrices[axis]!) >= qMinimum) possible.add(entry.original);
      }
    }
  }
  checkActive();
  const refined = selectionMasks === undefined ? undefined
    : refineFixedFoodSelections(groups, slots, foods, selectionMasks, possible, qMinimum, exactArithmetic, checkActive, variableGcd);
  const retained = refined?.possible ?? possible;
  const result = groups.map(({ original }) => ({
    ...original,
    classes: original.classes.filter((entry) => retained.has(entry)),
  }));
  if (result.some(({ classes }) => classes.length === 0)) return;
  return { groups: result, selectionMasks: refined?.masks ?? selectionMasks };
}

export function prepareSingleGcdSignatureBound(
  options: Options,
  prepared: PreparedModel,
  qMinimum: number,
  checkActive: () => void,
): FactorGroup[] | undefined {
  const groups = prepareSingleGcdBound(options, prepared, qMinimum, checkActive, false)?.groups;
  if (groups?.every(({ classes }, index) => classes.length === prepared.groups[index]!.classes.length)) return;
  return groups;
}

/** Retain every selection whose Q could reach the caller's certified cutoff. */
export function prepareSingleGcdIncumbentBound(
  options: Options,
  prepared: PreparedModel,
  qMinimum: number,
  checkActive: () => void,
  variableGcd = false,
): (SelectionMasks & { groups: FactorGroup[] }) | undefined {
  const bound = prepareSingleGcdBound(options, prepared, qMinimum, checkActive, true, variableGcd);
  if (bound?.selectionMasks === undefined) return;
  const masks = bound.selectionMasks;
  if (masks.slotMasks.some((slot) => !slot.some(Boolean)) ||
    (masks.foodMask.length > 0 && !masks.foodMask.some(Boolean))) return;
  return { ...masks, groups: bound.groups };
}

/** Price the entire mixed-GCD band, then restore the original factors for exact comparison. */
export function prepareMixedGcdSignatureBound(
  options: Options, prepared: ProductionModel, qMinimum: number, checkActive: () => void,
): FactorGroup[] | undefined {
  checkActive();
  const priceGroups = fixedWeaponPriceGroups(prepared, checkActive);
  const pricingView = priceGroups === undefined ? prepared : { ...prepared, groups: priceGroups };
  const bound = prepareSingleGcdIncumbentBound(options, pricingView, qMinimum, checkActive, true);
  if (bound === undefined) return;
  const retained = new Map(bound.groups.map(({ name, classes }) =>
    [name, new Set(classes.map(({ variable }) => variable))]));
  const groups = prepared.groups.map(group => {
    // The fixed-weapon pricing entry has no original counterpart. Its score
    // was added to each main class only for the integer pricing bound.
    if (priceGroups !== undefined && group.name === "weapon") return group;
    const variables = retained.get(group.name);
    return { ...group, classes: group.classes.filter(({ variable }) => variables?.has(variable)) };
  });
  checkActive();
  if (groups.some(({ classes }) => classes.length === 0) ||
      groups.every(({ classes }, index) => classes.length === prepared.groups[index]!.classes.length)) return;
  return groups;
}
