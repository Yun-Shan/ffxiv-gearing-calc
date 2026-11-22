import { linearPriceProposal } from "../core/highs-solver.ts";
import { prepareAllocationPriceBounds, type SlotAllocationPriceBounds } from "./allocation-price-bounds.ts";
import { priceNames, priceProblem, safePrices, type PriceInterval } from "./single-gcd-linear-prices.ts";
import {
  classSupport, fixedFoodPriceDomain, fixedFoodPriceSupport, rawFoodClasses, retainChoices,
  supportingAttributePoint, type AttributeBounds,
} from "./single-gcd-signature-bound.ts";
import type { ExactMipOptions, FactorClass, FactorGroup } from "./types.ts";

type Prepared = Parameters<typeof fixedFoodPriceDomain>[1];
type RawRange = { min: number; max: number };
type PriceProjection = {
  slotMasks: Uint8Array[];
  foodMask: Uint8Array;
  groups: FactorGroup[];
  allocationBounds?: readonly SlotAllocationPriceBounds[];
};

const MAX_SLOTS = 16;
export const DETAILED_PRICE_CANDIDATES = 16_000;
const MAX_PRICE_CANDIDATES = 64_000;
const MAX_FOODS = 24;
const MAX_FOOD_CLASSES = 120_000;
const MAX_CRITICAL_PARTITIONS = 8;
const INITIAL_POINTS_PER_SLOT = 24;
const MAX_POINTS_PER_SLOT = 64;
const MAX_PROPOSALS_PER_PARTITION = 3;
const MAX_PROPOSALS = 224;
const MAX_PROPOSAL_ROWS = 1_536;
const MAX_PROPOSAL_ROW_WORK = 180_000;
const MAX_SUPPORT_WORK = 48_000_000;
// Prices in the proposal LP are scaled down by one billion.
const MAX_LP_PRICE = 100;

/** Check fixed pricing limits before spending work on a witness for this domain. */
export function supportsSingleGcdPricing(options: ExactMipOptions, prepared: Prepared, candidateCount: number): boolean {
  const classCount = prepared.groups.reduce((sum, group) => sum + group.classes.length, 0);
  const foodCount = Math.max(1, options.foods.length);
  return options.slots.length > 0 && options.slots.length <= MAX_SLOTS && candidateCount <= MAX_PRICE_CANDIDATES &&
    foodCount <= MAX_FOODS && foodCount * classCount <= MAX_FOOD_CLASSES &&
    options.slots.length === prepared.model.fixedEquipmentAttributes.length &&
    options.slots.every((slot, i) => slot.length === prepared.model.fixedEquipmentAttributes[i]!.length) &&
    prepared.groups.every(group => group.classes.every(entry => entry.auxiliary === undefined));
}

/** Keep the upper hull of factor endpoints in the proposal LP. */
function priceFactorEnvelope(intervals: readonly PriceInterval[]): PriceInterval[] {
  const points = new Map<number, number>();
  for (const { min, max, q } of intervals) {
    points.set(min, Math.max(points.get(min) ?? -Infinity, q));
    points.set(max, Math.max(points.get(max) ?? -Infinity, q));
  }
  const hull: PriceInterval[] = [];
  for (const [x, q] of [...points].sort(([a], [b]) => a - b)) {
    while (hull.length > 1) {
      const left = hull.at(-2)!;
      const middle = hull.at(-1)!;
      const previousSlope = (BigInt(middle.q) - BigInt(left.q)) * BigInt(x - middle.min);
      const nextSlope = (BigInt(q) - BigInt(middle.q)) * BigInt(middle.min - left.min);
      if (previousSlope > nextSlope) break;
      hull.pop();
    }
    hull.push({ min: x, max: x, q });
  }
  return hull;
}

