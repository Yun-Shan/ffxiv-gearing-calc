import type { FoodInfo } from "../types.ts";
import type { buildLinearAttributeModel } from "./attribute-model.ts";
import { applyFoodParameter } from "./attributes.ts";
import { variableGcdSpeedRanges } from "./single-gcd-speed-ranges.ts";
import type { ExactMipOptions } from "./types.ts";

type Model = NonNullable<ReturnType<typeof buildLinearAttributeModel>>;
type FoodParameter = FoodInfo["baseParams"][number];
type CandidateBounds = { tenacity: number; speedMin: number; speedMax: number };

const TENACITY_PRICE = 512;
const MAX_SPEED_PRICE = 8 * TENACITY_PRICE;
const MAX_BRANCHES = 64;
const MAX_WORK = 8_000_000;

function firstRawAtLeast(
  target: number, rawMin: number, rawMax: number, parameter: FoodParameter | undefined,
): number {
  if (!parameter) return Math.min(rawMax + 1, Math.max(rawMin, target));
  let low = rawMin;
  let high = rawMax + 1;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if (applyFoodParameter(middle, parameter) >= target) high = middle;
    else low = middle + 1;
  }
  return low;
}

function support(bounds: CandidateBounds, price: number): number {
  return TENACITY_PRICE * bounds.tenacity + price * (price >= 0 ? bounds.speedMax : bounds.speedMin);
}

/**
 * At fixed food and raw speed L <= s <= U, a solution at the verified
 * tenacity floor needs k*t + p*s >= k*rawTenacityFloor + p*(p >= 0 ? L : U).
 * Slotwise boxes relax allocation budgets and ring compatibility. Only
 * strict violations in every food and speed interval remove a candidate.
 */
