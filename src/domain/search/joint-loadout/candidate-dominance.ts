import type { EquipInfo, SharedSlotProjection } from "../types.ts";
import { hasCanonicalEvaluatorCandidateUpperBound } from "../exact-mip-candidate-upper-bound.ts";
import { paretoRingCandidates } from "../candidate-pareto.ts";
import type { CommonChoice, JobContext } from "./types.ts";
import { buildRawAttributes } from "../candidate-attributes.ts";
import { speedMustRemainEqual } from "../slot-dominance.ts";
import { commonSlotIdentity } from "./shared-equipment.ts";

export { canonicalBaselineDamageAttributes, pruneInnerSlots, speedMustRemainEqual } from "../slot-dominance.ts";

export function dedupeEquivalentBaselineRingCandidates(
  context: JobContext,
  sourceSlots: readonly (readonly EquipInfo[])[],
): readonly (readonly EquipInfo[])[] {
  if (context.job.options.equipmentAttributeExtractor !== undefined ||
    !hasCanonicalEvaluatorCandidateUpperBound(context.job.options)) return sourceSlots;
  const ringSlotIndexes = new Map<0 | 1, number>();
  for (let slotIndex = 0; slotIndex < sourceSlots.length; slotIndex++) {
    const slot = sourceSlots[slotIndex]!;
    const marked = slot.filter((equipment) => equipment.ringSlotIndex !== undefined);
    if (marked.length === 0) continue;
    const ringSlotIndex = marked[0]!.ringSlotIndex;
    if ((ringSlotIndex !== 0 && ringSlotIndex !== 1) || marked.length !== slot.length ||
      marked.some((equipment) => equipment.ringSlotIndex !== ringSlotIndex) ||
      ringSlotIndexes.has(ringSlotIndex) || marked.some((equipment) =>
        !Number.isSafeInteger(equipment.itemId) || typeof equipment.isUnique !== "boolean")) return sourceSlots;
    ringSlotIndexes.set(ringSlotIndex, slotIndex);
  }
  if (ringSlotIndexes.size !== 2) return sourceSlots;

  const reduced = [...sourceSlots];
  for (const ringSlotIndex of [0, 1] as const) {
    const slotIndex = ringSlotIndexes.get(ringSlotIndex)!;
    const firstByEquivalentValue = new Map<string, EquipInfo>();
    for (const equipment of sourceSlots[slotIndex]!) {
      const attributes = buildRawAttributes(context, [equipment]);
      const conflictClass = equipment.isUnique === true ? `unique:${equipment.itemId}` : "repeatable";
      const key = JSON.stringify([
        conflictClass,
        attributes,
        equipment.PDMG,
        equipment.MDMG,
        equipment.DLY,
      ]);
      if (!firstByEquivalentValue.has(key)) firstByEquivalentValue.set(key, equipment);
    }
    reduced[slotIndex] = [...firstByEquivalentValue.values()];
  }
  return reduced;
}

function commonChoiceMetrics(
  choice: CommonChoice,
  contexts: readonly JobContext[],
): readonly (readonly number[])[] {
  return contexts.map((context) => {
    const equipment = choice.equipments.get(context.job.id)!;
    return [...buildRawAttributes(context, [equipment]), equipment.PDMG, equipment.MDMG];
  });
}

