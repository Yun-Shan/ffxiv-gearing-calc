import type { FflogsCast, FflogsTimeline } from "../report.ts";
import { castPoint } from "./ranged-events.ts";

const songActions = new Set([114, 116, 3559]);
const wanderersMinuet = 3559;
const empyrealArrow = 3558;
const pitchPerfect = 7404;
const apexArrow = 16496;
const blastArrow = 25784;
const radiantFinale = 25785;
const radiantEncore = 36977;
const pitchPotency = [0, 100, 220, 360] as const;
const codaBits = new Map([[114, 1], [116, 2], [3559, 4]]);

interface ResourceUse {
  base?: number;
  codaCount?: number;
  estimate?: string;
}

// xivanalysis identifies the BRD fields. In the current 7.5 FFLogs packets,
// a Pitch Perfect cast clears byte 2 of data2 and Apex Arrow clears byte 1.
// Compare the packets immediately before and after both spends.
function readBardGauge(row: NonNullable<FflogsTimeline["gaugeUpdates"]>[number]) {
  const soulVoice = row.data2 >>> 24 & 0xff;
  const repertoire = row.data2 >>> 16 & 0xff;
  const song = row.data3 >>> 8 & 0x0f;
  const coda = row.data3 >>> 12 & 0x0f;
  if ((row.data1 & 0xff) !== 23 || soulVoice > 100 || soulVoice % 5 !== 0 ||
      repertoire > 4 || coda > 7) return undefined;
  return { soulVoice, pitch: song === 0x0f ? repertoire : 0, coda };
}

function countCodas(bits: number) {
  return Number(Boolean(bits & 1)) + Number(Boolean(bits & 2)) + Number(Boolean(bits & 4));
}

// One state per (Soul Voice/5, Pitch Perfect stacks). The fixed 80% song
// proc rate and known Empyreal Arrow triggers never use observed damage.
function startingDistribution(gaugeUnits = 0, pitch = 0) {
  const distribution = new Float64Array(84);
  distribution[gaugeUnits * 4 + pitch] = 1;
  return distribution;
}

function addRepertoire(distribution: Float64Array, soulVoiceUnlocked: boolean, minuet: boolean, probability: number) {
  const next = new Float64Array(distribution.length);
  for (const [index, mass] of distribution.entries()) {
    if (!mass) continue;
    const gauge = Math.min(20, Math.floor(index / 4) + Number(soulVoiceUnlocked));
    const pitch = Math.min(3, index % 4 + Number(minuet));
    next[index] += mass * (1 - probability);
    next[gauge * 4 + pitch] += mass * probability;
  }
  return next;
}

function resetPitch(distribution: Float64Array) {
  const next = new Float64Array(distribution.length);
  for (const [index, mass] of distribution.entries()) next[index - index % 4] += mass;
  return next;
}

function consume(
  distribution: Float64Array, minimum: number, soulVoice: boolean, potencyAt: (amount: number) => number,
) {
  let mass = 0;
  let expected = 0;
  const next = new Float64Array(distribution.length);
  for (const [index, weight] of distribution.entries()) {
    const amount = soulVoice ? Math.floor(index / 4) : index % 4;
    if (amount < minimum || !weight) continue;
    expected += potencyAt(amount) * weight;
    mass += weight;
    next[soulVoice ? index % 4 : index - amount] += weight;
  }
  if (mass > 0) {
    for (let index = 0; index < next.length; index++) next[index] /= mass;
    return { base: expected / mass, next };
  }
  // A missing proc opportunity or prepull condition can contradict the
  // visible action. All allowed resource states remain possible here.
  const maximum = soulVoice ? 20 : 3;
  let fallback = 0;
  for (let amount = minimum; amount <= maximum; amount++) fallback += potencyAt(amount);
  return { base: fallback / (maximum - minimum + 1), next: soulVoice ? resetSoulVoice(distribution) : resetPitch(distribution) };
}

function resetSoulVoice(distribution: Float64Array) {
  const next = new Float64Array(distribution.length);
  for (const [index, mass] of distribution.entries()) next[index % 4] += mass;
  return next;
}

