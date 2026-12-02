import { createDamageGcdVectorEvaluator, equippedSpeedRangeForGcd, equippedToughnessForMitigationPercent } from "./equipped-effects.ts";
import { findBestLoadoutExactMip } from "./loadout-finder-exact-mip.ts";
import type { ExactMipOptions } from "./loadout-finder-exact-mip.ts";
import type { HighsCallbackTrace, LinearMipProgress } from "./linear-mip.ts";
import type {
  SerializedBaselineOptions,
  SerializedBaselineResult,
} from "./parallel-baseline-executor.ts";
import { snapshotDamageCoefficientGroups, snapshotDamageCoefficients } from "../damage-coefficients.ts";
import type { EquipInfo, FoodInfo, ParamInfo } from "./types.ts";
import { markCanonicalEvaluatorCandidateUpperBound } from "./exact-mip-candidate-upper-bound.ts";
import { assertUniqueFoodAttributes } from "./food-parameters.ts";

export type BaselineWorkerCallbacks = {
  onProgress?: (message: string) => void;
  onSolverProgress?: (progress: LinearMipProgress) => void;
  onSolverCallback?: (trace: HighsCallbackTrace) => void;
};

// 分配结果会浅拷贝候选。私有索引随拷贝保留，能够区分同槽物理身份完全相同的候选。
const sourceCandidateIndex = Symbol("baselineCandidateIndex");
type DecodedEquipment = EquipInfo & { [sourceCandidateIndex]?: number };

function assertOffsets(
  offsets: Uint32Array,
  entryCount: number,
  valueCount: number,
  label: string,
): void {
  if (offsets.length !== entryCount + 1 || offsets[0] !== 0 || offsets[offsets.length - 1] !== valueCount) {
    throw new Error(`基线工作线程的${label}索引列无效`);
  }
  for (let index = 1; index < offsets.length; index++) {
    if (offsets[index]! < offsets[index - 1]!) {
      throw new Error(`基线工作线程的${label}索引列无效`);
    }
  }
}

function decodeEquipmentColumns(
  columns: SerializedBaselineOptions["slots"],
): DecodedEquipment[][] {
  const candidateCount = columns.itemIds.length;
  const parameterCount = columns.parameterIds.length;
  if (columns.itemLevels.length !== candidateCount ||
    columns.parameterValues.length !== parameterCount ||
    columns.ringSlotKinds.length !== candidateCount ||
    columns.ringSlotIndexes.length !== candidateCount ||
    columns.uniqueKinds.length !== candidateCount) {
    throw new Error("基线工作线程的装备数值列长度不匹配");
  }
  assertOffsets(columns.slotOffsets, columns.slotOffsets.length - 1, candidateCount, "槽位");
  assertOffsets(columns.parameterOffsets, candidateCount, parameterCount, "装备属性");

  const candidates: DecodedEquipment[] = new Array(candidateCount);
  for (let candidateIndex = 0; candidateIndex < candidateCount; candidateIndex++) {
    const baseParams: ParamInfo[] = [];
    for (let parameterIndex = columns.parameterOffsets[candidateIndex]!;
      parameterIndex < columns.parameterOffsets[candidateIndex + 1]!;
      parameterIndex++) {
      baseParams.push({
        baseParamId: columns.parameterIds[parameterIndex]!,
        value: columns.parameterValues[parameterIndex]!,
      });
    }
    const equipment: EquipInfo = {
      itemId: columns.itemIds[candidateIndex]!,
      itemLevel: columns.itemLevels[candidateIndex]!,
      key: "",
      baseParams,
      PDMG: 0,
      MDMG: 0,
      DLY: 0,
    };
    const ringSlotKind = columns.ringSlotKinds[candidateIndex]!;
    if (ringSlotKind === 1) equipment.ringSlotIndex = columns.ringSlotIndexes[candidateIndex]! as 0 | 1;
    else if (ringSlotKind !== 0) equipment.ringSlotIndex = null as unknown as 0 | 1;
    const uniqueKind = columns.uniqueKinds[candidateIndex]!;
    if (uniqueKind === 1) equipment.isUnique = false;
    else if (uniqueKind === 2) equipment.isUnique = true;
    else if (uniqueKind !== 0) equipment.isUnique = null as unknown as boolean;
    candidates[candidateIndex] = equipment;
  }
  for (const { candidateIndex, resistanceWeaponAdjust, resistanceAllocation } of columns.resistanceCandidates ?? []) {
    const candidate = Number.isSafeInteger(candidateIndex) && candidateIndex >= 0 ? candidates[candidateIndex] : undefined;
    if (candidate === undefined || candidate[sourceCandidateIndex] !== undefined) {
      throw new Error(`基线工作线程的义军武器候选索引无效：${candidateIndex}`);
    }
    candidate[sourceCandidateIndex] = candidateIndex;
    if (resistanceWeaponAdjust !== undefined) candidate.resistanceWeaponAdjust = resistanceWeaponAdjust;
    if (resistanceAllocation !== undefined) candidate.resistanceAllocation = resistanceAllocation;
  }

  const slots: DecodedEquipment[][] = [];
  for (let slotIndex = 0; slotIndex + 1 < columns.slotOffsets.length; slotIndex++) {
    slots.push(candidates.slice(columns.slotOffsets[slotIndex]!, columns.slotOffsets[slotIndex + 1]!));
  }
  return slots;
}

