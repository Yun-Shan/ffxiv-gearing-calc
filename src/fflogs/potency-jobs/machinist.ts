import type { TimelinePotencyContext } from "../potency-context.ts";
import type { FflogsDamage } from "../report.ts";
import { UnreplayableReportError } from "../unreplayable-report.ts";
import { weaponskillIds } from "../weaponskills.generated.ts";
import type { RangedPotency } from "./ranged.ts";
import {
  castPoint, compareEventPoints, damageConfirmationCast, damageSnapshot, hasLanded, hitKey, hitTarget,
  type EventPoint,
} from "./ranged-events.ts";

const wildfireIds = new Set([2878, 16766, 1_000_861]);
const overheatedRequired = new Set([7410, 36978]); // Heat Blast and Blazing Shot
const areaWeaponskills = new Set([2870, 16497, 16499, 25786, 25788, 36981, 36982]);
const batteryTools = new Set([2872, 16500, 25788, 36981]);
const cleanShot = new Set([2873, 7413]);
const deploymentActions = new Set([2864, 16501]);

// XIV in the Shell's pet model uses a 0.89 conversion to player potency.
// The official action data adds Roller Dash and gives Volley Fire 35–70.
const robotPotency = new Map<number, readonly [minimum: number, maximum: number]>([
  [2891, [35, 70]],     // Volley Fire
  [7416, [160, 320]],   // Rook Overload
  [16504, [120, 240]],  // Arm Punch
  [17206, [240, 480]],  // Roller Dash
  [16503, [340, 680]],  // Pile Bunker
  [25787, [390, 780]],  // Crowned Collider
]);

function isTargetedWeaponHit(event: FflogsDamage, enemyIds: ReadonlySet<number>) {
  return !event.tick && enemyIds.has(event.targetId ?? 0) && hasLanded(event) && weaponskillIds.has(event.abilityId);
}

