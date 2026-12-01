import { snapshotDamageCoefficientGroups } from "../../damage-coefficients.ts";
import { gameData } from "../../data.ts";
import type { DamageCoefficients } from "../../types.ts";
import {
  createDamageGcdVectorEvaluator,
  damageFactorScaleForGroups,
  equippedSpeedRangeForGcd,
  type DamageFactorScale,
} from "../equipped-effects.ts";
import { hasCanonicalEvaluatorCandidateUpperBound, inheritCanonicalEvaluatorCandidateUpperBound } from "../exact-mip-candidate-upper-bound.ts";
import type { GcdSpeedRange, LoadoutConstraints } from "../search-types.ts";
import type { ExactMipOptions } from "./types.ts";

function partitionOptions(
  options: ExactMipOptions,
  constraints: LoadoutConstraints,
  gcdToSpeedRange: ExactMipOptions["gcdToSpeedRange"],
  damageCoefficients: DamageCoefficients | undefined,
  damageFactorScale: DamageFactorScale | undefined,
): ExactMipOptions {
  return inheritCanonicalEvaluatorCandidateUpperBound(options, {
    ...options,
    constraints,
    gcdToSpeedRange,
    damageCoefficients,
    damageCoefficientGroups: undefined,
    damageFactorScale,
    // Canonical upper bounds can inspect vectors outside this partition. Custom
    // callbacks retain their own endpoint semantics, including inactive jobs.
    evaluationFunction: hasCanonicalEvaluatorCandidateUpperBound(options)
      ? createDamageGcdVectorEvaluator(
        options.job, options.jobLevel, options.statIndexes, undefined, options.clanIndex, damageCoefficients,
      )
      : options.evaluationFunction,
  });
}