function decodeFoodColumns(columns: SerializedBaselineOptions["foods"]): FoodInfo[] {
  const parameterCount = columns.parameterIds.length;
  if (columns.baseValues.length !== parameterCount || columns.hasBaseValues.length !== parameterCount ||
    columns.multipliers.length !== parameterCount || columns.maxValues.length !== parameterCount) {
    throw new Error("基线工作线程的食物数值列长度不匹配");
  }
  const foodCount = columns.offsets.length - 1;
  assertOffsets(columns.offsets, foodCount, parameterCount, "食物");
  const foods: FoodInfo[] = [];
  for (let foodIndex = 0; foodIndex < foodCount; foodIndex++) {
    const baseParams = [];
    for (let parameterIndex = columns.offsets[foodIndex]!;
      parameterIndex < columns.offsets[foodIndex + 1]!;
      parameterIndex++) {
      baseParams.push({
        baseParamId: columns.parameterIds[parameterIndex]!,
        ...(columns.hasBaseValues[parameterIndex] === 1
          ? { baseValue: columns.baseValues[parameterIndex]! }
          : {}),
        multiplier: columns.multipliers[parameterIndex]!,
        maxValue: columns.maxValues[parameterIndex]!,
      });
    }
    const food = { itemId: 0, itemLevel: 0, key: "", baseParams };
    assertUniqueFoodAttributes(food, `基线工作线程食物候选 ${foodIndex}`);
    foods.push(food);
  }
  return foods;
}