export function createMachinistPotency(context: TimelinePotencyContext): RangedPotency {
  const { timeline, level, note, ownStatus } = context;
  const machinist = timeline.actor.id;
  const queens = new Set(timeline.actors.filter((actor) =>
    actor.petOwner === machinist && actor.gameId === 10490).map(({ id }) => id));
  const enemyIds = new Set(timeline.fight.enemyActorIds);
  const ownCasts = timeline.casts.filter(({ sourceId }) => sourceId === machinist);
  const detonationCasts = ownCasts.filter(({ abilityId }) => abilityId === 16766);
  const wildfireCasts = ownCasts.filter(({ abilityId }) => abilityId === 2878);
  const ownWeaponHits = timeline.damage.filter((event) =>
    event.sourceId === machinist && isTargetedWeaponHit(event, enemyIds));
  const wildfireStatuses = Map.groupBy(timeline.statuses.filter(({ abilityId, sourceId }) =>
    sourceId === machinist && (abilityId === 861 || abilityId === 1_000_861)), hitTarget);

  type BatteryChange = EventPoint & { kind: "gain"; amount: number } |
    EventPoint & { kind: "deploy"; abilityId: number } |
    EventPoint & { kind: "death" };
  const batteryChanges: BatteryChange[] = [];
  for (const cast of ownCasts) {
    if (deploymentActions.has(cast.abilityId))
      batteryChanges.push({ ...castPoint(cast), kind: "deploy", abilityId: cast.abilityId });
  }
  for (const death of timeline.deaths) {
    if (death.actorId === machinist) batteryChanges.push({ ...death, kind: "death" });
  }
  const weaponAction = (event: FflogsDamage) => context.castFor(event) ?? hitKey(event);
  const gainedByHit = new Set<ReturnType<typeof weaponAction>>();
  function gainBattery(point: EventPoint, action: ReturnType<typeof weaponAction>, abilityId: number, bonusPercent?: number) {
    const comboCleanShot = cleanShot.has(abilityId) && (bonusPercent ?? 0) > 0;
    const amount = batteryTools.has(abilityId) ? 20 : comboCleanShot ? 10 : 0;
    if (!amount || gainedByHit.has(action)) return;
    gainedByHit.add(action);
    batteryChanges.push({ ...point, kind: "gain", amount });
  }
  for (const event of ownWeaponHits) {
    // Battery is available on weapon confirmation. Its damage can reach
    // the target after the subsequent deployment has already spent it.
    if (batteryTools.has(event.abilityId) || cleanShot.has(event.abilityId))
      gainBattery(damageSnapshot(event), weaponAction(event), event.abilityId, event.bonusPercent);
  }
  const castsByPacket = Map.groupBy(ownCasts.filter(({ packetId }) => packetId !== undefined), ({ packetId }) => packetId!);
  for (const event of timeline.damageConfirmations ?? []) {
    if (event.sourceId !== machinist || !enemyIds.has(event.targetId ?? 0) ||
        !(batteryTools.has(event.abilityId) || cleanShot.has(event.abilityId))) continue;
    // A successfully calculated, cast-matched attack can grant battery even
    // if the enemy disappears before its later damage application.
    const cast = damageConfirmationCast(event, castsByPacket);
    if (cast) gainBattery(castPoint(cast), cast, event.abilityId, event.bonusPercent);
  }
  const deployments: { point: EventPoint; abilityId: number; gauge: number }[] = [];
  let battery = 0;
  for (const change of batteryChanges.toSorted(compareEventPoints)) {
    if (change.kind === "gain") {
      battery = Math.min(100, battery + change.amount);
    } else {
      if (change.kind === "deploy")
        deployments.push({ point: change, abilityId: change.abilityId, gauge: battery });
      battery = 0;
    }
  }
  const robotInstances = new Map<string, (typeof deployments)[number]>();
  for (const event of timeline.damage) {
    if (event.sourceId === machinist || event.sourceInstance === undefined || !robotPotency.has(event.abilityId)) continue;
    const key = [event.sourceId, event.sourceInstance].join("/");
    if (robotInstances.has(key)) continue;
    const point = damageSnapshot(event);
    const rook = event.abilityId === 2891 || event.abilityId === 7416;
    const deployment = deployments.findLast((entry) =>
      entry.abilityId === (rook ? 2864 : 16501) && compareEventPoints(entry.point, point) <= 0 &&
      point.timestamp - entry.point.timestamp <= 25_000);
    if (deployment) robotInstances.set(key, deployment);
  }

  function wildfirePotency(event: FflogsDamage) {
    const statuses = wildfireStatuses.get(hitTarget(event))?.filter((entry) => compareEventPoints(entry, event) <= 0);
    const applied = statuses?.findLast((entry) =>
      entry.type === "applydebuff" && event.timestamp - entry.timestamp <= 12_000);
    const apply = applied ?? wildfireCasts.findLast((cast) =>
      cast.completedAt <= event.timestamp && event.timestamp - cast.completedAt <= 12_000 &&
      (cast.targetId === undefined || cast.targetId <= 0 || hitTarget(cast) === hitTarget(event)));
    if (!apply) throw new Error("野火命中缺少可匹配的施放或目标状态，无法还原威力。");
    const start = "completedAt" in apply ? apply.completedAt : apply.timestamp;
    const stacks = statuses?.findLast((entry) => entry.type === "applydebuffstack" &&
      entry.timestamp >= start && entry.stack !== undefined && entry.stack >= 2)?.stack;
    if (stacks !== undefined) return Math.min(6, stacks) * (level >= 78 ? 240 : 100);

    const detonated = detonationCasts.findLast((cast) =>
      cast.completedAt >= start && cast.completedAt <= event.timestamp);
    const expired = statuses?.findLast((entry) => entry.type === "removedebuff" && entry.timestamp > start);
    const end = Math.min(event.timestamp, start + 10_000, detonated?.completedAt ?? Infinity, expired?.timestamp ?? Infinity);
    const hits = new Set(ownWeaponHits.filter((hit) => hit.timestamp >= start && hit.timestamp <= end &&
      hitTarget(hit) === hitTarget(event)).map((hit) => hit.packetId ?? weaponAction(hit)));
    // The stack count starts at one; FFLogs usually emits its first change
    // as a refresh by the same packet, followed by explicit counts 2–6.
    return Math.min(6, hits.size) * (level >= 78 ? 240 : 100);
  }

  function petAttack(event: FflogsDamage) {
    const limits = robotPotency.get(event.abilityId);
    if (!limits) return undefined;
    const point = damageSnapshot(event);
    const rook = event.abilityId === 2891 || event.abilityId === 7416;
    const inferred = robotInstances.get([event.sourceId, event.sourceInstance].join("/")) ??
      deployments.findLast((entry) => entry.abilityId === (rook ? 2864 : 16501) &&
        compareEventPoints(entry.point, point) <= 0 && point.timestamp - entry.point.timestamp <= 25_000);
    if (!inferred || inferred.gauge < 50)
      note("炮塔或人偶的起始电量无法从完整动作确认，使用合法电量 50–100 的中点。", "resource");
    const gauge = inferred && inferred.gauge >= 50 ? inferred.gauge : 75;
    return Math.floor((limits[0] + (limits[1] - limits[0]) * (gauge - 50) / 50) * 0.89);
  }

  return (event, _skill, standard) => {
    const abilityId = event.abilityId;
    if (event.sourceId !== machinist) {
      const base = petAttack(event);
      if (base !== undefined) return { base, speedScaled: false };
      if (abilityId === 870 && queens.has(event.sourceId))
        throw new UnreplayableReportError("后式自走人偶记录了技能资料中无可核实威力的通用攻击（870），无法计算该报告。");
      return undefined;
    }
    if (wildfireIds.has(abilityId)) return { base: wildfirePotency(event), speedScaled: false };
    if (abilityId === 1_001_205 || abilityId === 7418)
      return { base: 120, falloff: 0, speedScaled: true }; // Flamethrower
    if (abilityId === 1_001_866 || abilityId === 16499 && event.tick)
      return { base: 50, falloff: 0, speedScaled: true }; // Bioblaster

    // Hypercharge explicitly adds 20 potency to single-target weaponskills.
    if (standard !== undefined && weaponskillIds.has(abilityId) && !areaWeaponskills.has(abilityId) &&
        (overheatedRequired.has(abilityId) || ownStatus(2688, event, machinist))) {
      return { base: standard + 20 };
    }
    return undefined;
  };
}
