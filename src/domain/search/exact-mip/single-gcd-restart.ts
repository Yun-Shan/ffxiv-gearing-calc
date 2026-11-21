import { applyFoodParameter } from "./attributes.ts";
import type { GreedyMipStart } from "./initial-solution.ts";
import type { prepareExactMipModel } from "./model-preparation.ts";
import { makeSingleGcdHint } from "./single-gcd-hint.ts";
import type { ExactMipOptions, FactorClass } from "./types.ts";

type Prepared = NonNullable<Awaited<ReturnType<typeof prepareExactMipModel>>>;
type Choice = { attributes: number[]; itemId: number; unique: boolean };
type Scoring = { guide: Float64Array[]; exact: Float64Array[] };
type Start = { selected: number[]; q: number };

const MAX_CANDIDATES = 16_000;
const MAX_LOOKUP_ENTRIES = 500_000;
const MAX_CANDIDATE_SCANS = 120_000_000;
const MAX_RESTARTS = 12_000;
const MAX_SWEEPS = 8;
const STARTS_PER_FOOD = 10;
const HARD_RANGE_PENALTY = 700_000_000;

function guideScore(classes: readonly FactorClass[], index: number, value: number): number {
  const current = classes[index]!;
  if (value >= current.min && value <= current.max) return current.q;
  const left = index > 0 ? classes[index - 1]! : classes[0]!;
  const right = index > 0 ? current : classes.at(-1)!;
  if (right.min <= left.max) return current.q;
  return left.q + Math.round((right.q - left.q) * (value - left.max) / (right.min - left.max));
}

function score(lookup: readonly Float64Array[], raw: readonly number[], extra: readonly number[]): number {
  return lookup[0]![raw[0]! + extra[0]!]! + lookup[1]![raw[1]! + extra[1]!]! +
    lookup[2]![raw[2]! + extra[2]!]! + lookup[3]![raw[3]! + extra[3]!]! +
    lookup[4]![raw[4]! + extra[4]!]! + lookup[5]![raw[5]! + extra[5]!]! +
    lookup[6]![raw[6]! + extra[6]!]!;
}

function shuffle(values: number[], random: () => number): void {
  for (let index = values.length - 1; index > 0; index--) {
    const other = Math.floor(random() * (index + 1));
    [values[index], values[other]] = [values[other]!, values[index]!];
  }
}