export async function solveSerializedBaseline(
  request: SerializedBaselineOptions,
  callbacks: BaselineWorkerCallbacks,
): Promise<SerializedBaselineResult | undefined> {
  const statIndexes = new Map(request.statIndexes);
  const clanIndex = request.clanIndex;
  const damageCoefficients = snapshotDamageCoefficients(request.damageCoefficients);
  const damageCoefficientGroups = snapshotDamageCoefficientGroups(request.damageCoefficientGroups);
  const slots = decodeEquipmentColumns(request.slots);
  const foods = decodeFoodColumns(request.foods);
  const gcdSpeedRanges = request.gcdSpeedRanges == null ? undefined : new Map(request.gcdSpeedRanges);
  const toughnessMinimumContribution = request.toughnessMinimumContribution;
  const exactOptions: ExactMipOptions = {
    strategies: request.strategies,
    job: request.job,
    jobLevel: request.jobLevel,
    clanIndex,
    damageCoefficients,
    damageCoefficientGroups,
    damageFactorScale: request.damageFactorScale,
    attributeIds: request.attributeIds,
    statIndexes,
    slots,
    ...(request.materiaFamilyMetadata === undefined ? {} : { materiaFamilyMetadata: request.materiaFamilyMetadata }),
    foods,
    ...(request.constraints === undefined ? {} : { constraints: request.constraints }),
    ...(request.speedAttributeId === undefined ? {} : { speedAttributeId: request.speedAttributeId }),
    ...(request.toughnessAttributeId === undefined ? {} : { toughnessAttributeId: request.toughnessAttributeId }),
    gcdToSpeedRange: request.gcdSpeedRanges === null ? undefined : gcdSpeedRanges === undefined
      ? (gcd) => equippedSpeedRangeForGcd(request.job, request.jobLevel, gcd, clanIndex)
      : (gcd) => gcdSpeedRanges.get(gcd),
    toughnessPercentToMinimum: toughnessMinimumContribution !== undefined
      ? toughnessMinimumContribution === null ? undefined : () => toughnessMinimumContribution
      : request.toughnessAttributeId === undefined ? undefined : (percent) =>
        equippedToughnessForMitigationPercent(request.job, request.jobLevel, percent, clanIndex),
    evaluationFunction: createDamageGcdVectorEvaluator(
      request.job, request.jobLevel, statIndexes, undefined, clanIndex, damageCoefficients, damageCoefficientGroups,
    ),
    objective: request.objective,
    ...(request.candidateItemLevelRanges === undefined
      ? {}
      : { candidateItemLevelRanges: request.candidateItemLevelRanges }),
    ...(request.candidateResourceSupportProfile === undefined
      ? {}
      : { candidateResourceSupportProfile: request.candidateResourceSupportProfile }),
    ...(request.resourceBudgetCandidateProfile === undefined
      ? {}
      : { resourceBudgetCandidateProfile: request.resourceBudgetCandidateProfile }),
    ...(request.enableCanonicalEvaluatorCandidateUpperBound === true
      ? { enableCanonicalEvaluatorCandidateUpperBound: true as const }
      : {}),
    maxSearchMs: request.maxSearchMs,
    ...(callbacks.onProgress === undefined ? {} : { onProgress: callbacks.onProgress }),
    ...(callbacks.onSolverProgress === undefined ? {} : { onSolverProgress: callbacks.onSolverProgress }),
    ...(callbacks.onSolverCallback === undefined ? {} : { onSolverCallback: callbacks.onSolverCallback }),
  };
  if (request.enableCanonicalEvaluatorCandidateUpperBound === true) {
    markCanonicalEvaluatorCandidateUpperBound(exactOptions);
  }
  const result = await findBestLoadoutExactMip(exactOptions, request.independentBaseline === true);
  if (result === undefined) return undefined;
  const resistanceAllocations: NonNullable<SerializedBaselineResult["resistanceAllocations"]>[number][] = [];
  const selectionIndexes = result.selection.map((equipment, slotIndex) => {
    const slot = slots[slotIndex];
    const linearIndex = (equipment as DecodedEquipment)[sourceCandidateIndex];
    const offset = request.slots.slotOffsets[slotIndex]!;
    const candidateIndex = linearIndex === undefined ? slot?.indexOf(equipment) ?? -1 : linearIndex - offset;
    const candidate = slot?.[candidateIndex];
    if (candidate === undefined || candidate[sourceCandidateIndex] !== linearIndex) {
      throw new Error(`基线求解结果不属于槽位候选：${slotIndex}`);
    }
    if (candidate !== equipment) {
      const allocation = equipment.resistanceAllocation;
      if (!allocation?.length) throw new Error(`基线求解结果缺少义军武器分配：${slotIndex}`);
      resistanceAllocations.push({ candidateIndex: offset + candidateIndex, resistanceAllocation: allocation });
    }
    return candidateIndex;
  });
  const foodIndex = result.food === undefined ? undefined : foods.indexOf(result.food);
  if (foodIndex !== undefined && foodIndex < 0) throw new Error("基线求解结果不属于食物候选");
  const { selection: _selection, food: _food, ...resultFields } = result;
  return {
    ...resultFields,
    selectionIndexes,
    foodIndex,
    ...(resistanceAllocations.length === 0 ? {} : { resistanceAllocations }),
  };
}
