import { addRows } from "../core/model-builder.ts";
import type { EquipInfo } from "../types.ts";
import type { buildLinearAttributeModel, ResistanceAllocationVariable } from "./attribute-model.ts";
import { supportingAttributePoint, type AttributeBounds } from "./single-gcd-signature-bound.ts";
import type { fixedFoodPriceDomain, fixedFoodPriceSupport } from "./single-gcd-signature-bound.ts";
import type { ExactMipOptions } from "./types.ts";

type Domain = NonNullable<ReturnType<typeof fixedFoodPriceDomain>>;
type Support = ReturnType<typeof fixedFoodPriceSupport> & { prices: readonly number[] };
type Model = Pick<NonNullable<ReturnType<typeof buildLinearAttributeModel>>,
  "resistanceAllocationVariables" | "rows" | "slotVariables">;
type Range = { min: number; max: number; cap: number };
export type SlotAllocationPriceBounds = ReadonlyMap<EquipInfo, ReadonlyMap<number, Range>>;
type AllocationTarget = {
  equipment: EquipInfo;
  choice: AttributeBounds;
  caps: number[];
  axis: number;
  attribute: number;
  range: Range;
};

const MAX_ALLOCATION_BOUND_WORK = 4_000_000;

function dot(prices: readonly number[], point: readonly number[]): number {
  return prices.reduce((value, price, axis) => value + price * point[axis]!, 0);
}

/** Collect bounds only for individually modeled axes of verified coupled choices. */
export function prepareAllocationPriceBounds(
  slots: ExactMipOptions["slots"], domain: Pick<Domain, "slots" | "groups">,
  variables: readonly ResistanceAllocationVariable[], partitionLimit: number, checkActive: () => void,
) {
  const targets = slots.map((): AllocationTarget[] => []);
  const axisByAttribute = new Map(domain.groups.map(({ attribute }, axis) => [attribute, axis]));
  const dimensions = domain.groups.length;
  // Reserve setup work for the full-domain slot maximizers, plus a worst-case
  // scan for every eligible column over all food/CRT partitions.
  let remainingWork = Math.floor(MAX_ALLOCATION_BOUND_WORK / partitionLimit) - slots.length * 8 * dimensions;
  let hasTargets = false;
  for (const [index, variable] of variables.entries()) {
    if ((index & 255) === 0) checkActive();
    const { slotIndex, candidateIndex, attributeIndex, maxValue } = variable;
    const axis = axisByAttribute.get(attributeIndex);
    const choice = domain.slots[slotIndex]?.[candidateIndex];
    const equipment = slots[slotIndex]?.[candidateIndex];
    if (axis === undefined || choice?.allocationTotal === undefined || !equipment || maxValue <= 0) continue;
    const caps = choice.max.map((maximum, coordinate) => maximum - choice.min[coordinate]!);
    // A projected axis can aggregate multiple columns. Its lower bound cannot
    // be applied to one member of that sum.
    if (caps[axis] !== maxValue) continue;
    const setupWork = 4 * dimensions;
    const workPerAmount = 4 * caps.filter(cap => cap > 0).length + 2;
    if (maxValue >= Math.floor((remainingWork - setupWork) / workPerAmount)) return;
    remainingWork -= setupWork + (maxValue + 1) * workPerAmount;
    targets[slotIndex]!.push({ equipment, choice, caps, axis, attribute: attributeIndex,
      range: { min: Infinity, max: -Infinity, cap: maxValue } });
    hasTargets = true;
  }
  if (!hasTargets) return;

  return {
    record({ prices, upper, order, slotMaximizers }: Support, qMinimum: number) {
      for (const [slotIndex, entries] of targets.entries()) {
        if (entries.length === 0) continue;
        checkActive();
        const maxPoint = supportingAttributePoint(slotMaximizers[slotIndex]!, prices, order);
        const otherSlotsAndFactors = upper - dot(prices, maxPoint);
        for (const { choice, caps, axis, range } of entries) {
          if (range.min === 0 && range.max === range.cap) continue;
          const fixedSupport = otherSlotsAndFactors + dot(prices, choice.min);
          const ranked = order.filter(other => other !== axis && caps[other]! > 0);
          // Fixing this axis leaves an integer budget with unit costs. Fill
          // the remaining positive-price axes in descending price order.
          for (let amount = 0; amount <= range.cap; amount++) {
            if ((amount & 255) === 0) checkActive();
            let support = fixedSupport + amount * prices[axis]!;
            let remaining = choice.allocationTotal! - amount;
            for (const other of ranked) {
              const used = Math.min(remaining, caps[other]!);
              support += used * prices[other]!;
              remaining -= used;
              if (remaining === 0) break;
            }
            if (support >= qMinimum) {
              range.min = Math.min(range.min, amount);
              range.max = Math.max(range.max, amount);
            }
          }
        }
      }
    },
    usefulRanges(): SlotAllocationPriceBounds[] | undefined {
      const result = targets.map((entries, slotIndex) => {
        const byEquipment = new Map<EquipInfo, Map<number, Range>>();
        for (const { equipment, attribute, range } of entries) {
          if (range.min > range.max || (range.min === 0 && range.max === range.cap)) continue;
          const byAttribute = byEquipment.get(equipment) ?? new Map<number, Range>();
          byAttribute.set(attribute, range);
          byEquipment.set(equipment, byAttribute);
        }
        if (byEquipment.size > 0) {
          const seen = new Set<EquipInfo>();
          for (const [index, equipment] of slots[slotIndex]!.entries()) {
            if ((index & 255) === 0) checkActive();
            if (!byEquipment.has(equipment)) continue;
            if (seen.has(equipment)) byEquipment.delete(equipment);
            seen.add(equipment);
          }
        }
        return byEquipment;
      });
      return result.some(slot => slot.size > 0) ? result : undefined;
    },
  };
}

export function bindAllocationPriceRows(slots: ExactMipOptions["slots"], ranges: readonly SlotAllocationPriceBounds[]) {
  // Bind surviving identities to the filtered slot arrays before rebuilding.
  const bySlot = new Map(slots.flatMap((slot, index) => {
    const bounds = ranges[index];
    return bounds?.size && slot.some(equipment => bounds.has(equipment)) ? [[slot, bounds] as const] : [];
  }));
  if (bySlot.size === 0) return;
  return (model: Model, checkActive: () => void) => {
    for (const [index, allocation] of model.resistanceAllocationVariables.entries()) {
      if ((index & 255) === 0) checkActive();
      const { slotIndex, candidateIndex, attributeIndex, maxValue, variable } = allocation;
      const slot = slots[slotIndex];
      const equipment = slot?.[candidateIndex];
      const selected = model.slotVariables[slotIndex]?.[candidateIndex];
      if (!slot || !equipment || selected === undefined) continue;
      const range = bySlot.get(slot)?.get(equipment)?.get(attributeIndex);
      if (!range || range.cap !== maxValue) continue;
      if (range.min > 0) addRows(model.rows, `${variable}_price_min`, [[variable, 1], [selected, -range.min]], ">=", 0);
      if (range.max < maxValue) addRows(model.rows, `${variable}_price_max`, [[variable, 1], [selected, -range.max]], "<=", 0);
    }
  };
}
