import type { JobId } from "../domain/types.ts";
import type { FflogsCast, FflogsDamage, FflogsTimeline } from "./report.ts";
import type { HitFactors } from "./stat-factors.ts";
import { buildStatusIndex, comparePoints, type StatusPoint } from "./status-windows.ts";
import { createTimelinePotencyResolver } from "./timeline-potency.ts";
import { limitBreakIds, weaponskillIds } from "./weaponskills.generated.ts";

// Rates are percentage points. The IDs and mechanics are from Lumina
// Status/Action/ActionTransient, confirmed against the PvE job guides.
const rateStatuses = [
  { id: 786, jobId: "DRG", critical: 10, direct: 0, enemy: false }, // Battle Litany
  { id: 1221, jobId: "SCH", critical: 10, direct: 0, enemy: true }, // Chain Stratagem
  { id: 1825, jobId: "DNC", critical: 20, direct: 20, enemy: false }, // Devilment
  { id: 141, jobId: "BRD", critical: 0, direct: 20, enemy: false }, // Battle Voice
  { id: 2216, jobId: "BRD", critical: 2, direct: 0, enemy: false }, // The Wanderer's Minuet
  { id: 2218, jobId: "BRD", critical: 0, direct: 3, enemy: false }, // Army's Paeon
] as const;

// FFLogs wire hit types, as decoded by xivanalysis's FFLogs event adapter.
const normalHit = 1;
const criticalHit = 2;
const failedHitTypes = new Set([0, 7, 10, 14]); // Miss, dodge, immune, resist

const guaranteedCritical: Partial<Record<JobId, ReadonlySet<number>>> = {
  SAM: new Set([7487, 16486, 25781, 25782, 36966, 36968]),
};
const guaranteedBoth: Partial<Record<JobId, ReadonlySet<number>>> = {
  WAR: new Set([16463, 16465, 25753, 36925]),
  DNC: new Set([25792]),
  PCT: new Set([34678, 34679, 34680]),
  MCH: new Set([36982]),
};
const wildfires = new Set([2878, 16766, 1_000_861]);
const groundDots = new Map([
  [1_000_749, { action: 3639, duration: 15_000 }], // Salted Earth
  [1_000_501, { action: 2270, duration: 18_000 }], // Doton
  [1_002_706, { action: 25837, duration: 15_000 }], // Slipstream
]);
const groundDotActions = new Set([...groundDots.values()].map(({ action }) => action));
const monkFormActions = new Set([53, 25767, 36945]);
const monkChakraSpenders = new Set([25761, 3547, 25763, 16474]); // Steel Peak / Forbidden Chakra, Howling Fist / Enlightenment
const sixSidedStar = 16476;
const monkForms = [107, 110, 2513] as const;
const lifeSurge = [116, 3259] as const;
const statusDurations = new Map([
  [786, 20_000], [1221, 20_000], [1825, 20_000], [141, 20_000], [2216, 45_000], [2218, 45_000],
  [86, 15_000], [1177, 15_000], [851, 5_000], [116, 5_000], [3259, 5_000],
  [107, 30_000], [110, 20_000], [2513, 30_000],
]);

const Ordinary = 0, Guaranteed = 1, Forbidden = 2;
type Mode = typeof Ordinary | typeof Guaranteed | typeof Forbidden;

interface HitProfile {
  critical: Mode;
  direct: Mode;
  // Stored as integer percentage points so sum order cannot split a bucket.
  criticalBonus: number;
  directBonus: number;
}

interface HitBucket extends HitProfile {
  weight: number;
}

type Buckets = Map<string, HitBucket>;

function addWeight(buckets: Buckets, hit: HitProfile, weight: number) {
  const key = `${hit.critical}/${hit.direct}/${hit.criticalBonus}/${hit.directBonus}`;
  const bucket = buckets.get(key);
  if (bucket) bucket.weight += weight;
  else buckets.set(key, { ...hit, weight });
}

function chance(rate: number, bonus: number) {
  return Math.max(0, Math.min(1, rate + bonus / 100));
}

function floorThousandth(value: number) {
  return Math.floor(value * 1000 + 1e-8) / 1000;
}

function guaranteedCritBuff(hit: HitProfile, factors: HitFactors) {
  return floorThousandth(1 + (factors.critMultiplier - 1) * hit.criticalBonus / 100);
}

function guaranteedDirectBuff(hit: HitProfile) {
  return floorThousandth(1 + hit.directBonus / 400);
}

function baseFactor(hit: HitProfile, factors: HitFactors) {
  return factors.detMultiplier + (hit.direct === Guaranteed ? factors.autoDirectBonus : 0);
}

