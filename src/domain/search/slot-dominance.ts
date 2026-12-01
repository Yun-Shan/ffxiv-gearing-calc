import { gameData } from "../data.ts";
import type { Stat } from "../types.ts";
import type { EquipInfo } from "./types.ts";
import type { LoadoutConstraints } from "./search-types.ts";
import { hasCanonicalEvaluatorCandidateUpperBound } from "./exact-mip-candidate-upper-bound.ts";
import { buildRawAttributes, type CandidateVectorContext } from "./candidate-attributes.ts";

type SlotDominanceContext = CandidateVectorContext & { constraints?: LoadoutConstraints };

export function speedMustRemainEqual(context: Pick<SlotDominanceContext, "job" | "constraints">): boolean {
  const constraints = context.constraints ?? {};
  return (context.job.options.damageCoefficientGroups?.length ?? 0) > 0 ||
    constraints.gcd !== undefined ||
    (constraints.gcdChoices?.length ?? 0) > 0 ||
    constraints.speedMax !== undefined;
}

export function pruneInnerSlots(
  context: SlotDominanceContext,
  preserveSlotIndexes: ReadonlySet<number> = new Set(),
  sourceSlots: readonly (readonly EquipInfo[])[] = context.job.options.slots,
  workBudget?: {
    maxDominanceChecks: number;
    maxDurationMs: number;
    dominanceAttributeIndexes?: ReadonlySet<number>;
  },
): readonly (readonly EquipInfo[])[] {
  const mustKeepSpeedEqual = speedMustRemainEqual(context);
  const speedIndex = context.job.options.speedAttributeId === undefined
    ? undefined
    : context.attributeIndexes.get(context.job.options.speedAttributeId);
  const ringSlotIndexes = new Map<0 | 1, number>();
  const uniqueByItemId = new Map<number, boolean>();
  let completeRingMetadata = true;
  sourceSlots.forEach((slot, slotIndex) => {
    const marked = slot.filter((equipment) => equipment.ringSlotIndex !== undefined);
    if (marked.length === 0) return;
    const ringSlotIndex = marked[0]!.ringSlotIndex;
    if ((ringSlotIndex !== 0 && ringSlotIndex !== 1) || marked.length !== slot.length ||
      marked.some((equipment) => equipment.ringSlotIndex !== ringSlotIndex) ||
      ringSlotIndexes.has(ringSlotIndex)) {
      completeRingMetadata = false;
      return;
    }
    ringSlotIndexes.set(ringSlotIndex, slotIndex);
    for (const equipment of marked) {
      if (!Number.isSafeInteger(equipment.itemId) || typeof equipment.isUnique !== "boolean") {
        completeRingMetadata = false;
        continue;
      }
      const known = uniqueByItemId.get(equipment.itemId);
      if (known !== undefined && known !== equipment.isUnique) completeRingMetadata = false;
      uniqueByItemId.set(equipment.itemId, equipment.isUnique);
    }
  });
  if (ringSlotIndexes.size !== 2) completeRingMetadata = false;

  const conflictGroupByItemId = new Map<number, string>();
  if (completeRingMetadata) {
    for (const ringSlotIndex of [0, 1] as const) {
      const slotIndex = ringSlotIndexes.get(ringSlotIndex)!;
      const oppositeSlot = sourceSlots[ringSlotIndexes.get(ringSlotIndex === 0 ? 1 : 0)!]!;
      const oppositeUniqueIds = new Set(oppositeSlot
        .filter((equipment) => equipment.isUnique === true)
        .map((equipment) => equipment.itemId));
      for (const equipment of sourceSlots[slotIndex]!) {
        if (equipment.isUnique === true && oppositeUniqueIds.has(equipment.itemId)) {
          conflictGroupByItemId.set(equipment.itemId, `conflict:${equipment.itemId}`);
        }
      }
    }
  }

  return sourceSlots.map((slot, slotIndex) => {
    if (preserveSlotIndexes.has(slotIndex)) return slot;
    // 零分配基础向量不能支配可调属性候选。
    // 若槽位中存在这类候选，则保留完整候选域。
    if (slot.some((equipment) => equipment.resistanceWeaponAdjust !== undefined)) return slot;
    if (slot.length < 2) return slot;
    const candidates = slot.map((equipment, inputOrder) => ({
      equipment,
      inputOrder,
      attributes: buildRawAttributes(context, [equipment]),
    }));
    const dominates = (left: readonly number[], right: readonly number[]) => {
      let strict = false;
      for (let index = 0; index < left.length; index++) {
        if (workBudget?.dominanceAttributeIndexes !== undefined &&
          !workBudget.dominanceAttributeIndexes.has(index)) continue;
        if (mustKeepSpeedEqual && index === speedIndex && left[index] !== right[index]) return false;
        if (left[index]! < right[index]!) return false;
        if (left[index]! > right[index]!) strict = true;
      }
      return strict || workBudget?.dominanceAttributeIndexes !== undefined ||
        left.every((value, index) => value === right[index]);
    };
    const budgetExceeded = Symbol("baseline Pareto budget exceeded");
    const startedAt = performance.now();
    let dominanceChecks = 0;
    const checkBudget = () => {
      if (workBudget === undefined) return;
      dominanceChecks++;
      if (dominanceChecks > workBudget.maxDominanceChecks ||
        ((dominanceChecks & 0x3ff) === 0 && performance.now() - startedAt > workBudget.maxDurationMs)) {
        throw budgetExceeded;
      }
    };
    const paretoFrontier = (domain: typeof candidates) => {
      const frontier: typeof candidates = [];
      const ordered = [...domain].sort((left, right) => {
        const leftSum = left.attributes.reduce((total, value) => total + value, 0);
        const rightSum = right.attributes.reduce((total, value) => total + value, 0);
        return rightSum - leftSum || left.inputOrder - right.inputOrder;
      });
      if (workBudget !== undefined && performance.now() - startedAt > workBudget.maxDurationMs) {
        throw budgetExceeded;
      }
      for (const candidate of ordered) {
        let isDominated = false;
        for (const kept of frontier) {
          checkBudget();
          if (dominates(kept.attributes, candidate.attributes)) {
            isDominated = true;
            break;
          }
        }
        if (isDominated) continue;
        for (let index = frontier.length - 1; index >= 0; index--) {
          checkBudget();
          if (dominates(candidate.attributes, frontier[index]!.attributes)) frontier.splice(index, 1);
        }
        frontier.push(candidate);
      }
      return frontier;
    };
    if (candidates.some(({ equipment }) => equipment.ringSlotIndex !== undefined)) {
      // 候选能否与另一槽位配对，只取决于与其唯一物品 ID 冲突的候选。
      // 没有冲突对象的候选共用一个前沿；存在冲突的 ID 则分别维护前沿。
      // 元数据缺失或相互矛盾时，退回按物品分别划分的方式。
      const groups = new Map<string, typeof candidates>();
      for (const candidate of candidates) {
        const groupKey = completeRingMetadata
          ? conflictGroupByItemId.get(candidate.equipment.itemId) ?? "no-conflicts"
          : `item:${candidate.equipment.itemId}`;
        const domain = groups.get(groupKey) ?? [];
        domain.push(candidate);
        groups.set(groupKey, domain);
      }
      try {
        return [...groups.values()]
          .flatMap(paretoFrontier)
          .sort((left, right) => left.inputOrder - right.inputOrder)
          .map(({ equipment }) => equipment);
      } catch (error) {
        if (error === budgetExceeded) return slot;
        throw error;
      }
    }
    try {
      return paretoFrontier(candidates).map(({ equipment }) => equipment);
    } catch (error) {
      if (error === budgetExceeded) return slot;
      throw error;
    }
  });
}

