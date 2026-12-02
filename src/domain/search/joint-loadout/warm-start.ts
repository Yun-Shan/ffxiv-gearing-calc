import type { ExactMipResult } from "../loadout-finder-exact-mip.ts";
import type { EquipInfo, SharedSlotProjection } from "../types.ts";
import { equipmentIdentity } from "../equipment-identity.ts";
import type { CommonChoice, FoodChoice, JobContext, JointLoadoutV3Options, RingPairInfo } from "./types.ts";
import { applyFood, buildRawAttributes } from "./attributes.ts";
import { commonSlotIndex } from "./shared-equipment.ts";
import { foodIdentityForOptional } from "./shared-foods.ts";
import { hasRingPairProperty, hasUniqueRingConflict } from "../exact-mip/ring-domain.ts";
import { strategyEnabled } from "../strategies.ts";
import type { GcdSpeedRange } from "../search-types.ts";

const ANCHOR_SEED_CANDIDATE_LIMIT = 64;
const ANCHOR_SEED_INSPECTION_LIMIT = 4096;
const ANCHOR_SEED_TIME_LIMIT_MS = 2_000;

function isStaticEquipment(item: EquipInfo | undefined): item is EquipInfo {
  return item !== undefined && item.resistanceWeaponAdjust === undefined &&
    item.resistanceAllocation === undefined && !hasRingPairProperty(item);
}

function isOrdinaryRing(item: EquipInfo | undefined, ring: 0 | 1): item is EquipInfo {
  return isStaticEquipment(item) && item.ringSlotIndex === ring &&
    Number.isSafeInteger(item.itemId) && item.itemId > 0 && typeof item.isUnique === "boolean";
}

/** An absent anchor key may have a same-vector physical choice in the existing shared domain. */
export function createEquivalentAnchorSeedChoice({
  options, contexts, commonChoicesByName, commonSlotProjections, checkBudget,
}: {
  options: Pick<JointLoadoutV3Options, "foodStrategy" | "strategies">;
  contexts: readonly JobContext[];
  commonChoicesByName: ReadonlyMap<string, readonly CommonChoice[]>;
  commonSlotProjections: ReadonlyMap<string, SharedSlotProjection>;
  checkBudget: () => void;
}) {
  if (!strategyEnabled(options.strategies, "feasibleSeeds") || options.foodStrategy !== "shared" ||
      commonSlotProjections.size !== 0) return undefined;
  const deadline = performance.now() + ANCHOR_SEED_TIME_LIMIT_MS;
  let inspections = 0;
  const inspect = () => {
    if (inspections >= ANCHOR_SEED_INSPECTION_LIMIT || performance.now() >= deadline) return false;
    if ((inspections++ & 31) === 0) checkBudget();
    return true;
  };
  for (const { job } of contexts) {
    if (job.options.equipmentAttributeExtractor !== undefined) return undefined;
    let privateMenuSize = 1;
    for (const [index, slot] of job.options.slots.entries()) {
      if (commonChoicesByName.has(job.slotNames[index]!)) continue;
      privateMenuSize *= slot.length;
      if (privateMenuSize > ANCHOR_SEED_CANDIDATE_LIMIT ||
          !slot.every(item => inspect() && isStaticEquipment(item))) return undefined;
    }
  }

  return (anchor: JobContext, name: string, fixed: ReadonlyMap<string, CommonChoice>): CommonChoice | undefined => {
    const choices = commonChoicesByName.get(name);
    if (choices === undefined || choices.length > ANCHOR_SEED_CANDIDATE_LIMIT || !inspect()) return undefined;
    const slot = anchor.indexByName.get(name);
    const source = slot === undefined ? undefined : anchor.optimum.selection[slot];
    const ring = name === "ring" ? 0 : name === "ring2" ? 1 : undefined;
    if (!isStaticEquipment(source) || source.ringSlotIndex !== ring) return undefined;
    let opposite: CommonChoice | undefined;
    if (ring !== undefined) {
      const oppositeName = ring === 0 ? "ring2" : "ring";
      const oppositeChoices = commonChoicesByName.get(oppositeName);
      const oppositeSlot = anchor.indexByName.get(oppositeName);
      const oppositeItem = oppositeSlot === undefined ? undefined : anchor.optimum.selection[oppositeSlot];
      if (!isOrdinaryRing(source, ring) || oppositeChoices === undefined ||
          oppositeChoices.length > ANCHOR_SEED_CANDIDATE_LIMIT || !isOrdinaryRing(oppositeItem, ring === 0 ? 1 : 0)) {
        return undefined;
      }
      const key = equipmentIdentity(oppositeItem);
      opposite = fixed.get(oppositeName) ?? oppositeChoices.find(choice => inspect() && choice.key === key);
      if (opposite === undefined) return undefined;
    }
    const vector = buildRawAttributes(anchor, [source]);
    return choices.find(choice => {
      if (!inspect()) return false;
      const item = choice.equipments.get(anchor.job.id);
      if (!isStaticEquipment(item) || item.PDMG !== source.PDMG || item.MDMG !== source.MDMG || item.DLY !== source.DLY ||
          !buildRawAttributes(anchor, [item]).every((value, index) => value === vector[index])) return false;
      return contexts.every(({ job }) => {
        if (!inspect()) return false;
        const candidate = choice.equipments.get(job.id);
        if (ring === undefined) return isStaticEquipment(candidate) && candidate.ringSlotIndex === undefined;
        const paired = opposite?.equipments.get(job.id);
        return isOrdinaryRing(candidate, ring) && isOrdinaryRing(paired, ring === 0 ? 1 : 0) &&
          !hasUniqueRingConflict([candidate, paired]);
      });
    });
  };
}

