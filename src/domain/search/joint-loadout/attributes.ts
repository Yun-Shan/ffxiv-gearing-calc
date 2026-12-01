import type { EquipInfo, FoodInfo } from "../types.ts";
import type { JobContext } from "./types.ts";

import { buildRawAttributes } from "../candidate-attributes.ts";

export { buildRawAttributes } from "../candidate-attributes.ts";

export function applyFood(attributes: readonly number[], food: FoodInfo | undefined, indexes: ReadonlyMap<number, number>): number[] {
  const final = [...attributes];
  if (food === undefined) return final;
  for (const param of food.baseParams) {
    const index = indexes.get(param.baseParamId);
    if (index === undefined) continue;
    final[index] = attributes[index]! + Math.min(
      param.maxValue,
      Math.trunc((attributes[index]! + (param.baseValue ?? 0)) * (param.multiplier - 1) + 1e-7),
    );
  }
  return final;
}

function rawAttributeUpperBound(context: JobContext, equipment: EquipInfo): number[] {
  const attributes = buildRawAttributes(context, [equipment]);
  const adjustment = equipment.resistanceWeaponAdjust;
  if (adjustment === undefined) return attributes;
  for (const stat of adjustment.stats) {
    const vectorIndex = context.job.options.statIndexes.get(stat);
    const attributeId = vectorIndex === undefined
      ? undefined
      : context.job.options.attributeIds[vectorIndex];
    const attribute = attributeId === undefined
      ? undefined
      : context.attributeIndexes.get(attributeId);
    if (attribute === undefined) continue;
    const maxValue = Math.min(
      adjustment.maxTotalStats,
      adjustment.maxEachStat,
      adjustment.statMaximums?.[stat] ?? adjustment.maxEachStat,
    );
    attributes[attribute] += maxValue;
  }
  return attributes;
}

export function rawAttributeMaximums(context: JobContext, checkBudget: () => void): number[] {
  const maximums = new Array<number>(context.job.options.attributeIds.length).fill(0);
  for (const slot of context.job.options.slots) {
    checkBudget();
    for (let attribute = 0; attribute < maximums.length; attribute++) {
      const maximum = Math.max(0, ...slot.map((equipment) =>
        rawAttributeUpperBound(context, equipment)[attribute]!));
      maximums[attribute] += maximum;
    }
  }
  return maximums;
}
