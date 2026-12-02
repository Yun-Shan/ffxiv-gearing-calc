import { jobLevelModifiers, jobSchemas } from "../domain/jobs.ts";
import { calculateEffects } from "../domain/rules.ts";
import type { JobId } from "../domain/types.ts";

export interface HitFactors {
  critRate: number;
  critMultiplier: number;
  directRate: number;
  detMultiplier: number;
  autoDirectBonus: number;
}

export interface ReferenceStats {
  criticalHit: number;
  directHit: number;
  determination: number;
}

export function hitFactors(jobId: JobId, level: number, stats: ReferenceStats): HitFactors {
  const modifier = jobLevelModifiers[level];
  if (!modifier) throw new Error(`不支持 ${level} 级的属性公式。`);
  const { criticalHit: CRT, directHit: DHT, determination: DET } = stats;
  if (![CRT, DHT, DET].every(Number.isSafeInteger) || CRT < modifier.sub || DHT < modifier.sub || DET < modifier.main) {
    throw new Error("参考面板须为达到该等级基础值的整数。");
  }
  const effects = calculateEffects({ job: jobSchemas[jobId], level, stats: { CRT, DHT, DET }, clanIndex: 0, weaponDamage: 100 });
  return {
    critRate: effects.crtChance, critMultiplier: effects.crtDamage,
    directRate: effects.dhtChance, detMultiplier: effects.detDamage,
    autoDirectBonus: Math.floor(140 * (DHT - modifier.sub) / modifier.div) / 1000,
  };
}
