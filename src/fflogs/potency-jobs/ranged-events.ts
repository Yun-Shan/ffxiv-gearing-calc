import type { FflogsCast, FflogsDamage, FflogsDamageConfirmation } from "../report.ts";

export interface EventPoint {
  readonly timestamp: number;
  readonly order?: number;
}

export function compareEventPoints(left: EventPoint, right: EventPoint): number {
  return left.timestamp - right.timestamp ||
    (left.order === undefined || right.order === undefined ? 0 : left.order - right.order);
}

export function damageSnapshot(event: FflogsDamage): EventPoint {
  return event.snapshotTime === undefined ? event : { timestamp: event.snapshotTime, order: event.snapshotOrder };
}

export function castPoint(cast: FflogsCast): EventPoint {
  return { timestamp: cast.completedAt, order: cast.order };
}

export function castForHit(casts: readonly FflogsCast[], hit: FflogsDamage): FflogsCast | undefined {
  const snapshot = damageSnapshot(hit);
  function matches(cast: FflogsCast) {
    return cast.abilityId === hit.abilityId && cast.sourceId === hit.sourceId &&
      cast.completedAt <= snapshot.timestamp && snapshot.timestamp - cast.completedAt <= 5000;
  }
  return (hit.packetId !== undefined
    ? casts.findLast((cast) => cast.packetId === hit.packetId && matches(cast))
    : undefined) ?? casts.findLast(matches);
}

export function hitTarget(event: Pick<FflogsDamage, "targetId" | "targetInstance">) {
  return [event.targetId, event.targetInstance ?? 1].join("/");
}

// Hit type flags come from the FFLogs event format. Normal and critical
// packets, or packets which were partially blocked, still land.
export function hasLanded(event: Pick<FflogsDamage, "hitType">): boolean {
  return event.hitType === undefined || [1, 2, 4, 20].includes(event.hitType);
}

export function damageConfirmationCast(
  event: FflogsDamageConfirmation, castsByPacket: ReadonlyMap<number, readonly FflogsCast[]>,
) {
  if (event.packetId === undefined || event.hitType === undefined || !hasLanded(event)) return undefined;
  return castsByPacket.get(event.packetId)?.findLast((cast) =>
    cast.sourceId === event.sourceId && cast.abilityId === event.abilityId &&
    event.timestamp >= cast.completedAt && event.timestamp - cast.completedAt < 250);
}

export function hitKey(event: FflogsDamage): string {
  // Include the snapshot time even when a packet exists, since IDs are reused.
  const point = damageSnapshot(event);
  return [event.abilityId, event.packetId, point.timestamp, event.sourceInstance ?? 1].join("/");
}
