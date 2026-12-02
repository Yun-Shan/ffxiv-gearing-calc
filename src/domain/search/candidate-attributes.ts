import type { ExactMipOptions } from "./exact-mip/types.ts";
import type { EquipInfo } from "./types.ts";

export type CandidateVectorContext = {
  job: { options: ExactMipOptions };
  attributeIndexes: ReadonlyMap<number, number>;
  equipAttributes: WeakMap<EquipInfo, readonly number[]>;
};

export function buildRawAttributes(context: CandidateVectorContext, selection: readonly EquipInfo[]): number[] {
  const attributes = new Array<number>(context.job.options.attributeIds.length).fill(0);
  for (const equipment of selection) {
    let values = context.equipAttributes.get(equipment);
    if (values === undefined) {
      const next = new Array<number>(attributes.length).fill(0);
      const params = context.job.options.equipmentAttributeExtractor?.(equipment) ?? equipment.baseParams;
      for (const param of params) {
        const index = context.attributeIndexes.get(param.baseParamId);
        if (index !== undefined) next[index] += param.value;
      }
      for (const allocation of equipment.resistanceAllocation ?? []) {
        const index = context.attributeIndexes.get(allocation.baseParamId);
        if (index !== undefined) next[index] += allocation.value;
      }
      if (next.some((value) => !Number.isSafeInteger(value))) {
        throw new RangeError(`装备 ${equipment.itemId} 的属性不是安全整数`);
      }
      values = next;
      context.equipAttributes.set(equipment, values);
    }
    for (let index = 0; index < attributes.length; index++) attributes[index] += values[index]!;
  }
  return attributes;
}
