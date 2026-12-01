import type { DamageCoefficientGroup, DamageCoefficients } from "./types.ts";

export const COEFFICIENT_SCALE = 10_000;
export const MAX_DAMAGE_COEFFICIENT = 10;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validCoefficient(value: unknown): boolean {
  return typeof value === "number" && value >= 0 && value <= MAX_DAMAGE_COEFFICIENT &&
    !Object.is(value, -0) &&
    Object.is(Math.round(value * COEFFICIENT_SCALE) / COEFFICIENT_SCALE, value);
}

export function damageCoefficientsError(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value) || Object.keys(value).length !== 2 ||
      !Object.hasOwn(value, "critical") || !Object.hasOwn(value, "directHit") ||
      !validCoefficient(value.critical) || !validCoefficient(value.directHit))
    return "暴击和直击系数均须为 0 至 10 之间的数值，最多四位小数";
  return undefined;
}

export function assertDamageCoefficients(value: unknown): asserts value is DamageCoefficients | undefined {
  const error = damageCoefficientsError(value);
  if (error) throw new TypeError(error);
}

export function snapshotDamageCoefficients(value: DamageCoefficients | undefined): DamageCoefficients | undefined {
  assertDamageCoefficients(value);
  return value === undefined ? undefined : Object.freeze({ critical: value.critical, directHit: value.directHit });
}

/** Each final GCD has exactly one applicable pair, independent of group order. */
export function damageCoefficientGroupsError(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 250) return "职业系数组必须为最多 250 项的列表";
  const assigned = new Set<number>();
  for (const group of value) {
    if (!isRecord(group) || Object.keys(group).length !== 3 || !Object.hasOwn(group, "critical") ||
        !Object.hasOwn(group, "directHit") || !Object.hasOwn(group, "gcdChoices"))
      return "每个职业系数组必须包含暴击、直击和 GCD 档位";
    const { critical, directHit, gcdChoices } = group;
    const error = damageCoefficientsError({ critical, directHit });
    if (error) return error;
    if (!Array.isArray(gcdChoices) || !gcdChoices.length || gcdChoices.length > 250)
      return "每个职业系数组至少需要一个 GCD 档位，最多 250 档";
    for (const gcd of gcdChoices) {
      if (typeof gcd !== "number" || !(gcd > 0 && gcd <= 2.5 && Math.round(gcd * 100) / 100 === gcd))
        return "职业系数 GCD 档位须为 0.01 至 2.50 秒，最多两位小数";
      if (assigned.has(gcd)) return "同一个 GCD 档位只能分配一次职业系数";
      assigned.add(gcd);
    }
  }
}

export function snapshotDamageCoefficientGroups(groups: readonly DamageCoefficientGroup[] | undefined) {
  const error = damageCoefficientGroupsError(groups);
  if (error) throw new TypeError(error);
  return groups && Object.freeze(groups.map(({ critical, directHit, gcdChoices }) =>
    Object.freeze({ critical, directHit, gcdChoices: Object.freeze([...gcdChoices]) })));
}

export function damageCoefficientsForGcd(
  groups: readonly DamageCoefficientGroup[] | undefined,
  gcd: number,
): DamageCoefficients | undefined {
  const group = groups?.find(entry => entry.gcdChoices.includes(gcd));
  return group && { critical: group.critical, directHit: group.directHit };
}

export function applyHitDamageExpectations(
  baseDamage: number,
  criticalGain: number,
  directHitGain: number,
  coefficients?: DamageCoefficients,
): number {
  return baseDamage * (1 + criticalGain * (coefficients?.critical ?? 1)) *
    (1 + directHitGain * (coefficients?.directHit ?? 1));
}