export function bardResourceUses(
  timeline: FflogsTimeline, level: number, casts: readonly FflogsCast[],
  confirmedEmpyreal: ReadonlySet<FflogsCast>,
): ReadonlyMap<FflogsCast, ResourceUse> {
  const bard = timeline.actor.id;
  const uses = new Map<FflogsCast, ResourceUse>();
  const gaugeRows = timeline.gaugeUpdates ?? [];
  let distribution = startingDistribution();
  let coda = 0, consumedCoda: number | undefined;
  let song = 0, end = -Infinity, nextTick = Infinity;
  let gaugeIndex = 0;
  let previousDeath = -Infinity, deathIndex = 0;
  const deaths = timeline.deaths.filter(({ actorId }) => actorId === bard);
  const blastReady = timeline.statuses.filter(({ sourceId, targetId, abilityId, type }) =>
    sourceId === bard && targetId === bard && (abilityId === 2692 || abilityId === 1_002_692) &&
    (type === "applybuff" || type === "refreshbuff"));
  const blastCasts = casts.filter(({ abilityId }) => abilityId === blastArrow);

  function tickThrough(timestamp: number) {
    while (nextTick < end && nextTick < timestamp) {
      distribution = addRepertoire(distribution, level >= 80, song === wanderersMinuet, 0.8);
      nextTick += 3000;
    }
  }

  for (const cast of casts) {
    const id = cast.abilityId;
    const point = castPoint(cast);
    while (deathIndex < deaths.length && deaths[deathIndex]!.timestamp <= point.timestamp) {
      previousDeath = deaths[deathIndex++]!.timestamp;
      distribution = startingDistribution();
      coda = 0;
      consumedCoda = undefined;
      song = 0;
      end = -Infinity;
      nextTick = Infinity;
    }
    while (gaugeIndex < gaugeRows.length && gaugeRows[gaugeIndex]!.timestamp < point.timestamp) {
      const row = gaugeRows[gaugeIndex++]!;
      if (row.timestamp < previousDeath) continue;
      const state = readBardGauge(row);
      if (!state || state.pitch > 3) continue;
      tickThrough(row.timestamp);
      distribution = startingDistribution(state.soulVoice / 5, state.pitch);
      coda = state.coda;
      // The recorded state includes all ticks that have already occurred.
      while (nextTick <= row.timestamp) nextTick += 3000;
    }
    tickThrough(point.timestamp);

    if (songActions.has(id)) {
      song = id;
      end = point.timestamp + 45_000;
      nextTick = point.timestamp + 3000;
      distribution = resetPitch(distribution);
      coda |= codaBits.get(id)!;
    } else if (id === empyrealArrow && level >= 68 && point.timestamp < end && confirmedEmpyreal.has(cast)) {
      distribution = addRepertoire(distribution, level >= 80, song === wanderersMinuet, 1);
    } else if (id === pitchPerfect || id === apexArrow) {
      const soulVoice = id === apexArrow;
      const followUp = soulVoice && level >= 86 && (
        blastReady.some((status) => status.packetId !== undefined && status.packetId === cast.packetId &&
          Math.abs(status.timestamp - point.timestamp) < 2000) ||
        blastCasts.some((blast) => blast.completedAt > point.timestamp && blast.completedAt - point.timestamp <= 10_000));
      const minimum = soulVoice ? (followUp ? 16 : 4) : 1;
      const rawGauge = gaugeRows[gaugeIndex - 1];
      const measured = rawGauge && rawGauge.timestamp >= previousDeath ? readBardGauge(rawGauge) : undefined;
      const units = soulVoice ? (measured?.soulVoice ?? 0) / 5 : measured?.pitch ?? 0;
      const potencyAt = soulVoice ?
        (amount: number) => amount * (level >= 94 ? 35 : 25) : (amount: number) => pitchPotency[amount]!;
      const result = consume(distribution, minimum, soulVoice, potencyAt);
      const exact = units >= minimum && (soulVoice || units <= 3);
      uses.set(cast, {
        base: exact ? potencyAt(units) : result.base,
        estimate: exact ? undefined : soulVoice
          ? "绝峰箭的灵魂之声按时间轴、诗心触发概率和爆破箭条件估算。"
          : "完美音调的诗心层数按歌曲、已确认的九天连箭和诗心触发概率估算。",
      });
      distribution = result.next;
    } else if (id === radiantFinale) {
      consumedCoda = countCodas(coda) || undefined;
      coda = 0;
      uses.set(cast, { codaCount: consumedCoda });
    } else if (id === radiantEncore) {
      uses.set(cast, { codaCount: consumedCoda });
    }
  }
  return uses;
}