function transferSelection(anchor: JobContext, target: JobContext): EquipInfo[] | undefined {
  if (anchor === target) return [...anchor.optimum.selection];
  const source = anchor.job.options;
  const destination = target.job.options;
  if (source.attributeIds.length !== destination.attributeIds.length ||
      source.attributeIds.some((id, index) => id !== destination.attributeIds[index]) ||
      source.statIndexes.size !== destination.statIndexes.size ||
      [...source.statIndexes].some(([stat, index]) => destination.statIndexes.get(stat) !== index))
    return undefined;

  const selection: EquipInfo[] = [];
  for (const [slot, name] of target.job.slotNames.entries()) {
    const sourceSlot = anchor.indexByName.get(name);
    const equipped = sourceSlot === undefined ? undefined : anchor.optimum.selection[sourceSlot];
    if (equipped === undefined || equipped.resistanceWeaponAdjust !== undefined ||
        equipped.resistanceAllocation !== undefined) return undefined;
    const candidates = destination.slots[slot]!;
    const key = equipmentIdentity(equipped);
    let candidate = candidates.find((item) => equipmentIdentity(item) === key);
    if (candidate === undefined && (name === "weapon" || name === "offhand")) {
      // Cross-job weapons have different physical IDs. An identical solver
      // contribution still supplies a real, valid candidate for this job.
      const values = buildRawAttributes(anchor, [equipped]);
      candidate = candidates.find((item) =>
        item.resistanceWeaponAdjust === undefined && item.resistanceAllocation === undefined &&
        buildRawAttributes(target, [item]).every((value, index) => value === values[index]));
    }
    if (candidate === undefined) return undefined;
    selection.push(candidate);
  }
  return selection;
}