function expectedCrit(hit: HitProfile, factors: HitFactors) {
  if (hit.critical === Guaranteed) return factors.critMultiplier * guaranteedCritBuff(hit, factors);
  if (hit.critical === Forbidden) return 1;
  return 1 + chance(factors.critRate, hit.criticalBonus) * (factors.critMultiplier - 1);
}

function expectedDirect(hit: HitProfile, factors: HitFactors) {
  if (hit.direct === Guaranteed) return 1.25 * guaranteedDirectBuff(hit);
  if (hit.direct === Forbidden) return 1;
  return 1 + chance(factors.directRate, hit.directBonus) / 4;
}

function expectedTotal(buckets: readonly HitBucket[], factors: HitFactors) {
  let sum = 0;
  for (const hit of buckets) {
    sum += hit.weight * baseFactor(hit, factors) * expectedCrit(hit, factors) * expectedDirect(hit, factors);
  }
  return sum;
}

function actionKey(event: FflogsDamage) {
  return `${event.abilityId}/${event.snapshotTime ?? event.timestamp}/${event.packetId ?? ""}`;
}

const monkProcRate = (level: number) => level >= 74 ? 1 : level >= 38 ? 0.8 : 0;

/** Fixed-log rotation estimated at a different pair of CRT/DHT values and DET. */
export function buildRotationReplay(timeline: FflogsTimeline, level: number) {
  const { id: playerId, jobId } = timeline.actor;
  if (jobId === "BLU" || jobId === "BST") {
    throw new Error("FFLogs 时间轴分析暂不支持青魔法师和驯兽师。");
  }
  const ownedSources = [playerId, ...timeline.ownedActorIds];
  const actorIds = new Set(ownedSources);
  const enemyIds = new Set(timeline.fight.enemyActorIds);
  const potency = createTimelinePotencyResolver(timeline, level);
  const usesPotency = potency.weightBasis === "potency";
  const groundCasts = Map.groupBy(
    timeline.casts.filter(({ abilityId }) => groundDotActions.has(abilityId)),
    ({ sourceId, abilityId }) => `${sourceId}/${abilityId}`,
  );
  const monkRate = usesPotency && jobId === "MNK" ? monkProcRate(level) : 0;
  const active = buildStatusIndex(timeline, statusDurations);
  type StatusWindow = NonNullable<ReturnType<typeof active>>;
  const consumption = new Map<StatusWindow, string>();
  const damage = new Map<string, HitBucket>();
  const chakraDamage = new Map<string, HitBucket>();
  const chakraSpends = new Set<string>();
  const chakraActions = new Map<string, Map<string, number>>();
  const forcedChakra = new Set<string>();
  const observedRates = { critN: 0, critK: 0, directN: 0, directK: 0 };
  const warnings: string[] = [];
  const diagnostics = {
    weightBasis: potency.weightBasis,
    damageEvents: 0, totalPotency: usesPotency ? 0 : undefined, petDamageEvents: 0, ignoredTargets: 0,
    simulatedTicks: 0, missingDotSnapshots: 0, missingHitSnapshots: 0,
    excludedNonLandedHits: 0, zeroPotencyEvents: 0, excludedLimitBreak: 0,
    guaranteedCritical: 0, guaranteedDirect: 0, forbiddenCritical: 0, forbiddenDirect: 0,
    criticalBuffEvents: 0, directBuffEvents: 0, mismatchedGuarantees: 0,
    includesChakra: false, chakraGeneratingActions: 0, chakraSpentActions: 0, sixSidedStarActions: 0,
    resourceEstimates: [] as string[],
    warnings,
  };

  function usedBy(window: StatusWindow | undefined, action: string) {
    if (!window) return false;
    const used = consumption.get(window);
    if (used !== undefined) return used === action;
    consumption.set(window, action);
    return true;
  }

  // Landing order and snapshot order can differ. Consume one-shot statuses
  // in snapshot order, sharing the result across a single AoE action.
  const hits = timeline.damage.toSorted((a, b) =>
    (a.snapshotTime ?? a.timestamp) - (b.snapshotTime ?? b.timestamp) ||
    (a.snapshotOrder ?? a.order ?? 0) - (b.snapshotOrder ?? b.order ?? 0));
  for (const event of hits) {
    if (!actorIds.has(event.sourceId)) continue;
    if (event.targetId === undefined || !enemyIds.has(event.targetId)) {
      diagnostics.ignoredTargets++;
      continue;
    }
    if (limitBreakIds.has(event.abilityId)) {
      diagnostics.excludedLimitBreak++;
      continue;
    }
    if (event.hitType !== undefined && failedHitTypes.has(event.hitType)) {
      diagnostics.excludedNonLandedHits++;
      continue;
    }
    const weight = potency.weight(event);
    if (!Number.isFinite(weight) || weight < 0) {
      throw new Error(`FFLogs 技能 ${event.abilityId} 的威力权重无效。`);
    }
    if (weight === 0) {
      diagnostics.zeroPotencyEvents++;
      continue;
    }

    const own = event.sourceId === playerId;
    const targetPoint: StatusPoint = { timestamp: event.timestamp, order: event.order };
    const point: StatusPoint = {
      timestamp: event.snapshotTime ?? event.timestamp,
      order: event.snapshotTime === undefined ? event.order : event.snapshotOrder,
    };
    const skill = event.abilityId;
    const weapon = own && !event.tick && weaponskillIds.has(skill);
    const action = actionKey(event);
    const selfStatus = (id: number) => {
      const exact = active(id, playerId, event.sourceInstance, point, true, playerId);
      if (exact) return exact;
      // These action modifiers can only be applied to their caster. A
      // pre-pull aura can omit its source even though the receiver is known.
      const aura = active(id, playerId, event.sourceInstance, point, true);
      return aura?.sourceId === undefined ? aura : undefined;
    };

    let critical: Mode = Ordinary;
    let direct: Mode = Ordinary;
    if (usesPotency && own && jobId === "MCH" && wildfires.has(skill)) {
      critical = direct = Forbidden;
    } else if (usesPotency && own && !event.tick) {
      if (guaranteedBoth[jobId]?.has(skill) ||
          (weapon && jobId === "WAR" && (selfStatus(86) ||
            ((skill === 3549 || skill === 3550) && selfStatus(1177)))) ||
          (weapon && jobId === "MCH" && usedBy(selfStatus(851), action))) {
        critical = direct = Guaranteed;
      } else if (guaranteedCritical[jobId]?.has(skill) ||
          (weapon && jobId === "DRG" && usedBy(selfStatus(lifeSurge[0]) ?? selfStatus(lifeSurge[1]), action)) ||
          (jobId === "MNK" && monkFormActions.has(skill) && monkForms.some(selfStatus))) {
        critical = Guaranteed;
      }
    }

    let criticalBonus = 0;
    let directBonus = 0;
    let observedCriticalBuff = false;
    let observedDirectBuff = false;
    if (critical !== Forbidden || direct !== Forbidden) {
      const ground = event.tick ? groundDots.get(skill) : undefined;
      let groundCast: FflogsCast | undefined;
      if (ground) {
        groundCast = groundCasts.get(`${event.sourceId}/${ground.action}`)?.findLast(({ completedAt, order }) =>
          comparePoints({ timestamp: completedAt, order }, targetPoint) <= 0 &&
          event.timestamp - completedAt <= ground.duration + 500);
      }
      const sourcePoint = groundCast ? { timestamp: groundCast.completedAt, order: groundCast.order } : point;
      const snapshotted = !event.tick || event.snapshotTime !== undefined || groundCast !== undefined;
      if (!snapshotted) diagnostics.missingDotSnapshots++;
      for (const { id, jobId: applyingJob, critical: crit, direct: dh, enemy } of rateStatuses) {
        // Ground effects freeze source buffs when placed and use each tick
        // for target debuffs. Other DoTs freeze both on application.
        const ratePoint = enemy ? (ground ? targetPoint : point) : sourcePoint;
        if (!snapshotted && !(enemy && ground)) continue;
        const recipient = enemy ? event.targetId : event.sourceId;
        const instance = enemy ? event.targetInstance : event.sourceInstance;
        const window = active(id, recipient, instance, ratePoint);
        if (!window) continue;
        observedCriticalBuff ||= crit !== 0;
        observedDirectBuff ||= dh !== 0;
        if (!usesPotency || jobId !== applyingJob) continue;
        const fromOwner = window.sourceId !== undefined && actorIds.has(window.sourceId) ||
          ownedSources.some((sourceId) => active(id, recipient, instance, ratePoint, false, sourceId));
        if (fromOwner) {
          criticalBonus += crit;
          directBonus += dh;
        }
      }
    }
    const hit = { critical, direct, criticalBonus, directBonus };
    const isCrit = event.hitType === criticalHit;
    const observedHit = event.hitType === normalHit || isCrit;
    addWeight(damage, hit, weight);

    diagnostics.damageEvents++;
    if (diagnostics.totalPotency !== undefined) diagnostics.totalPotency += weight;
    if (!event.tick && event.snapshotTime === undefined) diagnostics.missingHitSnapshots++;
    if (!own) diagnostics.petDamageEvents++;
    if (event.simulated && event.tick) diagnostics.simulatedTicks++;
    if (critical === Guaranteed) diagnostics.guaranteedCritical++;
    if (direct === Guaranteed) diagnostics.guaranteedDirect++;
    if (critical === Forbidden) diagnostics.forbiddenCritical++;
    if (direct === Forbidden) diagnostics.forbiddenDirect++;
    if (critical !== Forbidden && criticalBonus > 0) diagnostics.criticalBuffEvents++;
    if (direct !== Forbidden && directBonus > 0) diagnostics.directBuffEvents++;
    if (observedHit && !event.simulated && ((critical === Guaranteed && !isCrit) ||
        (direct === Guaranteed && !event.directHit))) diagnostics.mismatchedGuarantees++;

    if (own && !event.tick && !event.simulated && observedHit) {
      if (critical === Ordinary && !observedCriticalBuff) {
        observedRates.critN++;
        if (isCrit) observedRates.critK++;
      }
      if (direct === Ordinary && !observedDirectBuff) {
        observedRates.directN++;
        if (event.directHit) observedRates.directK++;
      }
    }
    if (monkRate > 0 && own && !event.tick) {
      if (monkChakraSpenders.has(skill)) {
        chakraSpends.add(action);
        addWeight(chakraDamage, hit, weight);
      } else if (skill === sixSidedStar) {
        diagnostics.sixSidedStarActions++;
      } else if (weapon && critical === Guaranteed) {
        forcedChakra.add(action);
      } else if (weapon && critical === Ordinary) {
        let targets = chakraActions.get(action);
        if (!targets) {
          targets = new Map();
          chakraActions.set(action, targets);
        }
        targets.set(`${event.targetId}/${event.targetInstance || 1}`, criticalBonus);
      }
    }
  }

  if (damage.size === 0) throw new Error("所选角色没有可分析的对敌伤害。");
  const chakraPatterns = new Map<string, { bonuses: number[]; count: number }>();
  for (const [action, targets] of chakraActions) {
    if (forcedChakra.has(action)) continue;
    const bonuses = [...targets.values()].sort((a, b) => a - b);
    const key = bonuses.join("/");
    const previous = chakraPatterns.get(key);
    if (previous) previous.count++;
    else chakraPatterns.set(key, { bonuses, count: 1 });
    diagnostics.chakraGeneratingActions++;
  }
  diagnostics.chakraSpentActions = chakraSpends.size;
  diagnostics.includesChakra = chakraPatterns.size > 0 && chakraSpends.size > 0;
  if (diagnostics.missingDotSnapshots) {
    warnings.push(`${diagnostics.missingDotSnapshots} 跳持续伤害缺少施加时间，按无暴直率增益计算。`);
  }
  if (diagnostics.missingHitSnapshots) {
    warnings.push(`${diagnostics.missingHitSnapshots} 次直接伤害缺少快照，按落地时间计算增益。`);
  }
  if (diagnostics.mismatchedGuarantees) {
    warnings.push(`${diagnostics.mismatchedGuarantees} 次日志命中与当前 PvE 必暴或必直规则不一致。`);
  }
  if (monkRate > 0) {
    warnings.push(diagnostics.includesChakra
      ? "武僧按战技暴击期望估计新增斗气，实际溢出、段尾和六合星导脚耗气未重排。"
      : "武僧缺少可估计的斗气消耗，当前结果使用固定动作数。");
  }
  warnings.push(...potency.warnings());
  diagnostics.resourceEstimates = [...potency.resourceEstimates()];

  function expectedChakra(factors: HitFactors) {
    let sum = 0;
    for (const { bonuses, count } of chakraPatterns.values()) {
      let noCritical = 1;
      for (const bonus of bonuses) noCritical *= 1 - chance(factors.critRate, bonus);
      sum += count * (1 - noCritical);
    }
    return sum * monkRate;
  }

  const weights = [...damage.values()];
  const spenderWeights = [...chakraDamage.values()];
  function prepare(anchor: HitFactors) {
    const anchorChakra = expectedChakra(anchor);
    function expectedDamage(factors: HitFactors) {
      const fixedRotation = expectedTotal(weights, factors);
      if (!diagnostics.includesChakra) return fixedRotation;
      const chakraDelta = expectedChakra(factors) - anchorChakra;
      return fixedRotation + chakraDelta * expectedTotal(spenderWeights, factors) / (5 * chakraSpends.size);
    }
    return { expectedDamage };
  }

  return {
    prepare,
    expectedDamage: (factors: HitFactors, anchor: HitFactors) => prepare(anchor).expectedDamage(factors),
    observedRates,
    diagnostics,
    modifiesCritical: diagnostics.guaranteedCritical > 0 || diagnostics.forbiddenCritical > 0 ||
      diagnostics.criticalBuffEvents > 0 || diagnostics.includesChakra,
    modifiesDirectHit: diagnostics.guaranteedDirect > 0 || diagnostics.forbiddenDirect > 0 ||
      diagnostics.directBuffEvents > 0,
  };
}