/** Disjoint, exhaustive constant-weight domains using the formal final speed coordinate. */
export function damageCoefficientPartitions(options: ExactMipOptions): ExactMipOptions[] {
  const groups = snapshotDamageCoefficientGroups(options.damageCoefficientGroups);
  if (!groups?.length) return [options];
  if (options.damageCoefficients !== undefined)
    throw new TypeError("固定伤害系数与按 GCD 设置的系数不能同时使用");

  const constraints = options.constraints ?? {};
  const activeGroups = groups.filter(({ critical, directHit }) => critical !== 1 || directHit !== 1);
  const scale = options.damageFactorScale ?? (activeGroups.length ? damageFactorScaleForGroups(groups) : undefined);
  if (activeGroups.length === 0)
    return [partitionOptions(options, constraints, options.gcdToSpeedRange, undefined, scale)];
  const speedStat = gameData.jobSchemas[options.job]?.stats.includes("SKS") ? "SKS" : "SPS";
  const speedIndex = options.statIndexes.get(speedStat);
  if (options.speedAttributeId === undefined || speedIndex === undefined ||
      options.attributeIds[speedIndex] !== options.speedAttributeId)
    throw new RangeError("按 GCD 设置伤害系数需要正式职业速度坐标");

  const minimum = Math.ceil(Math.max(0, constraints.speedMin ?? 0));
  const maximum = Math.floor(constraints.speedMax ?? Infinity);
  if (minimum > maximum) return [];
  const requested = constraints.gcd === undefined
    ? constraints.gcdChoices
    : [constraints.gcd].filter((gcd) => constraints.gcdChoices?.includes(gcd) ?? true);
  const requestedGcds = requested === undefined ? undefined : new Set(requested);
  const rangeByGcd = new Map<number, GcdSpeedRange | undefined>();
  const gcdToSpeedRange = (gcd: number): GcdSpeedRange | undefined => {
    if (rangeByGcd.has(gcd)) return rangeByGcd.get(gcd);
    const canonical = equippedSpeedRangeForGcd(options.job, options.jobLevel, gcd, options.clanIndex);
    const configured = requestedGcds?.has(gcd) && options.gcdToSpeedRange !== undefined
      ? options.gcdToSpeedRange(gcd)
      : canonical;
    if (constraints.gcdChoices !== undefined && configured !== undefined &&
        (!Number.isSafeInteger(configured.min) || !Number.isSafeInteger(configured.max) || configured.min > configured.max))
      throw new RangeError(`GCD ${gcd} 对应的速度范围无效`);
    let range: GcdSpeedRange | undefined;
    if (canonical !== undefined && configured !== undefined) {
      const min = Math.ceil(Math.max(minimum, canonical.min, configured.min));
      const max = Math.floor(Math.min(maximum, canonical.max, configured.max));
      if (min <= max) range = { min, max };
    }
    rangeByGcd.set(gcd, range);
    return range;
  };

  const assigned = new Set<number>();
  const assignedRanges: GcdSpeedRange[] = [];
  const byCoefficients = new Map<string, { coefficients: DamageCoefficients; gcdChoices: number[] }>();
  for (const { gcdChoices, critical, directHit } of activeGroups) {
    for (const gcd of gcdChoices) {
      if (requestedGcds !== undefined && !requestedGcds.has(gcd)) continue;
      const range = gcdToSpeedRange(gcd);
      if (range === undefined) continue;
      const key = `${critical}:${directHit}`;
      let partition = byCoefficients.get(key);
      if (!partition) {
        partition = { coefficients: { critical, directHit }, gcdChoices: [] };
        byCoefficients.set(key, partition);
      }
      partition.gcdChoices.push(gcd);
      assigned.add(gcd);
      assignedRanges.push(range);
    }
  }

  const withGcdChoices = (gcdChoices: number[], coefficients?: DamageCoefficients) =>
    partitionOptions(options, { ...constraints, gcd: undefined, gcdChoices }, gcdToSpeedRange, coefficients, scale);
  if (requestedGcds === undefined && assigned.size === 0)
    return [partitionOptions(options, constraints, options.gcdToSpeedRange, undefined, scale)];

  const assignments = [...byCoefficients.values()];
  if (constraints.gcd === undefined && requestedGcds !== undefined &&
      assigned.size === requestedGcds.size && assignments.length === 1)
    return [partitionOptions(options, constraints, gcdToSpeedRange, assignments[0]!.coefficients, scale)];
  const partitions = assignments.map(({ gcdChoices, coefficients }) =>
    withGcdChoices(gcdChoices, coefficients));
  if (requestedGcds !== undefined) {
    const unassigned = [...requestedGcds].filter((gcd) => !assigned.has(gcd) && gcdToSpeedRange(gcd) !== undefined);
    if (unassigned.length) partitions.push(withGcdChoices(unassigned));
    return partitions;
  }

  const defaultRanges: GcdSpeedRange[] = [];
  let start = minimum;
  const addDefaultRange = (end: number) => {
    if (start <= end) defaultRanges.push({ min: start, max: end });
  };
  assignedRanges.sort((left, right) => left.min - right.min);
  for (const range of assignedRanges) {
    addDefaultRange(range.min - 1);
    start = Math.max(start, range.max + 1);
  }
  addDefaultRange(maximum);
  if (defaultRanges.length === 0 && assignments.length === 1)
    return [partitionOptions(options, constraints, options.gcdToSpeedRange, assignments[0]!.coefficients, scale)];
  for (const { min, max } of defaultRanges) {
    partitions.push(partitionOptions(options, {
      ...constraints,
      speedMin: min === 0 && constraints.speedMin === undefined ? undefined : min,
      speedMax: max === Infinity ? undefined : max,
    }, options.gcdToSpeedRange, undefined, scale));
  }
  return partitions;
}

export function hasVaryingDamageCoefficients(options: ExactMipOptions): boolean {
  return (options.damageCoefficientGroups?.length ?? 0) > 0 && damageCoefficientPartitions(options).length > 1;
}
