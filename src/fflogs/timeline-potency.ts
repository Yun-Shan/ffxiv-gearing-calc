import { jobLevelModifiers, jobSchemas } from "../domain/jobs.ts";
import { getSpeedStat } from "../domain/rules.ts";
import { createCasterAutoPotency } from "./caster-auto.ts";
import { estimateTimelineGcd } from "./gcd.ts";
import type { TimelinePotencyContext } from "./potency-context.ts";
import { createMeleePotency } from "./potency-jobs/melee.ts";
import { createRangedPotency } from "./potency-jobs/ranged.ts";
import { isPresetEligibleJob } from "./preset-eligible-jobs.ts";
import type { FflogsCast, FflogsDamage, FflogsTimeline } from "./report.ts";
import { hasShellPotencyLevel, shellSkillPotency, type ShellPotencySkill } from "./shell-potencies.ts";
import { buildStatusIndex } from "./status-windows.ts";

function snapshot(event: FflogsDamage) {
  return { timestamp: event.snapshotTime ?? event.timestamp, order: event.snapshotOrder ?? event.order };
}

/** Resolve the observed combo from FFLogs' bonus percentage (xivanalysis
 * convention), then apply the correct positional for that combo state. */
function ordinaryPotency(skill: ShellPotencySkill | undefined, event: FflogsDamage, note: (message: string) => void) {
  if (!skill || skill.base === undefined) return undefined;
  const base = skill.base;
  const outsideCombo = skill.positional ?? base;
  if (skill.combo === undefined) return outsideCombo;
  const bonus = event.bonusPercent ?? 0;
  if (!(base > 0 && bonus > 0)) return outsideCombo;
  const variants = [base, skill.combo, skill.positional, skill.comboPositional]
    .filter((value): value is number => value !== undefined && value > 0);
  const byDistance = variants.toSorted((a, b) =>
    Math.abs(100 * (1 - base / a) - bonus - 0.5) - Math.abs(100 * (1 - base / b) - bonus - 0.5));
  const best = byDistance[0]!;
  if (Math.abs(Math.trunc(100 * (1 - base / best)) - bonus) > 1)
    note(`动作 ${event.abilityId} 的奖励百分比与同步档资料有差异，按最接近的技能档判断连击。`);
  return best === skill.combo || best === skill.comboPositional ? skill.comboPositional ?? skill.combo : outsideCombo;
}

function indexTargets(timeline: FflogsTimeline) {
  type Identity = { sourceId: number; sourceInstance?: number; packetId?: number; abilityId: number };
  const source = (row: Identity) => `${row.sourceId}/${row.sourceInstance ?? 1}`;
  const packet = (row: Identity) => `${source(row)}/${row.packetId}`;
  const action = (row: Identity) => `${source(row)}/${row.abilityId}`;
  const byPacket = Map.groupBy(timeline.casts.filter((cast) => cast.packetId !== undefined), packet);
  const byAction = Map.groupBy(timeline.casts, action);
  const enemies = new Set(timeline.fight.enemyActorIds);
  const target = (row: { targetId?: number; targetInstance?: number }) => `${row.targetId}/${row.targetInstance ?? 1}`;
  const group = (row: FflogsDamage) => row.packetId === undefined
    ? `${action(row)}/t${row.snapshotTime ?? row.timestamp}` : `${packet(row)}/${row.abilityId}`;
  const latest = new Map<string, { time: number; targets: Set<string> }>();
  const targets = new WeakMap<FflogsDamage, Set<string>>();
  for (const row of timeline.damage) {
    if (row.tick || row.simulated || !row.targetId || !enemies.has(row.targetId)) continue;
    const key = group(row);
    let hitGroup = latest.get(key);
    if (!hitGroup || row.timestamp - hitGroup.time > 5000) {
      latest.set(key, hitGroup = { time: row.timestamp, targets: new Set() });
    }
    hitGroup.targets.add(target(row));
    targets.set(row, hitGroup.targets);
  }
  function castFor(event: FflogsDamage): FflogsCast | undefined {
    const point = event.snapshotTime ?? event.timestamp;
    if (event.packetId !== undefined) {
      const match = byPacket.get(packet(event))?.findLast((cast) =>
        cast.completedAt <= event.timestamp && event.timestamp - cast.completedAt <= 60_000);
      if (match) return match;
    }
    // Some log formats omit the packet ID. An exact confirmation snapshot
    // can still identify a cast without borrowing an earlier use.
    return byAction.get(action(event))?.findLast((cast) => cast.completedAt === point);
  }
  function areaMultiplier(event: FflogsDamage, falloff: number, note: (message: string) => void) {
    if (falloff === 0 || event.tick || event.simulated) return 1;
    const list = targets.get(event);
    if (!list || list.size <= 1) return 1;
    const cast = castFor(event);
    if (cast && list.has(target(cast))) return target(cast) === target(event) ? 1 : 1 - falloff;
    // This preserves one primary and n-1 secondary hits in aggregate,
    // including multiple distinct hits on the same target (e.g. Barrage).
    note("部分范围攻击的施放记录没有主目标，已按实际目标数分摊主目标威力。");
    return 1 - falloff * (list.size - 1) / list.size;
  }
  return { castFor, areaMultiplier };
}

