import { fitRotation } from "./fit.ts";
import { estimateTimelineGcd } from "./gcd.ts";
import { resolveReference } from "./reference.ts";
import { buildRotationReplay } from "./replay.ts";
import type { FflogsTimeline } from "./report.ts";
import { hitFactors, type ReferenceStats } from "./stat-factors.ts";
import { ultimateBoard } from "./ultimate-encounters.ts";

export interface AnalysisOptions {
  /** Used when FFLogs did not record the participant's synced level. */
  level?: number;
  reference?: ReferenceStats;
  /** Measured DET from other ranked samples at this duty, used only by the batch sampler. */
  referenceDetermination?: number;
  referenceDeterminationRange?: readonly [number, number];
}

export function analyzeFflogsTimeline(timeline: FflogsTimeline, options: AnalysisOptions = {}) {
  const jobId = timeline.actor.jobId;
  if (options.level !== undefined && (!Number.isSafeInteger(options.level) || options.level <= 0)) {
    throw new Error("指定的同步等级须为正整数。");
  }
  const recorded = timeline.combatantInfo?.level;
  const encounterLevel = ultimateBoard.find((encounter) => encounter.encounterId === timeline.fight.encounterId)?.level;
  if (recorded && encounterLevel && recorded !== encounterLevel) throw new Error("角色日志等级与该绝境战的同步等级不一致。");
  const known = recorded ?? encounterLevel;
  if (known && options.level && known !== options.level) throw new Error("报告同步等级与所选职业条件不一致。");
  const level = known ?? options.level;
  const levelSource: "actor" | "encounter" | "input" = recorded ? "actor" : encounterLevel ? "encounter" : "input";
  if (!level) throw new Error("日志缺少同步等级，请指定角色在战斗中的实际等级。");
  if (jobId === "BLU" || jobId === "BST") throw new Error("当前模型尚未验证该限定职业的特殊伤害收益。");
  const replay = buildRotationReplay(timeline, level);
  const reference = resolveReference(jobId, level, timeline.combatantInfo,
    timeline.partyCombatantInfo.map(({ info }) => info), replay.observedRates, options.reference,
    options.referenceDetermination, options.referenceDeterminationRange);
  const fit = (stats: ReferenceStats) =>
    fitRotation(jobId, level, stats, replay.prepare(hitFactors(jobId, level, stats)),
      { critical: replay.modifiesCritical, directHit: replay.modifiesDirectHit });
  const { coefficients, validation, validateCoefficients } = fit(reference.stats);
  const sensitivity = { critical: [coefficients.critical, coefficients.critical], directHit: [coefficients.directHit, coefficients.directHit] };
  // Refit at all corners. These are scenario extrema, not a statistical
  // confidence interval for the joint distribution of actions and equipment.
  for (const criticalHit of new Set(reference.ranges.criticalHit)) {
    for (const directHit of new Set(reference.ranges.directHit)) {
      for (const determination of new Set(reference.ranges.determination)) {
        if (criticalHit === reference.stats.criticalHit && directHit === reference.stats.directHit &&
          determination === reference.stats.determination) continue;
        const scenario = fit({ criticalHit, directHit, determination }).coefficients;
        for (const key of ["critical", "directHit"] as const) {
          sensitivity[key][0] = Math.min(sensitivity[key][0]!, scenario[key]);
          sensitivity[key][1] = Math.max(sensitivity[key][1]!, scenario[key]);
        }
      }
    }
  }
  const gcdEstimate = reference.gcd === undefined ? estimateTimelineGcd(timeline, level) : undefined;
  const gcdSource = reference.gcd !== undefined ? "panel" : gcdEstimate ? "estimated" : undefined;
  return { jobId, level, levelSource, gcd: reference.gcd ?? gcdEstimate?.gcd, gcdSource, gcdEstimate, coefficients, reference, validation, validateCoefficients, sensitivity,
    observations: replay.observedRates, diagnostics: replay.diagnostics };
}
