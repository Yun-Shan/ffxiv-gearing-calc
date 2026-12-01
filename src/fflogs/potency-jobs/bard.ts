import type { TimelinePotencyContext } from "../potency-context.ts";
import { bardResourceUses } from "./bard-gauge.ts";
import type { RangedPotency } from "./ranged.ts";
import {
  castPoint, compareEventPoints, damageConfirmationCast, damageSnapshot, hasLanded,
} from "./ranged-events.ts";

// DoT snapshot weights and job damage buffs from XIV in the Shell BRD.ts
// and Potency.ts. Use the actual FFLogs status IDs for periodic ticks.
const causticBite = new Set([1200, 1_001_200, 7406]);
const stormbite = new Set([1201, 1_001_201, 7407]);
const dynamicActions = new Set([7404, 16496, 36977]);
const radiantEncore = [0, 700, 800, 1100] as const;

export function createBardPotency(context: TimelinePotencyContext): RangedPotency {
  const { timeline, level, note, ownStatus, castFor } = context;
  const bard = timeline.actor.id;
  const playerCasts = timeline.casts.filter(({ sourceId }) => sourceId === bard);
  const finales = playerCasts.filter(({ abilityId }) => abilityId === 25785);
  const enemyIds = new Set(timeline.fight.enemyActorIds);
  const confirmedEmpyreal = new Set(timeline.damage.flatMap((event) => {
    if (event.sourceId !== bard || event.abilityId !== 3558 ||
        !enemyIds.has(event.targetId ?? 0) || !hasLanded(event)) return [];
    const cast = castFor(event);
    return cast ? [cast] : [];
  }));
  const castsByPacket = Map.groupBy(playerCasts.filter(({ packetId }) => packetId !== undefined), ({ packetId }) => packetId!);
  for (const event of timeline.damageConfirmations ?? []) {
    if (event.sourceId !== bard || event.abilityId !== 3558 || !enemyIds.has(event.targetId ?? 0)) continue;
    const cast = damageConfirmationCast(event, castsByPacket);
    if (cast) confirmedEmpyreal.add(cast);
  }
  const resource = bardResourceUses(timeline, level, playerCasts, confirmedEmpyreal);

  return (event, _skill, standard) => {
    if (event.sourceId !== bard) return undefined;
    const id = event.abilityId;
    const snapshotAvailable = !event.tick || event.snapshotTime !== undefined;
    let multiplier = snapshotAvailable && ownStatus(125, event, bard) ? 1.15 : 1;
    if (snapshotAvailable && ownStatus(2217, event, bard)) multiplier *= 1.01;
    if (snapshotAvailable && (ownStatus(2964, event, bard) || ownStatus(2722, event, bard))) {
      const point = damageSnapshot(event);
      const finale = finales.findLast((cast) =>
        compareEventPoints(castPoint(cast), point) <= 0 && point.timestamp - cast.completedAt <= 21_000);
      const count = finale && resource.get(finale)?.codaCount;
      if (!count) note("光明神的最终乐章缺少可确认的乐章数，使用合法增伤范围 2%–6% 的中点。", "resource");
      multiplier *= 1 + 0.02 * (count ?? 2);
    }

    if (event.tick) {
      const base = causticBite.has(id) ? 20 : stormbite.has(id) ? 25 : undefined;
      if (base !== undefined) return { base, multiplier, speedScaled: true };
    }
    if (dynamicActions.has(id)) {
      const cast = castFor(event);
      const use = cast && resource.get(cast);
      let base = use?.base;
      if (id === 36977) base = use?.codaCount ? radiantEncore[use.codaCount] : undefined;
      if (use?.estimate) note(use.estimate, "resource");
      if (base === undefined) {
        // The log recorded a hit and therefore the prerequisites held. If
        // the cast itself is absent, use the valid potency range for this hit.
        note("吟游诗人资源攻击缺少对应的施放记录，按该动作的合法威力估算。", "resource");
        base = id === 7404 ? 680 / 3 : id === 36977 ? 2600 / 3 : (level >= 94 ? 420 : 300);
      }
      return { base, multiplier };
    }
    // Refulgent Arrow carries three separately logged damage packets during
    // Barrage, so the resolver treats each of those packets as one hit.
    if ((id === 36974 || id === 16494) && standard !== undefined && ownStatus(128, event, bard)) {
      return { base: standard + (id === 36974 ? 80 : 100), multiplier };
    }
    return multiplier !== 1 ? { multiplier } : undefined;
  };
}