export function projectMaximumTenacitySpeedDomain(
  options: ExactMipOptions, model: Model, verifiedMinimum: number, checkActive: () => void,
  maxWork = MAX_WORK,
): Pick<ExactMipOptions, "slots" | "foods"> | undefined {
  const { speedAttributeId, toughnessAttributeId } = options;
  if (speedAttributeId === undefined || toughnessAttributeId === undefined ||
      !Number.isSafeInteger(verifiedMinimum) || verifiedMinimum < 0) return undefined;
  const speedAxis = model.idToIndex.get(speedAttributeId);
  const tenacityAxis = model.idToIndex.get(toughnessAttributeId);
  if (speedAxis === undefined || tenacityAxis === undefined || speedAxis === tenacityAxis ||
      (!model.ranges.has(speedAxis) && model.gcdChoiceRanges.length === 0)) return undefined;
  const ranges = variableGcdSpeedRanges(options, model, speedAxis, checkActive);
  const foodDomain: readonly (FoodInfo | undefined)[] = options.foods.length ? options.foods : [undefined];
  if (!ranges?.length || ranges.length * foodDomain.length > MAX_BRANCHES) return undefined;

  const rawSpeedMin = model.rawMinimums[speedAxis]!;
  const rawSpeedMax = model.rawMaximums[speedAxis]!;
  const rawTenacityMin = model.rawMinimums[tenacityAxis]!;
  const rawTenacityMax = model.rawMaximums[tenacityAxis]!;
  if ([rawSpeedMin, rawSpeedMax, rawTenacityMin, rawTenacityMax].some(value => !Number.isSafeInteger(value) || value < 0) ||
      rawSpeedMin > rawSpeedMax || rawTenacityMin > rawTenacityMax ||
      TENACITY_PRICE * rawTenacityMax + MAX_SPEED_PRICE * rawSpeedMax > Number.MAX_SAFE_INTEGER / 4) return undefined;

  const count = options.slots.reduce((sum, slot) => sum + slot.length, 0);
  let remainingWork = maxWork - count;
  if (!Number.isSafeInteger(maxWork) || remainingWork < 0 || options.slots.length === 0 ||
      model.equipmentAttributes.length !== options.slots.length ||
      model.fixedEquipmentAttributes.length !== options.slots.length) return undefined;
  const slots: CandidateBounds[][] = [];
  let tenacityUpper = 0;
  let speedUpper = 0;
  for (const [slotIndex, slot] of options.slots.entries()) {
    checkActive();
    const upper = model.equipmentAttributes[slotIndex];
    const fixed = model.fixedEquipmentAttributes[slotIndex];
    if (slot.length === 0 || upper?.length !== slot.length || fixed?.length !== slot.length) return undefined;
    const bounds: CandidateBounds[] = [];
    let slotTenacity = 0;
    let slotSpeed = 0;
    for (const [index, vector] of upper.entries()) {
      if ((index & 255) === 0) checkActive();
      const tenacity = vector[tenacityAxis]!;
      const speedMin = fixed[index]![speedAxis]!;
      const speedMax = vector[speedAxis]!;
      if ([tenacity, speedMin, speedMax].some(value => !Number.isSafeInteger(value) || value < 0) ||
          speedMin > speedMax) return undefined;
      slotTenacity = Math.max(slotTenacity, tenacity);
      slotSpeed = Math.max(slotSpeed, speedMax);
      bounds.push({ tenacity, speedMin, speedMax });
    }
    tenacityUpper += slotTenacity;
    speedUpper += slotSpeed;
    if (tenacityUpper > rawTenacityMax || speedUpper > rawSpeedMax) return undefined;
    slots.push(bounds);
  }

  const masks = slots.map(slot => new Uint8Array(slot.length));
  const profiles = new Map<number, { total: number; maxima: number[] }>();
  const profile = (price: number) => {
    const cached = profiles.get(price);
    if (cached !== undefined) return cached;
    if (count > remainingWork) return undefined;
    remainingWork -= count;
    const maxima = slots.map(slot => {
      checkActive();
      let maximum = -Infinity;
      for (let index = 0; index < slot.length; index++) {
        if ((index & 2047) === 0) checkActive();
        maximum = Math.max(maximum, support(slot[index]!, price));
      }
      return maximum;
    });
    const total = maxima.reduce((sum, value) => sum + value, 0);
    const result = { total, maxima };
    profiles.set(price, result);
    return result;
  };
  const zero = profile(0);
  if (!zero) return undefined;
  const foods: FoodInfo[] = [];
  for (const [foodIndex, food] of foodDomain.entries()) {
    checkActive();
    const speedParameter = food?.baseParams.find(parameter => parameter.baseParamId === speedAttributeId);
    const tenacityParameter = food?.baseParams.find(parameter => parameter.baseParamId === toughnessAttributeId);
    const rawFloor = firstRawAtLeast(verifiedMinimum, rawTenacityMin, rawTenacityMax, tenacityParameter);
    const threshold = TENACITY_PRICE * rawFloor;
    if (rawFloor > rawTenacityMax || zero.total < threshold) continue;
    const rawSpeeds = model.speedFoodProjection?.rawSpeedsByFood[foodIndex];
    if (rawSpeeds?.length === 0) continue;

    let retained = false;
    for (const range of ranges) {
      const lowSpeed = Math.max(rawSpeeds?.[0] ?? rawSpeedMin,
        firstRawAtLeast(range.min, rawSpeedMin, rawSpeedMax, speedParameter));
      const highSpeed = Math.min(rawSpeeds?.at(-1) ?? rawSpeedMax, range.max === Number.MAX_SAFE_INTEGER
        ? rawSpeedMax : firstRawAtLeast(range.max + 1, rawSpeedMin, rawSpeedMax, speedParameter) - 1);
      if (lowSpeed > highSpeed) continue;

      const offset = (price: number) => price * (price >= 0 ? lowSpeed : highSpeed);
      // The total support minus the endpoint cost is convex in the integer price.
      let low = -MAX_SPEED_PRICE;
      let high = MAX_SPEED_PRICE;
      while (low < high) {
        const middle = low + Math.floor((high - low) / 2);
        const left = profile(middle);
        const right = profile(middle + 1);
        if (!left || !right) return undefined;
        if (left.total - offset(middle) <= right.total - offset(middle + 1)) high = middle;
        else low = middle + 1;
      }
      const priced = profile(low);
      if (!priced) return undefined;
      const required = threshold + offset(low);
      if (priced.total < required) continue;
      if (count > remainingWork) return undefined;
      remainingWork -= count;
      retained = true;
      for (const [slotIndex, slot] of slots.entries()) {
        checkActive();
        const zeroOther = zero.total - zero.maxima[slotIndex]!;
        const pricedOther = priced.total - priced.maxima[slotIndex]!;
        const mask = masks[slotIndex]!;
        for (let index = 0; index < slot.length; index++) {
          if ((index & 2047) === 0) checkActive();
          const bounds = slot[index]!;
          if (zeroOther + support(bounds, 0) >= threshold &&
              pricedOther + support(bounds, low) >= required) mask[index] = 1;
        }
      }
    }
    if (retained && food) foods.push(food);
  }
  checkActive();
  const projectedSlots = options.slots.map((slot, index) => slot.filter((_, candidate) => masks[index]![candidate] === 1));
  if (projectedSlots.some(slot => slot.length === 0) || (options.foods.length > 0 && foods.length === 0)) return undefined;
  return { slots: projectedSlots, foods };
}
