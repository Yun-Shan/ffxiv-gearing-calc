import type { TimelinePotencyContext } from "../potency-context.ts";
import type { RangedPotency } from "./ranged.ts";
import { castPoint, compareEventPoints, damageSnapshot } from "./ranged-events.ts";

// Ordinary damage modifiers from XIV in the Shell Potency.ts. The internal
// technical finish IDs are the buff-application actions in Lumina Action.
const standardFinish = new Map([[16191, 1.02], [16192, 1.05], [36984, 1.05]]);
const technicalFinish = new Map([
  [16193, 1.01], [16194, 1.02], [16195, 1.03], [16196, 1.05],
  [33215, 1.01], [33216, 1.02], [33217, 1.03], [33218, 1.05],
]);

export function createDancerPotency({ timeline, note, ownStatus }: TimelinePotencyContext): RangedPotency {
  const dancer = timeline.actor.id;
  const casts = timeline.casts.filter(({ sourceId }) => sourceId === dancer);
  const selfApplications = timeline.statuses.filter(({ sourceId, targetId, type }) =>
    sourceId === dancer && targetId === dancer && (type === "applybuff" || type === "refreshbuff"));

  function finishModifiers(id: number, values: ReadonlyMap<number, number>) {
    return selfApplications.filter(({ abilityId }) => abilityId === id || abilityId === id + 1_000_000)
      .map((application) => {
        const fromSource = values.get(application.extraAbilityId ?? 0);
        const cast = casts.findLast((entry) =>
          values.has(entry.abilityId) && compareEventPoints(castPoint(entry), application) <= 0 &&
          application.timestamp - entry.completedAt < 1500);
        return { application, multiplier: fromSource ?? (cast && values.get(cast.abilityId)) };
      });
  }
  const standard = finishModifiers(1821, standardFinish);
  const technical = finishModifiers(1822, technicalFinish);

  return (event) => {
    if (event.sourceId !== dancer) return undefined;
    const point = damageSnapshot(event);
    let multiplier = 1;
    if (ownStatus(1821, event, dancer)) {
      const bonus = standard.findLast(({ application }) => compareEventPoints(application, point) <= 0)?.multiplier;
      if (bonus === undefined) note("标准舞步结束缺少舞步来源，使用合法加成范围 2%–5% 的中点。", "resource");
      multiplier *= bonus ?? 1.035;
    }
    if (ownStatus(1822, event, dancer)) {
      const bonus = technical.findLast(({ application }) => compareEventPoints(application, point) <= 0)?.multiplier;
      if (bonus === undefined) note("技巧舞步结束缺少舞步来源，使用合法加成范围 1%–5% 的中点。", "resource");
      multiplier *= bonus ?? 1.03;
    }
    // The zero-step Technical Finish definition registers twice upstream.
    // All finishes share the official 60% falloff.
    const falloff = event.abilityId === 16004 ? 0.6 : undefined;
    return multiplier !== 1 || falloff !== undefined ? { multiplier, falloff } : undefined;
  };
}
