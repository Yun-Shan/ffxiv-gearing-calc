import { jobLevelModifiers, jobSchemas } from "../domain/jobs.ts";
import { combatGcdModifier } from "../domain/gcd.ts";
import { calculateGcdTier, getSpeedStat } from "../domain/rules.ts";
import { gcdActions, speedStatusModifiers } from "./gcd-actions.generated.ts";
import type { FflogsTimeline } from "./report.ts";

/** xivanalysis groups jittered intervals into 45 ms buckets and takes the
 * weighted mean of the modal bucket and its two neighbours on each side. */
function modalInterval(values: readonly number[]) {
  const counts = new Map<number, number>();
  for (const value of values) {
    const bucket = Math.floor(value / 45);
    counts.set(bucket, (counts.get(bucket) ?? 0) + 1);
  }
  let mode = 0, peak = 0;
  for (const [bucket, count] of counts) if (count > peak) { mode = bucket; peak = count; }
  let sum = 0, weight = 0;
  for (let bucket = mode - 2; bucket <= mode + 2; bucket++) {
    const count = counts.get(bucket) ?? 0;
    sum += count * (bucket * 45 + 22);
    weight += count;
  }
  const center = sum / weight;
  // Use the actual timestamps within the modal neighbourhood. Averaging
  // bucket midpoints alone can move an otherwise identical rotation a tier.
  const cluster = values.filter((ms) => Math.abs(center - ms) <= 90);
  return { ms: cluster.reduce((total, ms) => total + ms, 0) / cluster.length, weight: cluster.length };
}

interface CastMeasurement { normalized: number; base: number; duration: number; haste: number }

function speedTierFromCastTime(measurements: CastMeasurement[]) {
  const counts = new Map<number, number>();
  for (const { normalized } of measurements) {
    const bucket = Math.floor(normalized / 5);
    counts.set(bucket, (counts.get(bucket) ?? 0) + 1);
  }
  let mode = 0, weight = 0;
  for (const [bucket, count] of counts) {
    const adjacent = count + (counts.get(bucket - 1) ?? 0) + (counts.get(bucket + 1) ?? 0);
    if (adjacent > weight) { mode = bucket; weight = adjacent; }
  }
  if (weight < 5 || weight < measurements.length * 0.55) return undefined;
  const cluster = measurements.filter((m) => Math.abs(Math.floor(m.normalized / 5) - mode) <= 1);
  const baseMs = cluster.reduce((sum, m) => sum + m.normalized, 0) / cluster.length;
  const near = Math.round(1000 * (1 - baseMs / 2500));
  let best = 0, bestLoss = Infinity;
  for (let q = Math.max(0, near - 6); q <= Math.max(0, near + 6); q++) {
    let loss = 0;
    for (const { duration, base, haste } of cluster) {
      const model = Math.floor(Math.floor(base * (1000 - q) / 1000) * haste + 1e-7);
      loss += Math.abs(model - duration);
    }
    if (loss < bestLoss) { bestLoss = loss; best = q; }
  }
  if (bestLoss > cluster.length * 2) return undefined;
  return { q: best, weight, baseMs };
}

export function estimateTimelineGcd(timeline: FflogsTimeline, level: number) {
  const { id: actorId, jobId } = timeline.actor;
  const job = jobSchemas[jobId];
  const mod = jobLevelModifiers[level];
  if (!mod) return undefined;
  const speedStat = getSpeedStat(job);
  // MNK/NIN have always-on traits. SAM/VPR acquire their sustained haste
  // in combat, so undo it only during its recorded windows here.
  const sustained = combatGcdModifier(jobId, level, job.gcdModifier) / 100;
  const trait = jobId === "MNK" || jobId === "NIN" ? sustained : 1;
  const localId = (wire: number) => wire >= 1_000_000 ? wire - 1_000_000 : wire;
  const active = new Set<number>();
  for (const aura of timeline.combatantInfo?.auras ?? []) active.add(localId(aura.abilityId));
  const statusChanges = timeline.statuses.filter((event) => event.targetId === actorId &&
    (event.type === "applybuff" || event.type === "refreshbuff" || event.type === "removebuff"));
  const actions = timeline.casts.filter((cast) => cast.sourceId === actorId && gcdActions.has(cast.abilityId));
  const intervals: number[] = [];
  const measurements: CastMeasurement[] = [];
  let statusIndex = 0;
  for (let i = 0; i < actions.length; i++) {
    const previous = actions[i]!;
    const action = gcdActions.get(previous.abilityId)!;
    if (action.speed !== speedStat) continue;
    while (statusIndex < statusChanges.length && statusChanges[statusIndex]!.timestamp < previous.timestamp) {
      const status = statusChanges[statusIndex++]!;
      const id = localId(status.abilityId);
      if (status.type === "removebuff") active.delete(id);
      else active.add(id);
    }
    // Army's Paeon and Army's Muse have a variable speed bonus.
    if (jobId === "BRD" && (active.has(2214) || active.has(1932))) continue;
    let haste = trait;
    for (const id of active) {
      if ((id === 1299 && jobId === "SAM") || (id === 3669 && jobId === "VPR")) haste *= sustained;
      else haste *= speedStatusModifiers.get(id) ?? 1;
    }
    const base = jobId === "SAM" && level < 74 && action.cast === 1300 ? 1800 : action.cast;
    if (base > 0 && previous.castDuration && previous.castDuration > 0) {
      const normalized = previous.castDuration * 2500 / base / haste;
      if (normalized >= 1400 && normalized <= 2505) {
        measurements.push({ normalized, base, duration: previous.castDuration, haste });
      }
    }
    const next = actions[i + 1];
    if (!next) break;
    const longCast = previous.completedAt > previous.timestamp && action.cast >= 2500;
    const scale = (longCast ? Math.max(action.cast, action.recast) : action.recast) / 2500;
    const ms = (next.timestamp - previous.timestamp - (longCast && action.cast >= action.recast ? 100 : 0)) / scale / haste;
    // Skip downtime, interrupted queues and mechanics with an unrelated recast.
    if (ms >= 1400 && ms <= 2750) intervals.push(ms);
  }
  const castTier = speedTierFromCastTime(measurements.filter(({ haste }) => haste === trait)) ??
    speedTierFromCastTime(measurements);
  if (castTier) {
    const speed = mod.sub + Math.ceil(castTier.q * mod.div / 130);
    return { gcd: calculateGcdTier({ [speedStat]: speed }, job, level), method: "cast-duration" as const,
      sampleCount: measurements.length, modalCount: castTier.weight, baseMs: Math.round(castTier.baseMs), estimatedSpeed: speed };
  }
  if (intervals.length < 12) return undefined;
  const { ms, weight } = modalInterval(intervals);
  if (weight < 12 || weight < intervals.length * 0.35 || ms > 2560) return undefined;
  const baseMs = Math.min(ms + (trait < 1 ? 5 / trait : 0), 2500);
  const speed = mod.sub + Math.round((2500 - baseMs) * mod.div / 325);
  return { gcd: calculateGcdTier({ [speedStat]: speed }, job, level), method: "cast-interval" as const,
    sampleCount: intervals.length, modalCount: weight, baseMs: Math.round(ms), estimatedSpeed: speed };
}