/** Local search proposes a stronger seed. The caller validates it against the complete original model. */
export function improveRestartedSingleGcdHint(
  options: ExactMipOptions, prepared: Prepared, start: GreedyMipStart, checkActive: () => void,
): GreedyMipStart {
  const { model, groups } = prepared;
  const gcd = model.gcdChoiceRanges[0];
  const candidateCount = options.slots.reduce((sum, slot) => sum + slot.length, 0);
  if (options.constraints?.gcdChoices?.length !== 1 || options.constraints.maxToughnessMode ||
    options.equipmentAttributeExtractor !== undefined || model.gcdChoiceRanges.length !== 1 || gcd === undefined ||
    options.foods.length === 0 || options.slots.length < 2 || candidateCount > MAX_CANDIDATES ||
    options.strategies?.factorReachability === "off" ||
    (options.strategies?.factorReachability !== "on" && candidateCount < 512)) return start;

  const axisByGroup = new Map([
    ["weapon", prepared.weaponAttribute], ["main", prepared.mainAttribute], ["det", prepared.detAttribute],
    ["ten", prepared.tenAttribute], ["crt", prepared.crtAttribute], ["dht", prepared.dhtAttribute],
    ["gcd", prepared.speedAttribute],
  ]);
  const attributes = groups.map(group => axisByGroup.get(group.name));
  if (attributes.length !== 7 || attributes.some(axis => axis === undefined) ||
    new Set(attributes).size !== attributes.length || [...model.ranges.keys()].some(axis => !attributes.includes(axis)) ||
    groups.some(group => group.classes.length === 0 ||
      group.classes.some(entry => entry.auxiliary !== undefined || !Number.isSafeInteger(entry.q)))) return start;
  const scoreMagnitude = groups.reduce((sum, group) =>
    sum + group.classes.reduce((maximum, entry) => Math.max(maximum, Math.abs(entry.q)), 0), 0);
  if (!Number.isSafeInteger(scoreMagnitude)) return start;
  const axes = attributes as number[];
  const initialFood = options.foods.indexOf(start.food!);
  const selectedIndexes = options.slots.map((slot, index) => slot.indexOf(start.selection[index]!));
  if (initialFood < 0 || selectedIndexes.includes(-1) || start.selection.some(item => item.resistanceAllocation?.length)) return start;

  const rawMaximums = axes.map(() => 0);
  const choices: Choice[][] = [];
  for (const [slotIndex, slot] of options.slots.entries()) {
    checkActive();
    const maxima = axes.map(() => 0);
    const candidates: Choice[] = [];
    if (model.fixedEquipmentAttributes[slotIndex]?.length !== slot.length || slot.length === 0) return start;
    for (const [candidateIndex, item] of slot.entries()) {
      const vector = model.fixedEquipmentAttributes[slotIndex]![candidateIndex]!;
      const attributes = axes.map(axis => vector[axis]!);
      if (attributes.some(value => !Number.isSafeInteger(value) || value < 0)) return start;
      attributes.forEach((value, axis) => { maxima[axis] = Math.max(maxima[axis]!, value); });
      candidates.push({ attributes, itemId: item.itemId, unique: item.isUnique === true });
    }
    maxima.forEach((value, axis) => { rawMaximums[axis] += value; });
    choices.push(candidates);
  }
  const lookupSize = options.foods.length * 2 * rawMaximums.reduce((sum, value) => sum + value + 1, 0);
  if (!Number.isSafeInteger(lookupSize) || lookupSize > MAX_LOOKUP_ENTRIES) return start;
  const scores: Scoring[] = options.foods.map(food => {
    const guide: Float64Array[] = [];
    const exact: Float64Array[] = [];
    for (const [index, axis] of axes.entries()) {
      checkActive();
      const group = groups[index]!;
      const parameter = food.baseParams.find(entry => entry.baseParamId === options.attributeIds[axis]);
      const range = model.ranges.get(axis);
      const min = Math.max(range?.min ?? 0, axis === prepared.speedAttribute ? gcd.min : 0);
      const max = Math.min(range?.max ?? Infinity, axis === prepared.speedAttribute ? gcd.max : Infinity);
      const entries = rawMaximums[index]! + 1;
      const heuristic = new Float64Array(entries);
      const legal = new Float64Array(entries).fill(-Infinity);
      let position = 0;
      for (let raw = 0; raw < entries; raw++) {
        if ((raw & 4095) === 0) checkActive();
        const value = parameter ? applyFoodParameter(raw, parameter) : raw;
        while (position + 1 < group.classes.length && value > group.classes[position]!.max) position++;
        const current = group.classes[position]!;
        const violation = Math.max(0, min - value, value - max);
        // Interpolation and a penalty let a coordinate pass move through a
        // temporarily infeasible point. Only actual classes provide a score
        // for accepting a seed.
        heuristic[raw] = guideScore(group.classes, position, value) - violation * HARD_RANGE_PENALTY;
        if (violation === 0 && value >= current.min && value <= current.max) legal[raw] = current.q;
      }
      guide.push(heuristic);
      exact.push(legal);
    }
    return { guide, exact };
  });

  const rings = [0, 1].map(index => options.slots.findIndex(slot => slot[0]?.ringSlotIndex === index));
  const oppositeRing = options.slots.map(slot => {
    const index = slot[0]?.ringSlotIndex;
    return index === undefined ? -1 : rings[1 - index]!;
  });
  const summed = (selected: readonly number[]) => {
    const raw = axes.map(() => 0);
    selected.forEach((candidate, slot) => choices[slot]![candidate]!.attributes.forEach((value, axis) => { raw[axis] += value; }));
    return raw;
  };
  const empty = axes.map(() => 0);
  const initialScore = score(scores[initialFood]!.exact, summed(selectedIndexes), empty);
  if (!Number.isSafeInteger(initialScore)) return start;
  let best: Start = { selected: selectedIndexes, q: initialScore };
  let bestFood = initialFood;
  let remainingScans = MAX_CANDIDATE_SCANS;
  let randomState = 1;
  const random = () => {
    randomState = (Math.imul(1_664_525, randomState) + 1_013_904_223) >>> 0;
    return randomState / 4_294_967_296;
  };
  const order = options.slots.map((_, i) => i);
  const elite = scores.map((): Start[] => []);
  for (let turn = 0; turn < MAX_RESTARTS && remainingScans >= candidateCount; turn++) {
    checkActive();
    const foodIndex = turn % scores.length;
    const food = scores[foodIndex]!;
    const pool = elite[foodIndex]!;
    const restart = pool.length > 0 && random() < 0.85 ? pool[Math.floor(random() * pool.length)]! : best;
    const selected = [...restart.selected];
    if (turn >= scores.length) {
      shuffle(order, random);
      const changes = Math.min(order.length, 1 + Math.floor(random() * 5));
      for (let index = 0; index < changes; index++) {
        const slot = order[index]!;
        selected[slot] = Math.floor(random() * choices[slot]!.length);
      }
    }

    const raw = summed(selected);
    for (let pass = 0; pass < MAX_SWEEPS && remainingScans >= candidateCount; pass++) {
      remainingScans -= candidateCount;
      shuffle(order, random);
      let changed = false;
      for (const slotIndex of order) {
        checkActive();
        const slot = choices[slotIndex]!;
        const current = selected[slotIndex]!;
        slot[current]!.attributes.forEach((value, axis) => { raw[axis] -= value; });
        const other = oppositeRing[slotIndex]!;
        const otherItem = other === -1 ? undefined : choices[other]![selected[other]!]!.itemId;
        let winner = current;
        let bestGuide = -Infinity;
        for (let index = 0; index < slot.length; index++) {
          const candidate = slot[index]!;
          if (candidate.unique && candidate.itemId === otherItem) continue;
          const guide = score(food.guide, raw, candidate.attributes);
          if (guide > bestGuide || (guide === bestGuide && index === current)) {
            bestGuide = guide;
            winner = index;
          }
        }
        selected[slotIndex] = winner;
        changed ||= winner !== current;
        slot[winner]!.attributes.forEach((value, axis) => { raw[axis] += value; });
      }
      if (!changed) break;
    }
    // A perturbation can create a conflicting ring pair. Refuse to record it
    // even when every stat falls within the required ranges.
    const first = choices[rings[0]!]?.[selected[rings[0]!]!];
    const second = choices[rings[1]!]?.[selected[rings[1]!]!];
    if (first?.unique && first.itemId === second?.itemId) continue;
    const q = score(food.exact, raw, empty);
    if (!Number.isSafeInteger(q)) continue;
    if ((pool.length < STARTS_PER_FOOD || q > pool.at(-1)!.q) && !pool.some(entry => entry.q === q)) {
      pool.push({ selected, q });
      pool.sort((a, b) => b.q - a.q);
      if (pool.length > STARTS_PER_FOOD) pool.pop();
    }
    if (q > best.q) {
      best = { selected, q };
      bestFood = foodIndex;
    }
  }
  checkActive();
  return best.q > initialScore ? makeSingleGcdHint(options, prepared, start, best.selected, bestFood) : start;
}