export function canonicalBaselineDamageAttributes(context: CandidateVectorContext): ReadonlySet<number> | undefined {
  if (!hasCanonicalEvaluatorCandidateUpperBound(context.job.options) ||
    context.job.options.equipmentAttributeExtractor !== undefined) return undefined;
  const schema = gameData.jobSchemas[context.job.options.job];
  if (schema?.mainStat === undefined) return undefined;
  const mainStat: Stat = schema.mainStat;
  const weaponStat: Stat = schema.mainStat === "INT" || schema.mainStat === "MND" ? "MDMG" : "PDMG";
  const speedStat: Stat = schema.stats.includes("SKS") ? "SKS" : "SPS";
  const relevantStats: readonly Stat[] = [mainStat, weaponStat, "DET", "TEN", "CRT", "DHT", speedStat];
  const result = new Set<number>();
  for (const stat of relevantStats) {
    const vectorIndex = context.job.options.statIndexes.get(stat);
    const attributeId = vectorIndex === undefined ? undefined : context.job.options.attributeIds[vectorIndex];
    const attributeIndex = attributeId === undefined ? undefined : context.attributeIndexes.get(attributeId);
    if (attributeIndex === undefined) return undefined;
    result.add(attributeIndex);
  }
  for (const attributeId of [
    context.job.options.speedAttributeId,
    context.job.options.toughnessAttributeId,
  ]) {
    if (attributeId === undefined) continue;
    const attributeIndex = context.attributeIndexes.get(attributeId);
    if (attributeIndex === undefined) return undefined;
    result.add(attributeIndex);
  }
  return result;
}
