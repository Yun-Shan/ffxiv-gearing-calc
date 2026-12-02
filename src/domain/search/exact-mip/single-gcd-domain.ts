import { throwIfCancelled } from "../cancellation.ts";
import { inheritCanonicalEvaluatorCandidateUpperBound } from "../exact-mip-candidate-upper-bound.ts";
import { applyFoodParameter } from "./attributes.ts";
import type { buildLinearAttributeModel } from "./attribute-model.ts";
import type { ExactMipOptions } from "./types.ts";

type SpeedRange = { min: number; max: number };
type SlotSpeeds = { min: number; candidates: SpeedRange[] };
type Projection = { options: ExactMipOptions | null; work: number };
type SpeedProjectionModel = Pick<NonNullable<ReturnType<typeof buildLinearAttributeModel>>,
  "idToIndex" | "gcdChoiceRanges" | "fixedEquipmentAttributes" | "equipmentAttributes">;

const MAX_SPEED_SPAN = 50_000;
const MAX_WORK = 4_000_000;

function nonnegativeInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

/**
 * Certify support in the original slotwise speed relaxation. A true witness
 * uses one slot speed from each slot and one food, so every component of it
 * survives. Ring compatibility and non-speed allocation correlations remain
 * in the original model. Work exhaustion leaves that complete model intact.
 */
export function projectSingleGcdDomain(
  options: ExactMipOptions,
  model: SpeedProjectionModel,
  checkActive: () => void = () => throwIfCancelled(options.isCancelled),
): Projection | undefined {
  const speedId = options.speedAttributeId;
  const speedAxis = speedId === undefined ? undefined : model.idToIndex.get(speedId);
  const target = model.gcdChoiceRanges[0];
  if (options.constraints?.gcdChoices?.length !== 1 || speedAxis === undefined ||
      model.gcdChoiceRanges.length !== 1 || target === undefined ||
      !nonnegativeInteger(target.min) || !nonnegativeInteger(target.max)) return undefined;
  let work = 0;
  const spend = (amount: number): boolean => {
    checkActive();
    work += amount;
    return work <= MAX_WORK;
  };
  const slotSpeeds: SlotSpeeds[] = [];
  let minimumRaw = 0;
  let maximumRaw = 0;
  for (const [slotIndex, slot] of options.slots.entries()) {
    if (!spend(slot.length)) return undefined;
    const candidates: SpeedRange[] = [];
    let min = Infinity;
    let max = 0;
    for (let index = 0; index < slot.length; index++) {
      const lower = model.fixedEquipmentAttributes[slotIndex]![index]![speedAxis]!;
      const upper = model.equipmentAttributes[slotIndex]![index]![speedAxis]!;
      if (!nonnegativeInteger(lower) || !nonnegativeInteger(upper) || upper < lower) return undefined;
      min = Math.min(min, lower);
      max = Math.max(max, upper);
      candidates.push({ min: lower, max: upper });
    }
    slotSpeeds.push({ candidates, min });
    minimumRaw += min;
    maximumRaw += max;
  }
  if (!nonnegativeInteger(minimumRaw) || !nonnegativeInteger(maximumRaw)) return undefined;
  if (minimumRaw > target.max) return { options: null, work };
  // All bonuses and speed increments are nonnegative. Remove each slot's
  // mandatory minimum to keep prefix domains narrow, even at fast GCD tiers.
  const span = Math.min(target.max, maximumRaw) - minimumRaw + 1;
  if (span > MAX_SPEED_SPAN || !spend(span * (slotSpeeds.length + 1))) return undefined;
  const slotOffsets: number[][] = [];
  for (const slot of slotSpeeds) {
    const marked = new Uint8Array(span);
    const offsets: number[] = [];
    for (const candidate of slot.candidates) {
      const first = candidate.min - slot.min;
      const last = Math.min(span - 1, candidate.max - slot.min);
      if (first > last) continue;
      if (!spend(last - first + 1)) return undefined;
      for (let offset = first; offset <= last; offset++) {
        if (marked[offset] !== 0) continue;
        marked[offset] = 1;
        offsets.push(offset);
      }
    }
    slotOffsets.push(offsets);
  }

  const prefixes: number[][] = [[0]];
  for (const offsets of slotOffsets) {
    const prefix = prefixes.at(-1)!;
    if (!spend(prefix.length * offsets.length)) return undefined;
    const marked = new Uint8Array(span);
    const next: number[] = [];
    for (const sum of prefix) {
      for (const offset of offsets) {
        const total = sum + offset;
        if (total >= span || marked[total] !== 0) continue;
        marked[total] = 1;
        next.push(total);
      }
    }
    prefixes.push(next);
  }

  const finalPrefix = prefixes.at(-1)!;
  if (options.foods.length === 0 || !spend(finalPrefix.length * options.foods.length)) return undefined;
  let viable = new Uint8Array(span);
  const foods = options.foods.filter((food) => {
    const parameter = food.baseParams.find(({ baseParamId }) => baseParamId === speedId);
    let supported = false;
    for (const offset of finalPrefix) {
      const raw = minimumRaw + offset;
      const final = parameter === undefined ? raw : applyFoodParameter(raw, parameter);
      if (final < target.min || final > target.max) continue;
      viable[offset] = 1;
      supported = true;
    }
    return supported;
  });
  if (foods.length === 0) return { options: null, work };

  const slots = options.slots.slice();
  for (let slotIndex = slots.length - 1; slotIndex >= 0; slotIndex--) {
    const prefix = prefixes[slotIndex]!;
    const offsets = slotOffsets[slotIndex]!;
    if (!spend(prefix.length * offsets.length + span)) return undefined;
    const previous = new Uint8Array(span);
    const supportCounts = new Uint32Array(span + 1);
    for (const offset of offsets) {
      for (const sum of prefix) {
        if (viable[sum + offset] !== 1) continue;
        previous[sum] = 1;
        supportCounts[offset + 1] = 1;
      }
    }
    for (let index = 1; index <= span; index++) supportCounts[index] += supportCounts[index - 1]!;
    const slot = slotSpeeds[slotIndex]!;
    slots[slotIndex] = slots[slotIndex]!.filter((_, candidateIndex) => {
      const candidate = slot.candidates[candidateIndex]!;
      const first = candidate.min - slot.min;
      const last = Math.min(span - 1, candidate.max - slot.min);
      return first <= last && supportCounts[first] !== supportCounts[last + 1];
    });
    viable = previous;
  }
  checkActive();
  if (foods.length === options.foods.length && slots.every((slot, index) => slot.length === options.slots[index]!.length))
    return { options, work };
  return { options: inheritCanonicalEvaluatorCandidateUpperBound(options, { ...options, slots, foods }), work };
}
