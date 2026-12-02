import { jobLevelModifiers, jobSchemas } from "../domain/jobs.ts";
import { calculateGcdTier, getSpeedStat } from "../domain/rules.ts";
import type { JobId } from "../domain/types.ts";
import { hitFactors, type ReferenceStats } from "./stat-factors.ts";

interface Panel extends Partial<ReferenceStats> {
  level?: number;
  skillSpeed?: number;
  spellSpeed?: number;
}

interface Observations { critN: number; critK: number; directN: number; directK: number }
type StatOrigin = "actor" | "input" | "party" | "hits" | "cohort";

function wilson(k: number, n: number): [number, number] {
  const z = 1.95996398454;
  const p = k / n;
  const denominator = 1 + z * z / n;
  const center = (p + z * z / (2 * n)) / denominator;
  const radius = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / denominator;
  return [Math.max(0, center - radius), Math.min(1, center + radius)];
}

export function resolveReference(
  jobId: JobId, level: number, actor: Panel | undefined, party: readonly Panel[],
  observations: Observations, explicit?: ReferenceStats, cohortDetermination?: number,
  cohortRange?: readonly [number, number],
) {
  const mod = jobLevelModifiers[level];
  if (!mod) throw new Error(`不支持 ${level} 级的属性公式。`);
  const origins = {} as Record<keyof ReferenceStats, StatOrigin>;
  const ranges = {} as Record<keyof ReferenceStats, [number, number]>;
  function resolveStat(stat: keyof ReferenceStats): number {
    const floor = stat === "determination" ? mod.main : mod.sub;
    const valid = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= floor;
    function use(value: number, source: StatOrigin, range: [number, number] = [value, value]) {
      origins[stat] = source;
      ranges[stat] = range;
      return value;
    }
    if (explicit) {
      if (!valid(explicit[stat])) throw new Error("指定的参考面板低于同步等级基础值或格式有误。");
      return use(explicit[stat], "input");
    }
    const actual = actor?.[stat];
    if (valid(actual) && actor?.level === level) return use(actual, "actor");
    const observedParty = party.filter((member) => member.level === level).map((member) => member[stat])
      .filter(valid).sort((a, b) => a - b);
    if (stat !== "determination") {
      const crit = stat === "criticalHit";
      const n = crit ? observations.critN : observations.directN;
      const k = crit ? observations.critK : observations.directK;
      if (n >= 30 && Number.isSafeInteger(k) && k >= 0 && k <= n) {
        const baseChance = crit ? 0.05 : 0;
        const toStat = (chance: number) => floor + Math.max(0, Math.round((chance - baseChance) * 1000 * mod.div / (crit ? 200 : 550)));
        const [low, high] = wilson(k, n);
        return use(toStat(k / n), "hits", [toStat(low), toStat(high)]);
      }
    }
    if (!observedParty.length) {
      if (stat === "determination" && valid(cohortDetermination)) {
        const spread = Math.round((cohortDetermination - floor) / 2);
        const range: [number, number] = cohortRange && cohortRange.every(valid) &&
          cohortRange[0] <= cohortDetermination && cohortRange[1] >= cohortDetermination && cohortRange[0] !== cohortRange[1]
          ? [...cohortRange] : [cohortDetermination - spread, cohortDetermination + spread];
        return use(cohortDetermination, "cohort", range);
      }
      throw new Error(`日志缺少可用的 ${stat} 参考值，请提供角色同步后的暴击、直击和信念面板。`);
    }
    const median = observedParty[Math.floor(observedParty.length / 2)]!;
    // With a single uploading player DET is unidentified. Vary the excess over
    // base by ±50% as a sensitivity scenario, not a population interval.
    const halfSpread = Math.round((median - floor) / 2);
    return use(median, "party", [Math.min(observedParty[0]!, median - halfSpread),
      Math.max(observedParty.at(-1)!, median + halfSpread)]);
  }
  const stats: ReferenceStats = {
    criticalHit: resolveStat("criticalHit"), directHit: resolveStat("directHit"), determination: resolveStat("determination"),
  };
  hitFactors(jobId, level, stats);
  const job = jobSchemas[jobId];
  const speedStat = getSpeedStat(job);
  const speed = speedStat === "SKS" ? actor?.skillSpeed : actor?.spellSpeed;
  const gcd = actor?.level === level && Number.isSafeInteger(speed) && speed! >= mod.sub
    ? calculateGcdTier({ [speedStat]: speed }, job, level) : undefined;
  return { stats, origins, ranges, gcd };
}