function pruneUnsupportedPrimaryAllocations(
  slots: readonly (readonly AttributeBounds[])[], slotMasks: readonly Uint8Array[],
  allocations: Prepared["model"]["resistanceAllocationVariables"],
  required: readonly (RawRange | undefined)[], checkActive: () => void,
): void {
  const targets = new Map<number, Set<number>>();
  for (const [index, { slotIndex, candidateIndex }] of allocations.entries()) {
    if ((index & 255) === 0) checkActive();
    if (!slotMasks[slotIndex]![candidateIndex]) continue;
    const candidates = targets.get(slotIndex) ?? new Set<number>();
    candidates.add(candidateIndex);
    targets.set(slotIndex, candidates);
  }
  if (targets.size === 0) return;

  // Scan the surviving choices once per primary axis. Independent extrema
  // cover every possible contribution from the other slots and their allocations.
  for (const [axis, range] of required.entries()) {
    if (range === undefined || !Number.isSafeInteger(range.min) || !Number.isSafeInteger(range.max)) continue;
    const slotRanges: RawRange[] = [];
    let totalMin = 0;
    let totalMax = 0;
    for (const [slotIndex, slot] of slots.entries()) {
      let min = Infinity;
      let max = -Infinity;
      for (const [index, choice] of slot.entries()) {
        if ((index & 255) === 0) checkActive();
        if (!slotMasks[slotIndex]![index]) continue;
        min = Math.min(min, choice.min[axis]!);
        max = Math.max(max, choice.max[axis]!);
      }
      slotRanges.push({ min, max });
      totalMin += min;
      totalMax += max;
    }
    if (!Number.isSafeInteger(totalMin) || !Number.isSafeInteger(totalMax)) continue;
    for (const [slotIndex, candidates] of targets) {
      const mask = slotMasks[slotIndex]!;
      const otherMin = totalMin - slotRanges[slotIndex]!.min;
      const otherMax = totalMax - slotRanges[slotIndex]!.max;
      let index = 0;
      for (const candidateIndex of candidates) {
        if ((index++ & 255) === 0) checkActive();
        if (!mask[candidateIndex]) continue;
        const choice = slots[slotIndex]![candidateIndex]!;
        const min = otherMin + choice.min[axis]!;
        const max = otherMax + choice.max[axis]!;
        if (Number.isSafeInteger(min) && Number.isSafeInteger(max) && (min > range.max || max < range.min)) {
          mask[candidateIndex] = 0;
        }
      }
    }
  }
}

