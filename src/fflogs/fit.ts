import { COEFFICIENT_SCALE, MAX_DAMAGE_COEFFICIENT } from "../domain/damage-coefficients.ts";
import { jobLevelModifiers } from "../domain/jobs.ts";
import type { DamageCoefficients, JobId } from "../domain/types.ts";
import { hitFactors, type HitFactors, type ReferenceStats } from "./stat-factors.ts";

export interface RotationResponse {
  expectedDamage(factors: HitFactors): number;
}

interface FittedAxes { critical: boolean; directHit: boolean }

interface Sample {
  panelKey: string;
  critGain: number;
  directGain: number;
  logDet: number;
  logDamage: number;
}

const bounds = (value: number) => Math.max(0, Math.min(MAX_DAMAGE_COEFFICIENT, value));
const round = (value: number) => Math.round(value * COEFFICIENT_SCALE) / COEFFICIENT_SCALE;

function projected(sample: Sample, { critical, directHit }: DamageCoefficients) {
  return sample.logDet + Math.log1p(critical * sample.critGain) + Math.log1p(directHit * sample.directGain);
}

function errors(center: Sample, samples: Sample[], weights: DamageCoefficients) {
  const baseline = projected(center, weights) - center.logDamage;
  let squared = 0;
  let maximum = 0;
  let bestDamage = -Infinity;
  let selected = samples[0]!;
  let bestProjection = -Infinity;
  for (const sample of samples) {
    const projection = projected(sample, weights);
    const residual = projection - sample.logDamage - baseline;
    squared += residual ** 2;
    maximum = Math.max(maximum, Math.abs(residual));
    bestDamage = Math.max(bestDamage, sample.logDamage);
    if (projection > bestProjection) {
      selected = sample;
      bestProjection = projection;
    }
  }
  return { rmsPercent: 100 * Math.sqrt(squared / samples.length), maxPercent: 100 * maximum,
    selectionLossPercent: -100 * Math.expm1(selected.logDamage - bestDamage) };
}

// Fit relative log damage around this rotation's own center. The two columns
// are the exact derivatives of log(1 + coefficient * gain) minus its center.
function solve(center: Sample, samples: Sample[], axes: FittedAxes): DamageCoefficients {
  let weights = { critical: 1, directHit: 1 };
  if (!axes.critical && !axes.directHit) return weights;
  let loss = errors(center, samples, weights).rmsPercent;
  for (let iteration = 0; iteration < 20 && loss > 1e-12; iteration++) {
    const baseline = projected(center, weights) - center.logDamage;
    let cc = 0, cd = 0, dd = 0, cr = 0, dr = 0;
    for (const sample of samples) {
      const c = sample.critGain / (1 + weights.critical * sample.critGain) -
        center.critGain / (1 + weights.critical * center.critGain);
      const d = sample.directGain / (1 + weights.directHit * sample.directGain) -
        center.directGain / (1 + weights.directHit * center.directGain);
      const r = projected(sample, weights) - sample.logDamage - baseline;
      cc += c * c; cd += c * d; dd += d * d; cr += c * r; dr += d * r;
    }
    // A provably common multiplier has coefficient exactly one. Constrain
    // that coordinate before solving so a residual on the other cannot move it.
    let deltaC = 0, deltaD = 0;
    if (axes.critical && axes.directHit) {
      const determinant = cc * dd - cd * cd;
      if (!(determinant > 0)) throw new Error("采样面板无法分别识别暴击和直击收益。");
      deltaC = (dd * cr - cd * dr) / determinant;
      deltaD = (cc * dr - cd * cr) / determinant;
    } else if (axes.critical && cc > 0) deltaC = cr / cc;
    else if (axes.directHit && dd > 0) deltaD = dr / dd;
    else throw new Error("采样面板不足以识别该职业的属性收益。");
    let improved = false;
    for (let step = 1; step >= 1 / 256; step /= 2) {
      const next = { critical: bounds(weights.critical - step * deltaC), directHit: bounds(weights.directHit - step * deltaD) };
      const nextLoss = errors(center, samples, next).rmsPercent;
      if (nextLoss < loss - 1e-13) {
        weights = next;
        loss = nextLoss;
        improved = true;
        break;
      }
    }
    if (!improved) break;
  }
  return { critical: round(weights.critical), directHit: round(weights.directHit) };
}

export function fitRotation(jobId: JobId, level: number, reference: ReferenceStats, rotation: RotationResponse,
  axes: FittedAxes = { critical: true, directHit: true }) {
  const { div, sub, main } = jobLevelModifiers[level]!;
  // 54 is one high materia step at level 100. Scale perturbations to the
  // level divisor so the probability range remains comparable when synced.
  const step = Math.max(1, Math.round(54 * div / jobLevelModifiers[100]!.div));
  function sample(c: number, d: number, e: number): Sample {
    const stats = {
      criticalHit: Math.max(sub, reference.criticalHit + Math.round(c * step)),
      directHit: Math.max(sub, reference.directHit + Math.round(d * step)),
      determination: Math.max(main, reference.determination + Math.round(e * step)),
    };
    const factors = hitFactors(jobId, level, stats);
    const damage = rotation.expectedDamage(factors);
    if (!(damage > 0 && Number.isFinite(damage))) throw new Error("时间轴伤害期望须为正且有限。");
    return { panelKey: `${stats.criticalHit}/${stats.directHit}/${stats.determination}`,
      critGain: factors.critRate * (factors.critMultiplier - 1), directGain: factors.directRate / 4,
      logDet: Math.log(factors.detMultiplier), logDamage: Math.log(damage) };
  }
  const center = sample(0, 0, 0);
  const training = new Map<string, Sample>();
  function budgetSample(c: number, d: number, extra = 0): Sample | undefined {
    const dc = Math.max(sub - reference.criticalHit, c * step);
    const dd = Math.max(sub - reference.directHit, d * step);
    const de = extra * step - dc - dd;
    return reference.determination + de >= main ? sample(dc / step, dd / step, de / step) : undefined;
  }
  for (const c of [-4, -2, 0, 2, 4]) for (const d of [-4, -2, 0, 2, 4]) {
    for (const extra of [-1, 0, 1]) {
      const point = budgetSample(c, d, extra);
      if (point) training.set(point.panelKey, point);
    }
  }
  const holdoutByPanel = new Map<string, Sample>();
  for (const c of [-5, -1, 3, 5]) for (const d of [-3, -1, 1, 3]) {
    // Keep the total budget fixed, even at the base-stat floor.
    const point = budgetSample(c, d);
    if (point && !training.has(point.panelKey)) holdoutByPanel.set(point.panelKey, point);
  }
  const holdout = [...holdoutByPanel.values()];
  if (!holdout.length) throw new Error("给定面板的副属性预算不足以验证拟合。");
  const coefficients = solve(center, [...training.values()], axes);
  return { coefficients, validateCoefficients: (pair: DamageCoefficients) => errors(center, holdout, pair), validation: {
    count: holdout.length, corrected: errors(center, holdout, coefficients),
    neutral: errors(center, holdout, { critical: 1, directHit: 1 }),
  } };
}