/** Reconstruct feasible seeds from the shared choices and independent optima. */
export function createSeedResults({
  options, contexts, commonSlotProjections,
}: {
  options: JointLoadoutV3Options;
  contexts: readonly JobContext[];
  commonSlotProjections: ReadonlyMap<string, SharedSlotProjection>;
}) {
  const seedResultsFor = (
    fixed: ReadonlyMap<string, CommonChoice>,
    foodChoice: FoodChoice | undefined,
    anchor?: JobContext,
  ): ExactMipResult[] | undefined => {
    const patchedResults: ExactMipResult[] = [];
    for (const context of contexts) {
      const selection = anchor === undefined ? [...context.optimum.selection] : transferSelection(anchor, context);
      if (selection === undefined) return undefined;
      const projectedRingKeys = new Map<number, Map<number, string>>();
      for (const [name, choice] of fixed) {
        const projection = commonSlotProjections.get(name);
        const slotIndex = commonSlotIndex(context, name, commonSlotProjections);
        if (projection === undefined) {
          const candidate = context.job.options.slots[slotIndex]!.find((equipment) =>
            equipmentIdentity(equipment) === choice.key);
          if (candidate === undefined) return undefined;
          selection[slotIndex] = candidate;
          continue;
        }
        const ringKeys = projectedRingKeys.get(slotIndex) ?? new Map<number, string>();
        ringKeys.set(projection.ringIndex, choice.key);
        projectedRingKeys.set(slotIndex, ringKeys);
      }
      for (const [slotIndex, ringKeys] of projectedRingKeys) {
        const currentPair = selection[slotIndex] as RingPairInfo | undefined;
        if (currentPair?.ringEquips === undefined) return undefined;
        const desired = [
          ringKeys.get(0) ?? equipmentIdentity(currentPair.ringEquips[0]),
          ringKeys.get(1) ?? equipmentIdentity(currentPair.ringEquips[1]),
        ];
        const pair = context.job.options.slots[slotIndex]!.find((equipment) => {
          const children = (equipment as Partial<RingPairInfo>).ringEquips;
          return children !== undefined &&
            equipmentIdentity(children[0]) === desired[0] &&
            equipmentIdentity(children[1]) === desired[1];
        });
        if (pair === undefined) return undefined;
        selection[slotIndex] = pair;
      }
      if (hasUniqueRingConflict(selection)) return undefined;
      if (options.factorizedSharedRingPair || anchor !== undefined) {
        const firstIndex = context.indexByName.get("ring");
        const secondIndex = context.indexByName.get("ring2");
        const first = firstIndex === undefined ? undefined : selection[firstIndex];
        const second = secondIndex === undefined ? undefined : selection[secondIndex];
        if ((options.factorizedSharedRingPair && (first === undefined || second === undefined)) ||
            (first !== undefined && second !== undefined && first.itemId === second.itemId &&
                (first.isUnique === true || second.isUnique === true))) {
          return undefined;
        }
      }
      const selectedFood = foodChoice === undefined
        ? (anchor && context.job.options.foods.find((food) =>
            foodIdentityForOptional(food) === foodIdentityForOptional(anchor.optimum.food))) ?? context.optimum.food
        : foodChoice.foods.get(context.job.id);
      const rawAttributes = buildRawAttributes(context, selection);
      const attributes = applyFood(rawAttributes, selectedFood, context.attributeIndexes);
      const factors = context.factorEvaluator(attributes);
      if (factors === undefined) return undefined;
      const constraints = context.constraints ?? {};
      if (constraints.gcd !== undefined &&
        Math.round(constraints.gcd * 100) !== factors.gcdCentiseconds) return undefined;
      if (constraints.gcdChoices !== undefined && !constraints.gcdChoices.some((gcd) =>
        Math.round(gcd * 100) === factors.gcdCentiseconds)) return undefined;
      const jobOptions = context.job.options;
      const { speedAttributeId } = jobOptions;
      if (speedAttributeId !== undefined) {
        const speedIndex = context.attributeIndexes.get(speedAttributeId);
        if (speedIndex === undefined) return undefined;
        const speed = attributes[speedIndex]!;
        if ((constraints.speedMin !== undefined && speed < constraints.speedMin) ||
          (constraints.speedMax !== undefined && speed > constraints.speedMax)) return undefined;
        const inSpeedRange = (range: GcdSpeedRange | undefined) => range !== undefined &&
          Number.isSafeInteger(range.min) && Number.isSafeInteger(range.max) && speed >= range.min && speed <= range.max;
        if (constraints.gcd !== undefined && !inSpeedRange(jobOptions.gcdToSpeedRange?.(constraints.gcd))) return undefined;
        if (constraints.gcdChoices !== undefined &&
            !constraints.gcdChoices.some(gcd => inSpeedRange(jobOptions.gcdToSpeedRange?.(gcd)))) return undefined;
      } else if (constraints.speedMin !== undefined || constraints.speedMax !== undefined ||
          constraints.gcd !== undefined || constraints.gcdChoices !== undefined) {
        return undefined;
      }
      if (constraints.toughMin !== undefined || constraints.toughnessMinPercent !== undefined ||
        constraints.maxToughnessMode === true) {
        const { toughnessAttributeId } = jobOptions;
        if (toughnessAttributeId === undefined) return undefined;
        const toughnessIndex = context.attributeIndexes.get(toughnessAttributeId);
        if (toughnessIndex === undefined) return undefined;
        let minimum = constraints.toughMin ?? Number.NEGATIVE_INFINITY;
        if (constraints.toughnessMinPercent !== undefined) {
          if (jobOptions.toughnessPercentToMinimum === undefined) return undefined;
          minimum = Math.max(minimum, jobOptions.toughnessPercentToMinimum(constraints.toughnessMinPercent));
        }
        if (constraints.maxToughnessMode === true) {
          if (context.optimum.maximumToughness === undefined) return undefined;
          minimum = Math.max(minimum, context.optimum.maximumToughness);
        }
        if (attributes[toughnessIndex]! < minimum) return undefined;
      }
      const evaluation = context.job.options.evaluationFunction(attributes);
      if (evaluation === undefined || !Number.isFinite(evaluation.damage) || !Number.isFinite(evaluation.gcd)) {
        return undefined;
      }
      patchedResults.push({
        ...context.optimum,
        selection,
        food: selectedFood,
        damage: evaluation.damage,
      });
    }
    return patchedResults;
  };
  return seedResultsFor;
}
