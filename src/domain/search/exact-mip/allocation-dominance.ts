import type { EquipInfo } from "../types.ts";
import type { buildLinearAttributeModel } from "./attribute-model.ts";

type Model = NonNullable<ReturnType<typeof buildLinearAttributeModel>>;

/** Remove a choice only when another item in the same slot can reproduce every raw attribute vector. */
export function pruneCoveredAllocations(
  slots: readonly (readonly EquipInfo[])[], model: Model, masks: readonly Uint8Array[],
  witness: readonly EquipInfo[], checkActive: () => void,
): void {
  const adjustable = new Map<number, Map<number, { caps: number[]; budget: number }>>();
  for (const allocation of model.resistanceAllocationVariables) {
    const { slotIndex, candidateIndex, attributeIndex, maxValue, maxTotalStats } = allocation;
    if (!masks[slotIndex]![candidateIndex]) continue;
    let choices = adjustable.get(slotIndex);
    if (!choices) {
      choices = new Map();
      adjustable.set(slotIndex, choices);
    }
    let choice = choices.get(candidateIndex);
    if (!choice) {
      choice = { caps: Array<number>(model.rawMaximums.length).fill(0), budget: maxTotalStats };
      choices.set(candidateIndex, choice);
    }
    // Different allocation coordinates must correspond to different physical attributes.
    if (choice.caps[attributeIndex] !== 0) return;
    choice.caps[attributeIndex] = maxValue;
  }
  let work = 0;
  for (const [slotIndex, choices] of adjustable) {
    const slot = slots[slotIndex]!;
    if (slot.some(item => item.ringSlotIndex !== undefined || item.resistanceAllocation?.length)) continue;
    const fixed = model.fixedEquipmentAttributes[slotIndex]!;
    const mask = masks[slotIndex]!;
    for (const [strongIndex, strong] of choices) {
      checkActive();
      if (!mask[strongIndex]) continue;
      for (const [weakIndex, weakItem] of slot.entries()) {
        if (!mask[weakIndex] || strongIndex === weakIndex || weakItem === witness[slotIndex]) continue;
        work += strong.caps.length;
        if (work > 500_000) return;
        if ((weakIndex & 255) === 0) checkActive();
        const weak = choices.get(weakIndex);
        let offset = 0;
        let capacity = 0;
        let covered = true;
        for (const [axis, limit] of strong.caps.entries()) {
          const delta = fixed[weakIndex]![axis]! - fixed[strongIndex]![axis]!;
          const weakCap = weak?.caps[axis] ?? 0;
          if (!Number.isSafeInteger(delta) || delta < 0 || delta > limit - weakCap) {
            covered = false;
            break;
          }
          offset += delta;
          capacity += weakCap;
        }
        // Add the fixed-vector difference to any feasible weak allocation.
        // This preserves the complete vector, including constrained speed and tenacity.
        if (covered && Number.isSafeInteger(offset) && Number.isSafeInteger(capacity) &&
            offset <= strong.budget - Math.min(weak?.budget ?? 0, capacity)) mask[weakIndex] = 0;
      }
    }
  }
}