export function createTimelinePotencyResolver(timeline: FflogsTimeline, level: number) {
  const { jobId, id: player } = timeline.actor;
  if (!isPresetEligibleJob(jobId, level)) {
    // All included actions share the same CRT/DHT/DET factors, so their
    // normalized total is independent of the potency of individual hits.
    return { weightBasis: "factorized" as const, weight: (_event: FflogsDamage) => 1,
      warnings: (): string[] => [], resourceEstimates: (): string[] => [] };
  }
  if (!hasShellPotencyLevel(level))
    throw new Error(`当前 XIV in the Shell 威力资料支持 70、80、90、100 级，缺少 ${jobId} ${level} 级资料。`);
  const warnings = new Set<string>();
  const resources = new Set<string>();
  const note: TimelinePotencyContext["note"] = (message, category) => {
    warnings.add(message);
    if (category === "resource") resources.add(message);
  };
  const status = buildStatusIndex(timeline);
  const { castFor, areaMultiplier } = indexTargets(timeline);
  const context: TimelinePotencyContext = {
    timeline, level, castFor, note,
    ownStatus(id, event, targetId = player) {
      const instance = targetId === player ? 1 : event.targetInstance;
      return status(id, targetId, instance, snapshot(event), true, player)?.stacks ?? 0;
    },
    statusAt(id, targetId, point, instance) {
      return status(id, targetId, instance, point, true, player)?.stacks ?? 0;
    },
  };
  const melee = createMeleePotency(context), ranged = createRangedPotency(context);
  const casterAuto = jobId === "SCH" || jobId === "PCT" ? createCasterAutoPotency(context) : undefined;
  const mod = jobLevelModifiers[level]!;
  const speedStat = getSpeedStat(jobSchemas[jobId]);
  const panel = timeline.combatantInfo?.level === level ? timeline.combatantInfo : undefined;
  let estimate: ReturnType<typeof estimateTimelineGcd>, checked = false;
  function speedFactor(auto: boolean) {
    const stat = auto ? "SKS" : speedStat;
    let speed = stat === "SKS" ? panel?.skillSpeed : panel?.spellSpeed;
    if (speed !== undefined && (!Number.isSafeInteger(speed) || speed < mod.sub)) speed = undefined;
    if (speed === undefined && stat === speedStat) {
      if (!checked) {
        estimate = estimateTimelineGcd(timeline, level);
        checked = true;
      }
      speed = estimate?.estimatedSpeed;
    }
    if (speed === undefined && stat === speedStat)
      note("日志缺少可辨认的速度面板或 GCD，持续伤害和自动攻击采用同步等级的基础速度。");
    return (1000 + Math.floor(130 * ((speed ?? mod.sub) - mod.sub) / mod.div)) / 1000;
  }
  function weight(event: FflogsDamage) {
    const skill = shellSkillPotency(jobId, level, event.abilityId);
    const auto = event.sourceId === player && (event.abilityId === 7 || event.abilityId === 8);
    const standard = auto && casterAuto ? casterAuto() : ordinaryPotency(skill, event, note);
    const rule = melee(event, skill, standard) ?? ranged(event, skill, standard);
    let base = rule?.base ?? standard;
    let speedScaled = rule?.speedScaled ?? (auto && !casterAuto);
    if (jobId === "SCH" && (event.tick || event.simulated)) {
      switch (event.abilityId) {
        case 1_000_189: base = 40; break;
        case 1_001_895: base = level >= 94 ? 85 : 70; break;
        case 1_003_883: base = 140; break;
      }
      speedScaled = true;
    }
    if (base === undefined) throw new Error(`缺少 ${jobId} ${level} 级动作 ${event.abilityId} 的威力资料。`);
    const starry = jobId === "PCT" && context.ownStatus(3685, event) ? 1.05 : 1;
    return base * (rule?.multiplier ?? 1) * starry * (speedScaled ? speedFactor(auto) : 1) *
      areaMultiplier(event, rule?.falloff ?? skill?.falloff ?? 0, note);
  }
  return { weightBasis: "potency" as const, weight, warnings: () => [...warnings],
    resourceEstimates: () => [...resources] };
}
