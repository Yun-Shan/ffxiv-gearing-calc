import { throwIfCancelled } from "../cancellation.ts";
import { strategyEnabled } from "../strategies.ts";
import type { EquipInfo, FoodInfo } from "../types.ts";
import type { buildLinearAttributeModel } from "./attribute-model.ts";
import { applyFoodParameter } from "./attributes.ts";
import { projectMaximumTenacitySpeedDomain } from "./maximum-tenacity-speed-domain.ts";
import type { ExactMipOptions } from "./types.ts";

const MAX_WORK = 2_000_000;
const MIN_SPEED_PROJECTION_CANDIDATES = 512;

/**
 * Retain every food and equipment candidate whose slotwise relaxation can
 * still attain a verified feasible tenacity floor.
 */
export function projectMaximumTenacityDomain(
  options: ExactMipOptions,
  model: NonNullable<ReturnType<typeof buildLinearAttributeModel>>,
  verifiedMinimum: number,
  checkActive: () => void = () => throwIfCancelled(options.isCancelled),
): { slots: ExactMipOptions["slots"]; foods: ExactMipOptions["foods"] } | undefined {
  const toughnessId = options.toughnessAttributeId;
  const axis = toughnessId === undefined ? undefined : model.idToIndex.get(toughnessId);
  if (axis === undefined || !Number.isSafeInteger(verifiedMinimum) || verifiedMinimum < 0 ||
      model.equipmentAttributes.length !== options.slots.length) return undefined;
  const rawMaximum = model.rawMaximums[axis];
  if (!Number.isSafeInteger(rawMaximum) || rawMaximum! < 0) return undefined;

  let work = 0;
  const upperWithFood = (raw: number, food: FoodInfo | undefined): number => {
    const parameter = food?.baseParams.find(({ baseParamId }) => baseParamId === toughnessId);
    return parameter === undefined ? raw : applyFoodParameter(raw, parameter);
  };
  checkActive();
  const foods: FoodInfo[] = [];
  for (const [foodIndex, food] of options.foods.entries()) {
    if ((foodIndex & 255) === 0) checkActive();
    if (++work > MAX_WORK) return undefined;
    if (upperWithFood(rawMaximum!, food) >= verifiedMinimum) foods.push(food);
  }
  if ((options.foods.length === 0 && rawMaximum! < verifiedMinimum) ||
      (options.foods.length > 0 && foods.length === 0)) return undefined;
  const foodDomain: readonly (FoodInfo | undefined)[] = options.foods.length === 0 ? [undefined] : foods;
  const slots: (readonly EquipInfo[])[] = [];
  for (const [slotIndex, slot] of options.slots.entries()) {
    checkActive();
    const attributes = model.equipmentAttributes[slotIndex];
    if (attributes === undefined || attributes.length !== slot.length || slot.length === 0) return undefined;
    let slotMaximum = 0;
    for (const [candidateIndex, values] of attributes.entries()) {
      if ((candidateIndex & 255) === 0) checkActive();
      if (++work > MAX_WORK) return undefined;
      const value = values[axis];
      if (!Number.isSafeInteger(value)) return undefined;
      slotMaximum = Math.max(slotMaximum, value!);
    }
    const remaining: EquipInfo[] = [];
    for (const [candidateIndex, candidate] of slot.entries()) {
      if ((candidateIndex & 255) === 0) checkActive();
      const upper = rawMaximum! - slotMaximum + attributes[candidateIndex]![axis]!;
      if (!Number.isSafeInteger(upper) || upper < 0) return undefined;
      for (const food of foodDomain) {
        if (++work > MAX_WORK) return undefined;
        if (upperWithFood(upper, food) >= verifiedMinimum) {
          remaining.push(candidate);
          break;
        }
      }
    }
    if (remaining.length === 0) return undefined;
    slots.push(remaining);
  }
  checkActive();
  const originalCount = options.slots.reduce((sum, slot) => sum + slot.length, 0);
  const retainedCount = slots.reduce((sum, slot) => sum + slot.length, 0);
  const trySpeed = originalCount >= MIN_SPEED_PROJECTION_CANDIDATES && retainedCount * 2 > originalCount &&
    (options.foods.length < 2 || foods.length * 2 > options.foods.length);
  if (strategyEnabled(options.strategies, "singleJobCandidateProjection", trySpeed)) {
    const projected = projectMaximumTenacitySpeedDomain(options, model, verifiedMinimum, checkActive);
    if (projected) return projected;
  }
  return { slots, foods };
}
