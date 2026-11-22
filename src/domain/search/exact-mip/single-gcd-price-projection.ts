import { linearPriceProposal } from "../core/highs-solver.ts";
import { prepareAllocationPriceBounds, type SlotAllocationPriceBounds } from "./allocation-price-bounds.ts";
import { priceNames, priceProblem, safePrices, type PriceInterval } from "./single-gcd-linear-prices.ts";
import {
  classSupport, fixedFoodPriceDomain, fixedFoodPriceSupport, rawFoodClasses, retainChoices,
  supportingAttributePoint,
} from "./single-gcd-signature-bound.ts";
import type { ExactMipOptions, FactorClass, FactorGroup } from "./types.ts";

type Prepared = Parameters<typeof fixedFoodPriceDomain>[1];
type PriceProjection = {
  slotMasks: Uint8Array[];
  foodMask: Uint8Array;
  groups: FactorGroup[];
  allocationBounds?: readonly SlotAllocationPriceBounds[];
};

const MAX_SLOTS = 16;
const MAX_CANDIDATES = 16_000;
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
  if (!Number.isSafeInteger(qMinimum) || originalSlots.length === 0 || originalSlots.length > MAX_SLOTS ||
    candidateCount > MAX_CANDIDATES || foodCount > MAX_FOODS || foodCount * classCount > MAX_FOOD_CLASSES ||
    originalSlots.length !== prepared.model.fixedEquipmentAttributes.length ||
    originalSlots.some((slot, i) => slot.length !== prepared.model.fixedEquipmentAttributes[i]!.length)) return;

  const domain = fixedFoodPriceDomain(options, prepared, checkActive, variableGcd);
  if (!domain) return;
  const { groups, slots, foods, raw, coupledCandidates } = domain;
  const criticalAxis = groups.findIndex(({ original }) => original.name === "crt");
  const originalClasses = groups.map(group => group.classes);
  const pricedClassCount = originalClasses.reduce((sum, entries) => sum + entries.length, 0);
  if (foodCount * pricedClassCount > MAX_FOOD_CLASSES) return;
  const allocationPrices = coupledCandidates === 0 ? undefined : prepareAllocationPriceBounds(originalSlots, domain,
    prepared.model.resistanceAllocationVariables,
    foodCount * Math.min(MAX_CRITICAL_PARTITIONS, originalClasses[criticalAxis]!.length), checkActive);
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
    const count = Math.min(MAX_CRITICAL_PARTITIONS, critical.length);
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
        for (const entry of entries) {
          if (other + classSupport(entry, prices[axis]!) >= qMinimum) retained.add(entry.original);
        }
      }
    }
  }
  checkActive();
  if (slotMasks.some(mask => !mask.some(Boolean)) || (foodMask.length > 0 && !foodMask.some(Boolean))) return;
  const retainedGroups = prepared.groups.map(group => ({ ...group, classes: group.classes.filter(entry => retained.has(entry)) }));
  if (retainedGroups.some(group => group.classes.length === 0)) return;
  return { slotMasks, foodMask, groups: retainedGroups, allocationBounds: allocationPrices?.usefulRanges() };
}