/** Retain all original choices in the caller's verified Q band. */
export async function projectSingleGcdPrices(
  options: ExactMipOptions,
  prepared: Prepared,
  qMinimum: number,
  checkActive: () => void,
  variableGcd = false,
): Promise<PriceProjection | undefined> {
  checkActive();
  const { slots: originalSlots, foods: originalFoods } = options;
  const candidateCount = originalSlots.reduce((sum, slot) => sum + slot.length, 0);
  const classCount = prepared.groups.reduce((sum, group) => sum + group.classes.length, 0);
  const foodCount = Math.max(1, originalFoods.length);
  if (!Number.isSafeInteger(qMinimum) || !supportsSingleGcdPricing(options, prepared, candidateCount)) return;

  const domain = fixedFoodPriceDomain(options, prepared, checkActive, variableGcd);
  if (!domain) return;
  const { groups, slots, foods, raw, coupledCandidates } = domain;
  const criticalAxis = groups.findIndex(({ original }) => original.name === "crt");
  const originalClasses = groups.map(group => group.classes);
  const pricedClassCount = originalClasses.reduce((sum, entries) => sum + entries.length, 0);
  if (foodCount * pricedClassCount > MAX_FOOD_CLASSES) return;
  // A broad domain gets one complete CRT interval per food. A later pass can
  // afford finer partitions if this one proves a sufficiently small domain.
  const partitionsPerFood = candidateCount > DETAILED_PRICE_CANDIDATES ? 1 : MAX_CRITICAL_PARTITIONS;
  const allocations = prepared.model.resistanceAllocationVariables;
  const allocationPrices = coupledCandidates === 0 ? undefined : prepareAllocationPriceBounds(originalSlots, domain,
    allocations, foodCount * Math.min(partitionsPerFood, originalClasses[criticalAxis]!.length), checkActive);
  const workPerScan = (candidateCount + coupledCandidates) * (groups.length + 1) +
    Math.max(classCount, pricedClassCount);
  const sample = slots.map(slot => {
    const points = new Map<string, readonly number[]>();
    const count = Math.min(INITIAL_POINTS_PER_SLOT, slot.length);
    for (let i = 0; i < count; i++) {
      const point = slot[Math.floor(i * (slot.length - 1) / Math.max(1, count - 1))]!.min;
      points.set(point.join(","), point);
    }
    return points;
  });
  const slotMasks = slots.map(slot => new Uint8Array(slot.length));
  const foodMask = new Uint8Array(originalFoods.length);
  const retained = new Set<FactorClass>();
  const primaryRanges = groups.map(({ original: { name } }): RawRange | undefined =>
    allocations.length > 0 && (name === "weapon" || name === "main") ? { min: Infinity, max: -Infinity } : undefined);
  let problem: ReturnType<typeof priceProblem> | undefined;
  let proposals = 0;
  let rowWork = 0;
  let supportWork = 0;

  for (const [foodIndex, food] of foods.entries()) {
    checkActive();
    const classes = rawFoodClasses(originalClasses, food, raw);
    if (classes.some(entries => entries.length === 0)) continue;
    const intervals = classes.map(entries => entries.map(({ min, max, original: { q } }) => ({ min, max, q })));
    const envelopes = intervals.map((entries, axis) => axis === criticalAxis ? [] : priceFactorEnvelope(entries));
    const critical = classes[criticalAxis]!;
    const count = Math.min(partitionsPerFood, critical.length);
    for (let partition = 0; partition < count; partition++) {
      const start = Math.floor(partition * critical.length / count);
      const end = Math.floor((partition + 1) * critical.length / count);
      const partitionClasses = classes.map((entries, axis) => axis === criticalAxis ? entries.slice(start, end) : entries);
      const partitionIntervals = intervals.map((entries, axis) => axis === criticalAxis ? entries.slice(start, end) : entries);
      const proposalClasses = envelopes.map((entries, axis) => axis === criticalAxis
        ? priceFactorEnvelope(partitionIntervals[axis]!) : entries);
      const factorRows = proposalClasses.reduce((sum, entries) => sum + entries.length, 0);
      let best: (ReturnType<typeof fixedFoodPriceSupport> & { prices: number[] }) | undefined;
      for (let attempt = 0; attempt < MAX_PROPOSALS_PER_PARTITION; attempt++) {
        checkActive();
        const rows = factorRows + sample.reduce((sum, slot) => sum + slot.size, 0);
        proposals++;
        rowWork += rows;
        supportWork += workPerScan;
        if (proposals > MAX_PROPOSALS || rows > MAX_PROPOSAL_ROWS ||
          rowWork > MAX_PROPOSAL_ROW_WORK || supportWork > MAX_SUPPORT_WORK) return;
        problem ??= priceProblem(sample.map(points => [...points.values()]), MAX_LP_PRICE);
        const proposed = await linearPriceProposal(problem(proposalClasses), priceNames).catch(() => undefined);
        checkActive();
        const prices = safePrices(proposed, partitionIntervals, raw.max);
        if (!prices) return;

        // Recompute the support over every original candidate, allocation and
        // factor interval. Proposal rows can only influence the chosen prices.
        const support = fixedFoodPriceSupport(slots, partitionClasses, prices);
        if (!best || support.upper < best.upper) best = { ...support, prices };
        if (support.upper < qMinimum) break;
        // Share full-domain maximizers with the remaining food/CRT partitions.
        let added = false;
        for (const [i, maximizer] of support.slotMaximizers.entries()) {
          const points = sample[i]!;
          if (points.size === MAX_POINTS_PER_SLOT) continue;
          const point = supportingAttributePoint(maximizer, prices, support.order);
          const key = point.join(",");
          if (!points.has(key)) {
            points.set(key, point);
            added = true;
          }
        }
        if (!added) break;
        problem = undefined;
      }

      const { prices, upper, order, factorMaximums } = best!;
      if (upper < qMinimum) continue;
      supportWork += workPerScan;
      if (supportWork > MAX_SUPPORT_WORK) return;
      if (foodMask.length > 0) foodMask[foodIndex] = 1;
      for (const [i, slot] of slots.entries()) retainChoices(slot, slotMasks[i]!, prices, upper, qMinimum, order);
      allocationPrices?.record(best!, qMinimum);
      for (const [axis, entries] of partitionClasses.entries()) {
        const other = upper - factorMaximums[axis]!;
        const range = primaryRanges[axis];
        for (const entry of entries) {
          if (other + classSupport(entry, prices[axis]!) >= qMinimum) {
            retained.add(entry.original);
            // These raw intervals already account for the current food and
            // cover every retained primary factor across all partitions.
            if (range !== undefined) {
              range.min = Math.min(range.min, entry.min);
              range.max = Math.max(range.max, entry.max);
            }
          }
        }
      }
    }
  }
  checkActive();
  if (slotMasks.some(mask => !mask.some(Boolean)) || (foodMask.length > 0 && !foodMask.some(Boolean))) return;
  const retainedGroups = prepared.groups.map(group => ({ ...group, classes: group.classes.filter(entry => retained.has(entry)) }));
  if (retainedGroups.some(group => group.classes.length === 0)) return;
  if (allocations.length > 0) {
    pruneUnsupportedPrimaryAllocations(slots, slotMasks, allocations, primaryRanges, checkActive);
    if (slotMasks.some(mask => !mask.some(Boolean))) return;
  }
  return { slotMasks, foodMask, groups: retainedGroups, allocationBounds: allocationPrices?.usefulRanges() };
}
