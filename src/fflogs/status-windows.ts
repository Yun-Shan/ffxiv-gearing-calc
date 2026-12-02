import type { FflogsTimeline } from "./report.ts";

export interface StatusPoint {
  timestamp: number;
  order?: number;
}

interface StatusWindow {
  start: StatusPoint;
  end: StatusPoint;
  sourceId?: number;
  stacks: number;
}

export function comparePoints(left: StatusPoint, right: StatusPoint) {
  return left.timestamp - right.timestamp ||
    (left.order === undefined || right.order === undefined ? 0 : left.order - right.order);
}

export function statusId(abilityId: number) {
  return abilityId >= 1_000_000 ? abilityId - 1_000_000 : abilityId;
}

/** Keep windows separate by both source and recipient, including NPC instances. */
export function buildStatusIndex(timeline: FflogsTimeline, durations?: ReadonlyMap<number, number>) {
  const receivers = new Map<string, Map<number | undefined, StatusWindow[]>>();
  const seenSources = new Set<string>();
  const start = { timestamp: timeline.fight.startTime, order: -1 };
  const fightEnd = timeline.fight.endTime;
  const receiverKey = (id: number, target?: number, instance?: number) => [id, target, instance || 1].join("/");

  function history(receiver: string, sourceId?: number): StatusWindow[] {
    let sources = receivers.get(receiver);
    if (!sources) receivers.set(receiver, sources = new Map());
    let windows = sources.get(sourceId);
    if (!windows) sources.set(sourceId, windows = []);
    return windows;
  }

  const party = new Map(timeline.partyCombatantInfo.map(({ actorId, info }) => [actorId, info]));
  if (timeline.combatantInfo) party.set(timeline.actor.id, timeline.combatantInfo);
  for (const [actorId, info] of party) for (const aura of info.auras) {
    const id = statusId(aura.abilityId);
    if (durations && !durations.has(id)) continue;
    const receiver = receiverKey(id, actorId);
    history(receiver, aura.sourceId).push({
      start, end: { timestamp: Math.min(fightEnd, start.timestamp + (durations?.get(id) ?? Infinity) + 250) },
      stacks: Math.max(1, aura.stacks ?? 1), sourceId: aura.sourceId,
    });
    seenSources.add(receiver + "/" + aura.sourceId);
  }
  for (const status of timeline.statuses) {
    const id = statusId(status.abilityId);
    if (durations && !durations.has(id)) continue;
    const receiver = receiverKey(id, status.targetId, status.targetInstance);
    // Pull auras can omit their source. The first named transition for this
    // recipient supersedes that initial observation, including on removal.
    const unknown = receivers.get(receiver)?.get(undefined)?.at(-1);
    if (unknown?.start === start && comparePoints(unknown.end, status) > 0) unknown.end = status;
    const key = receiver + "/" + status.sourceId;
    const windows = history(receiver, status.sourceId);
    const last = windows.at(-1);
    const previous = last && comparePoints(last.end, status) >= 0 ? last : undefined;
    const remove = status.type === "removebuff" || status.type === "removedebuff";
    const changeStack = status.type.endsWith("stack");
    const duration = status.duration && status.duration > 0 ? status.duration : durations?.get(id);
    const end = changeStack && previous ? previous.end :
      { timestamp: Math.min(fightEnd, status.timestamp + (duration ?? Infinity) + 250) };
    if (previous) previous.end = status;
    else if (remove && !seenSources.has(key) && duration !== undefined &&
        status.timestamp - start.timestamp <= duration + 250) {
      windows.push({ start, end: status, sourceId: status.sourceId, stacks: 1 });
    }
    if (!remove) {
      const stacks = status.stack ?? (changeStack ? Math.max(0,
        (previous?.stacks ?? 0) + (status.type.startsWith("remove") ? -1 : 1)) : 1);
      if (stacks > 0) windows.push({ start: status, end, sourceId: status.sourceId, stacks });
    }
    seenSources.add(key);
  }

  function covering(windows: readonly StatusWindow[], point: StatusPoint, consumes: boolean) {
    let low = 0, high = windows.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      const begin = windows[mid]!.start;
      const change = comparePoints(begin, point);
      if (change < 0 || change === 0 && (!consumes || begin === start)) low = mid + 1;
      else high = mid;
    }
    const window = windows[low - 1];
    return window && comparePoints(window.end, point) >= 0 ? window : undefined;
  }
  return function active(id: number, target: number | undefined, instance: number | undefined,
    point: StatusPoint, consumes = false, sourceId?: number) {
    const sources = receivers.get(receiverKey(id, target, instance));
    if (!sources) return undefined;
    if (sourceId !== undefined) return covering(sources.get(sourceId) ?? [], point, consumes);
    let latest: StatusWindow | undefined;
    for (const windows of sources.values()) {
      const candidate = covering(windows, point, consumes);
      if (candidate && (!latest || comparePoints(latest.start, candidate.start) <= 0)) latest = candidate;
    }
    return latest;
  };
}