export function pruneCommonChoices(
  slotName: string,
  choices: readonly CommonChoice[],
  contexts: readonly JobContext[],
  projections: ReadonlyMap<string, SharedSlotProjection>,
  checkBudget: () => void,
): CommonChoice[] {
  // 投影戒指的合法配对取决于其实体身份和完整戒指对的另一半。
  // 因此，仅按属性判断支配或等价可能会删掉唯一合法的联合唯一装备配对。
  if (projections.has(slotName) || choices.length < 2 ||
    choices.some((choice) => [...choice.equipments.values()].some((equipment) =>
      equipment.resistanceWeaponAdjust !== undefined))) return [...choices];
  const metrics = choices.map((choice) => commonChoiceMetrics(choice, contexts));
  const baselineMatches = choices.map((choice) => contexts.reduce((count, context) => {
    return count + Number(choice.key === commonSlotIdentity(
      context, context.optimum.selection, slotName, projections,
    ));
  }, 0));
  const dominates = (leftIndex: number, rightIndex: number): boolean => {
    let strict = false;
    for (let jobIndex = 0; jobIndex < contexts.length; jobIndex++) {
      const context = contexts[jobIndex]!;
      const left = metrics[leftIndex]![jobIndex]!;
      const right = metrics[rightIndex]![jobIndex]!;
      const speedIndex = context.job.options.speedAttributeId === undefined
        ? undefined
        : context.attributeIndexes.get(context.job.options.speedAttributeId);
      for (let attribute = 0; attribute < left.length; attribute++) {
        if (speedMustRemainEqual(context) && attribute === speedIndex && left[attribute] !== right[attribute]) {
          return false;
        }
        if (left[attribute]! < right[attribute]!) return false;
        if (left[attribute]! > right[attribute]!) strict = true;
      }
    }
    return strict;
  };
  const keep = choices.map((_, candidateIndex) => {
    if ((candidateIndex & 15) === 0) checkBudget();
    for (let otherIndex = 0; otherIndex < choices.length; otherIndex++) {
      if (candidateIndex === otherIndex) continue;
      if (dominates(otherIndex, candidateIndex)) return false;
      const equalMetrics = metrics[otherIndex]!.every((values, jobIndex) =>
        values.every((value, attribute) => value === metrics[candidateIndex]![jobIndex]![attribute]));
      if (
        equalMetrics &&
        (baselineMatches[otherIndex]! > baselineMatches[candidateIndex]! ||
          (baselineMatches[otherIndex] === baselineMatches[candidateIndex] && otherIndex < candidateIndex))
      ) return false;
    }
    return true;
  });
  return choices.filter((_, index) => keep[index]);
}

export function pruneCommonRingChoices(
  choices: readonly CommonChoice[],
  oppositeChoices: readonly CommonChoice[],
  contexts: readonly JobContext[],
  checkBudget: () => void,
): CommonChoice[] {
  if (choices.length < 2 || oppositeChoices.length === 0) return [...choices];
  const metadataFor = (choice: CommonChoice) => {
    let itemId: number | undefined;
    let isUnique: boolean | undefined;
    for (const context of contexts) {
      const equipment = choice.equipments.get(context.job.id);
      if (equipment === undefined || !Number.isSafeInteger(equipment.itemId) ||
        typeof equipment.isUnique !== "boolean") return undefined;
      if (itemId !== undefined && itemId !== equipment.itemId) return undefined;
      if (isUnique !== undefined && isUnique !== equipment.isUnique) return undefined;
      itemId = equipment.itemId;
      isUnique = equipment.isUnique;
    }
    return itemId === undefined || isUnique === undefined
      ? undefined
      : { itemId, isUnique };
  };
  const choiceMetadata = choices.map(metadataFor);
  const oppositeMetadata = oppositeChoices.map(metadataFor);
  if (choiceMetadata.some((metadata) => metadata === undefined) ||
    oppositeMetadata.some((metadata) => metadata === undefined)) return [...choices];

  const uniqueByItemId = new Map<number, boolean>();
  for (const metadata of [...choiceMetadata, ...oppositeMetadata]) {
    if (metadata === undefined) return [...choices];
    const previous = uniqueByItemId.get(metadata.itemId);
    if (previous !== undefined && previous !== metadata.isUnique) return [...choices];
    uniqueByItemId.set(metadata.itemId, metadata.isUnique);
  }

  const equalCoordinates: number[] = [];
  let coordinateOffset = 0;
  for (const context of contexts) {
    const width = context.attributeIndexes.size + 2;
    if (speedMustRemainEqual(context)) {
      const speedCoordinate = context.attributeIndexes.get(context.job.options.speedAttributeId!);
      if (speedCoordinate === undefined || speedCoordinate >= context.attributeIndexes.size) {
        return [...choices];
      }
      equalCoordinates.push(coordinateOffset + speedCoordinate);
    }
    coordinateOffset += width;
  }

  const toParetoCandidates = (values: readonly CommonChoice[], metadata: readonly ({
    itemId: number;
    isUnique: boolean;
  } | undefined)[]) => values.map((choice, order) => {
    if ((order & 15) === 0) checkBudget();
    const attributes = commonChoiceMetrics(choice, contexts).flat();
    return {
      value: choice,
      itemId: metadata[order]!.itemId,
      isUnique: metadata[order]!.isUnique,
      attributes,
      order,
    };
  });

  const candidates = toParetoCandidates(choices, choiceMetadata);
  const oppositeCandidates = toParetoCandidates(oppositeChoices, oppositeMetadata);
  if ([...candidates, ...oppositeCandidates].some(({ attributes }) =>
    attributes.some((value) => !Number.isSafeInteger(value) || value < 0))) return [...choices];
  return paretoRingCandidates(candidates, oppositeCandidates, equalCoordinates)
    .map(({ value }) => value);
}
