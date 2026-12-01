import type { DamageCoefficients, JobId } from "./types.ts";

export interface JobCoefficientPreset extends DamageCoefficients {
  readonly jobId: JobId;
  readonly level: number;
  readonly gcd: number;
  readonly neutralPreferred?: true;
}

// 由 scripts/experiments/job-coefficients/calibrate.mjs --write 生成。
/** 7.5 系列满级单体循环的装备收益校准，依据与复现见 docs/research/职业系数预设.md。 */
export const jobCoefficientPresets: readonly JobCoefficientPreset[] = [
  { jobId: "WAR", level: 100, gcd: 2.50, critical: 0.8969, directHit: 0.9604 },
  { jobId: "WAR", level: 100, gcd: 2.45, critical: 0.8969, directHit: 0.9457 },
  { jobId: "SCH", level: 100, gcd: 2.40, critical: 1.0155, directHit: 1 },
  { jobId: "SCH", level: 100, gcd: 2.31, critical: 1.0165, directHit: 1 },
  { jobId: "MNK", level: 100, gcd: 1.94, critical: 1.1091, directHit: 1, neutralPreferred: true },
  { jobId: "MNK", level: 100, gcd: 1.93, critical: 1.0864, directHit: 1 },
  { jobId: "DRG", level: 100, gcd: 2.50, critical: 1.0091, directHit: 1 },
  { jobId: "SAM", level: 100, gcd: 2.14, critical: 0.9063, directHit: 1 },
  { jobId: "SAM", level: 100, gcd: 2.08, critical: 0.9053, directHit: 1 },
  { jobId: "MCH", level: 100, gcd: 2.50, critical: 0.9299, directHit: 0.9529 },
  { jobId: "DNC", level: 100, gcd: 2.50, critical: 1.04, directHit: 0.9815 },
  { jobId: "BRD", level: 100, gcd: 2.50, critical: 1.0068, directHit: 0.982 },
  { jobId: "BRD", level: 100, gcd: 2.49, critical: 1.0068, directHit: 0.9819 },
  { jobId: "BRD", level: 100, gcd: 2.48, critical: 1.0066, directHit: 0.9819 },
  { jobId: "PCT", level: 100, gcd: 2.50, critical: 0.9532, directHit: 0.9878 },
  { jobId: "PCT", level: 100, gcd: 2.49, critical: 0.9534, directHit: 0.9867 },
  { jobId: "PCT", level: 100, gcd: 2.48, critical: 0.953, directHit: 0.9857 },
];
