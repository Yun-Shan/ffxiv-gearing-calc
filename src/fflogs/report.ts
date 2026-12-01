import type { JobId } from "../domain/types.ts";
import { FflogsError, type FflogsClient } from "./client.ts";

export interface FflogsReportReference {
  reportCode: string;
  fightId?: number | "last";
  actorId?: number;
}

const reportCodePattern = /^[A-Za-z0-9]{8,32}$/;
const reportHosts = new Set([
  "fflogs.com", "www.fflogs.com", "cn.fflogs.com", "de.fflogs.com",
  "fr.fflogs.com", "ja.fflogs.com", "ko.fflogs.com", "kr.fflogs.com",
]);

export function parseFflogsReportReference(input: string): FflogsReportReference {
  const text = input.trim();
  if (reportCodePattern.test(text)) return { reportCode: text };
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new FflogsError("请输入 FFLogs 报告链接或报告编号。");
  }
  const reportCode = /^\/reports\/([A-Za-z0-9]{8,32})\/?$/.exec(url.pathname)?.[1];
  if (!reportCode || url.protocol !== "https:" || !reportHosts.has(url.hostname) ||
      url.port || url.username || url.password)
    throw new FflogsError("请输入 FFLogs 报告链接或报告编号。");
  const hash = new URLSearchParams(url.hash.slice(1));
  const fight = hash.get("fight") ?? url.searchParams.get("fight");
  const source = hash.get("source") ?? url.searchParams.get("source");
  return {
    reportCode,
    fightId: fight === "last" ? fight : parsePositiveParam(fight),
    actorId: parsePositiveParam(source),
  };
}

function parsePositiveParam(value: string | null): number | undefined {
  return value !== null && /^\d+$/.test(value) ? positiveInteger(Number(value)) : undefined;
}

export const fflogsJobSpecNames = {
  PLD: "Paladin", WAR: "Warrior", DRK: "DarkKnight", GNB: "Gunbreaker",
  WHM: "WhiteMage", SCH: "Scholar", AST: "Astrologian", SGE: "Sage",
  MNK: "Monk", DRG: "Dragoon", NIN: "Ninja", SAM: "Samurai", RPR: "Reaper", VPR: "Viper",
  BRD: "Bard", MCH: "Machinist", DNC: "Dancer", BLM: "BlackMage",
  SMN: "Summoner", RDM: "RedMage", PCT: "Pictomancer", BLU: "BlueMage", BST: "Beastmaster",
} satisfies Record<JobId, string>;

function jobSlug(value: string): string {
  return value.replace(/[\s_-]+/g, "").toLowerCase();
}
const jobsBySlug = new Map(Object.entries(fflogsJobSpecNames).map(([job, spec]) => [jobSlug(spec), job as JobId]));

export interface FflogsActor {
  id: number;
  gameId?: number;
  name: string;
  type: string;
  subType?: string;
  jobId?: JobId;
  server?: string;
  petOwner?: number;
}

export interface FflogsAbility {
  id: number;
  name: string;
  type?: string;
}

export interface FflogsFight {
  id: number;
  name: string;
  encounterId: number;
  startTime: number;
  endTime: number;
  combatStartTime: number;
  kill?: boolean;
  difficulty?: number;
  gameZoneId?: number;
  friendlyPlayerIds: readonly number[];
  enemyActorIds: readonly number[];
}

export interface FflogsReport {
  code: string;
  /** Unix time, in milliseconds. Fight and event timestamps are offsets from this time. */
  startTime: number;
  revision?: number;
  zoneId?: number;
  logVersion?: number;
  gameVersion?: number;
  fights: readonly FflogsFight[];
  actors: readonly FflogsActor[];
  abilities: readonly FflogsAbility[];
  archiveAccessible?: boolean;
}

type RecordValue = Record<string, unknown>;
function object(value: unknown): RecordValue | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as RecordValue
    : undefined;
}
function number(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
function integer(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) ? value : undefined;
}
function positiveInteger(value: unknown): number | undefined {
  const result = integer(value);
  return result !== undefined && result > 0 ? result : undefined;
}
function string(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}
function list(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}

const reportQuery = `
query FflogsReport($reportCode: String!) {
  reportData {
    report(code: $reportCode) {
      code startTime revision archiveStatus { isArchived isAccessible } zone { id }
      fights {
        id name encounterID startTime endTime combatTime difficulty kill gameZone { id }
        friendlyPlayers enemyPlayers enemyNPCs { id } enemyPets { id }
      }
      masterData(translate: false) {
        logVersion gameVersion
        actors { id gameID name type subType petOwner server }
        abilities { gameID name type }
      }
    }
  }
}`;

export async function readFflogsReport(
  client: FflogsClient,
  reportCode: string,
  signal?: AbortSignal,
): Promise<FflogsReport> {
  if (!reportCodePattern.test(reportCode)) throw new FflogsError("FFLogs 报告编号无效。");
  return parseFflogsReport(await client.query(reportQuery, { reportCode }, signal));
}

function reportData(value: unknown): RecordValue {
  const body = object(value);
  const data = object(body?.data) ?? body;
  const field = object(data?.reportData)?.report;
  if (field === null) throw new FflogsError("FFLogs 报告不存在或当前令牌无权读取。");
  const report = object(field);
  if (!report) throw new FflogsError("FFLogs 返回的报告数据结构无效。");
  return report;
}

/** Reads a GraphQL result, with or without the top-level data envelope. */
export function parseFflogsReport(value: unknown): FflogsReport {
  const report = reportData(value);
  const code = string(report.code);
  const startTime = number(report.startTime);
  const revision = integer(report.revision);
  if (revision === undefined || revision < 0) throw new FflogsError("FFLogs 报告缺少有效版本号。");
  const master = object(report.masterData);
  if (!code || !reportCodePattern.test(code) || startTime === undefined ||
      !Array.isArray(report.fights) || !Array.isArray(master?.actors))
    throw new FflogsError("FFLogs 报告缺少战斗或角色目录。");
  return {
    code,
    startTime,
    revision,
    zoneId: positiveInteger(object(report.zone)?.id),
    logVersion: integer(master.logVersion),
    gameVersion: integer(master.gameVersion),
    archiveAccessible: object(report.archiveStatus)?.isAccessible === false ? false : undefined,
    fights: report.fights.map(parseFight),
    actors: master.actors.flatMap((row) => {
      const actor = object(row);
      const id = positiveInteger(actor?.id);
      const name = string(actor?.name);
      const type = string(actor?.type);
      if (!id || !name || !type) return [];
      const subType = string(actor?.subType);
      return [{
        id, name, type, subType, gameId: positiveInteger(actor?.gameID),
        jobId: type === "Player" && subType ? jobsBySlug.get(jobSlug(subType)) : undefined,
        server: string(actor?.server),
        petOwner: positiveInteger(actor?.petOwner),
      }];
    }),
    abilities: list(master.abilities).flatMap((row) => {
      const ability = object(row);
      const id = positiveInteger(ability?.gameID);
      const name = string(ability?.name);
      return id && name ? [{ id, name, type: string(ability?.type) }] : [];
    }),
  };
}

function parseFight(value: unknown): FflogsFight {
  const row = object(value);
  const id = positiveInteger(row?.id);
  const name = string(row?.name);
  const encounterId = integer(row?.encounterID);
  const startTime = number(row?.startTime);
  const endTime = number(row?.endTime);
  if (!row || !id || !name || encounterId === undefined ||
      startTime === undefined || endTime === undefined || endTime < startTime)
    throw new FflogsError("FFLogs 战斗资料缺少有效的编号或时间。");
  const combatTime = number(row.combatTime);
  const combatStartTime = combatTime !== undefined && combatTime > 0
    ? Math.max(startTime, endTime - combatTime)
    : startTime;
  const friendlyPlayerIds = list(row.friendlyPlayers).map(positiveInteger)
    .filter((actorId): actorId is number => actorId !== undefined);
  const enemyActorIds = [...list(row.enemyPlayers), ...list(row.enemyNPCs), ...list(row.enemyPets)]
    .map((actor) => positiveInteger(object(actor)?.id ?? actor))
    .filter((actorId): actorId is number => actorId !== undefined);
  return {
    id, name, encounterId, startTime, endTime, combatStartTime,
    difficulty: integer(row.difficulty),
    gameZoneId: positiveInteger(object(row.gameZone)?.id),
    kill: typeof row.kill === "boolean" ? row.kill : undefined,
    friendlyPlayerIds,
    enemyActorIds,
  };
}

function getFight(report: FflogsReport, fightId: number): FflogsFight {
  const fight = report.fights.find(({ id }) => id === fightId);
  if (!fight) throw new FflogsError("指定战斗不在 FFLogs 报告中。");
  return fight;
}

export type FflogsFightPlayer = FflogsActor & { jobId: JobId };

export function fflogsFightPlayers(report: FflogsReport, fightId: number): FflogsFightPlayer[] {
  const { friendlyPlayerIds } = getFight(report, fightId);
  const ids = new Set(friendlyPlayerIds);
  return report.actors.filter((actor): actor is FflogsFightPlayer =>
    ids.has(actor.id) && actor.jobId !== undefined);
}

const statusTypes = [
  "applybuff", "applybuffstack", "refreshbuff", "removebuff", "removebuffstack",
  "applydebuff", "applydebuffstack", "refreshdebuff", "removedebuff", "removedebuffstack",
] as const;
const knownStatusTypes = new Set<string>(statusTypes);
const chainStratagemAction = 7436;
const chainStratagemStatus = [1221, 1_001_221];
export const FFLOGS_EVENT_FILTER_VERSION = 3;

const eventsQuery = `
query FflogsFightEvents($reportCode: String!, $fightId: Int!, $startTime: Float!, $endTime: Float!, $filterExpression: String) {
  reportData {
    report(code: $reportCode) {
      revision
      events(fightIDs: [$fightId], startTime: $startTime, endTime: $endTime, limit: 10000, filterExpression: $filterExpression) {
        data nextPageTimestamp
      }
    }
  }
}`;

/**
 * Omit actorIds for the complete event log. An actor-scoped log retains the
 * casts and statuses needed for rotation analysis of the requested actors.
 */
export async function readFflogsFightEvents(
  client: FflogsClient,
  report: FflogsReport,
  fightId: number,
  signal?: AbortSignal,
  actorIds?: readonly number[],
): Promise<readonly unknown[]> {
  const filterExpression = eventFilter(report, fightId, actorIds);
  return readFilteredEvents(client, report, fightId, filterExpression, signal);
}

/** Supplement a cached actor projection that predates job gauge collection. */
export function readFflogsGaugeEvents(client: FflogsClient, report: FflogsReport, fightId: number, signal?: AbortSignal) {
  return readFilteredEvents(client, report, fightId, 'type = "gaugeupdate"', signal);
}

async function readFilteredEvents(client: FflogsClient, report: FflogsReport, fightId: number,
  filterExpression: string | undefined, signal?: AbortSignal): Promise<readonly unknown[]> {
  const fight = getFight(report, fightId);
  if (report.archiveAccessible === false) throw new FflogsError("当前 FFLogs 令牌无法读取此归档报告。");
  if (!Number.isSafeInteger(report.revision) || report.revision! < 0)
    throw new FflogsError("FFLogs 报告缺少有效版本号。");
  let startTime = fight.startTime;
  const rows: unknown[] = [];
  do {
    const response: unknown = await client.query(eventsQuery, {
      reportCode: report.code, fightId, startTime, endTime: fight.endTime, filterExpression,
    }, signal);
    const pageReport = reportData(response);
    if (integer(pageReport.revision) === undefined)
      throw new FflogsError("FFLogs 事件页缺少有效版本号。");
    if (pageReport.revision !== report.revision)
      throw new FflogsError("FFLogs 报告在读取时已更新，请重新载入。");
    const events = object(pageReport.events);
    if (!Array.isArray(events?.data)) throw new FflogsError("FFLogs 返回的事件页无效。");
    for (const event of events.data) rows.push(event);
    const next = events.nextPageTimestamp;
    if (next === null) return rows;
    const nextTime = number(next);
    if (nextTime === undefined || nextTime <= startTime || nextTime > fight.endTime)
      throw new FflogsError("FFLogs 事件分页停止前进。");
    // FFLogs retains complete timestamp groups and may return an empty page.
    startTime = nextTime;
  } while (true);
}

function eventFilter(
  report: FflogsReport,
  fightId: number,
  actorIds: readonly number[] | undefined,
): string | undefined {
  if (!actorIds?.length) return undefined;
  const valid = new Set(fflogsFightPlayers(report, fightId).map((actor) => actor.id));
  if (actorIds.some((id) => !valid.has(id)))
    throw new FflogsError("指定角色没有参加该次战斗或职业不受支持。");
  const selected = ownedActors(report, actorIds);
  const actors = report.actors.filter((actor) => selected.has(actor.id));
  if (actors.some((actor) => actor.gameId === undefined)) return undefined;
  // The expression uses game IDs. Events still return report actor IDs.
  const gameIds = [...new Set(actors.map((actor) => actor.gameId))].join(",");
  const source = "source.id in (" + gameIds + ")";
  const target = "target.id in (" + gameIds + ")";
  const sharedDebuff = "ability.id in (" + chainStratagemStatus.join(",") + ")";
  const statuses = "(" + [source, target, sharedDebuff].join(" or ") + ") and type in (" +
    statusTypes.map((type) => JSON.stringify(type)).join(",") + ")";
  // Keep the Chain Stratagem application even when its caster and recipient
  // are external. Targeted foreign casts keep their status-packet snapshots.
  const externalCasts = '(' + target + ' or ability.id = ' + chainStratagemAction + ') and type = "cast"';
  return [
    'type in ("combatantinfo","death","targetabilityupdate","gaugeupdate")',
    source + ' and type in ("cast","begincast","damage","calculateddamage")',
    statuses,
    externalCasts,
  ].map((part) => "(" + part + ")").join(" or ");
}

interface AbilityEvent {
  timestamp: number;
  sourceId: number;
  sourceInstance?: number;
  targetId?: number;
  targetInstance?: number;
  abilityId: number;
  packetId?: number;
  order?: number;
}

export interface FflogsCast extends AbilityEvent {
  completedAt: number;
  /** The reported duration in milliseconds, including the active haste. */
  castDuration?: number;
}

export interface FflogsDamage extends AbilityEvent {
  snapshotTime?: number;
  snapshotOrder?: number;
  amount?: number;
  unmitigatedAmount?: number;
  hitType?: number;
  directHit: boolean;
  tick: boolean;
  simulated: boolean;
  expectedAmount?: number;
  /** FFLogs reports this probability in per mille for simulated ticks. */
  expectedCritRate?: number;
  /** FFLogs reports this estimate as a fraction for simulated ticks. */
  directHitPercentage?: number;
  guessAmount?: number;
  finalizedAmount?: number;
  multiplier?: number;
  overkill?: number;
  bonusPercent?: number;
}

/** A calculated attack confirms action effects even when its later damage packet is absent. */
export interface FflogsDamageConfirmation extends AbilityEvent {
  hitType?: number;
  bonusPercent?: number;
  unpaired: boolean;
}

export interface FflogsStatus extends AbilityEvent {
  type: typeof statusTypes[number];
  /** Ability that caused the status. The status itself is normally 1_000_000 + status ID. */
  extraAbilityId?: number;
  snapshotTime?: number;
  snapshotOrder?: number;
  duration?: number;
  stack?: number;
}

export interface FflogsAura {
  sourceId?: number;
  abilityId: number;
  stacks?: number;
}

export interface FflogsCombatantInfo {
  level?: number;
  criticalHit?: number;
  directHit?: number;
  determination?: number;
  skillSpeed?: number;
  spellSpeed?: number;
  tenacity?: number;
  strength?: number;
  dexterity?: number;
  intelligence?: number;
  mind?: number;
  simulatedCrit?: number;
  simulatedDirectHit?: number;
  auras: readonly FflogsAura[];
}

export interface FflogsTimeline {
  reportCode: string;
  reportStartTime: number;
  fight: FflogsFight;
  actor: FflogsFightPlayer;
  actors: readonly FflogsActor[];
  abilities: readonly FflogsAbility[];
  ownedActorIds: readonly number[];
  combatantInfo?: FflogsCombatantInfo;
  partyCombatantInfo: readonly { actorId: number; info: FflogsCombatantInfo }[];
  /** Client-only gauge packets, associated with the unique logging player. */
  gaugeUpdates?: readonly FflogsGaugeUpdate[];
  casts: readonly FflogsCast[];
  damage: readonly FflogsDamage[];
  damageConfirmations?: readonly FflogsDamageConfirmation[];
  /** With scoped input, only statuses relevant to the requested actors are retained. */
  statuses: readonly FflogsStatus[];
  deaths: readonly { timestamp: number; actorId: number }[];
  targetability: readonly { timestamp: number; targetId: number; targetInstance?: number; targetable: boolean }[];
}

export interface FflogsGaugeUpdate {
  timestamp: number;
  order: number;
  data1: number;
  data2: number;
  data3: number;
  data4: number;
}

const gaugeJobIds: Partial<Record<JobId, number>> = { MNK: 20, BRD: 23, DNC: 38 };

export function isLoggingActor(actorId: number, events: readonly unknown[]): boolean {
  const loggingIds = new Set<number>();
  for (const value of events) {
    const row = object(value);
    if (row?.type !== "combatantinfo" || !(positiveInteger(row.skillSpeed) || positiveInteger(row.spellSpeed))) continue;
    const id = positiveInteger(row.sourceID);
    if (id !== undefined) loggingIds.add(id);
  }
  return loggingIds.size === 1 && loggingIds.has(actorId);
}

function playerGaugeUpdates(actor: FflogsFightPlayer, rows: readonly RecordValue[], fight: FflogsFight) {
  const job = gaugeJobIds[actor.jobId];
  if (job === undefined || !isLoggingActor(actor.id, rows)) return undefined;
  const gauges: FflogsGaugeUpdate[] = [];
  const gaugeIds = new Set<string>();
  function word(raw: unknown) {
    return typeof raw === "string" && /^[\da-f]{1,8}$/i.test(raw) ? Number.parseInt(raw, 16) : undefined;
  }
  for (const [order, row] of rows.entries()) {
    if (row.type !== "gaugeupdate") continue;
    const timestamp = number(row.timestamp);
    if (timestamp === undefined || timestamp < fight.startTime || timestamp > fight.endTime) continue;
    const data1 = word(row.data1), data2 = word(row.data2), data3 = word(row.data3), data4 = word(row.data4);
    if (data1 === undefined || data2 === undefined || data3 === undefined || data4 === undefined ||
        (data1 & 0xff) !== job || typeof row.gaugeID !== "string") continue;
    gaugeIds.add(row.gaugeID);
    gauges.push({ timestamp, order, data1, data2, data3, data4 });
  }
  return gaugeIds.size === 1 ? gauges : undefined;
}

function parseCombatant(row: RecordValue): FflogsCombatantInfo {
  return {
    level: positiveInteger(row.level),
    criticalHit: positiveInteger(row.criticalHit),
    directHit: positiveInteger(row.directHit),
    determination: positiveInteger(row.determination),
    skillSpeed: positiveInteger(row.skillSpeed),
    spellSpeed: positiveInteger(row.spellSpeed),
    tenacity: positiveInteger(row.tenacity),
    strength: positiveInteger(row.strength),
    dexterity: positiveInteger(row.dexterity),
    intelligence: positiveInteger(row.intelligence),
    mind: positiveInteger(row.mind),
    simulatedCrit: number(row.simulatedCrit),
    simulatedDirectHit: number(row.simulatedDirectHit),
    auras: list(row.auras).flatMap((value) => {
      const aura = object(value);
      const abilityId = positiveInteger(aura?.ability);
      return abilityId ? [{ abilityId, sourceId: positiveInteger(aura?.source), stacks: positiveInteger(aura?.stacks) }] : [];
    }),
  };
}

function parseEvent(row: RecordValue, order: number): AbilityEvent | undefined {
  const timestamp = number(row.timestamp);
  const sourceId = integer(row.sourceID);
  // FFLogs uses 0 for some encounter events and -1 for an unknown actor.
  const abilityId = integer(row.abilityGameID);
  if (timestamp === undefined || sourceId === undefined || abilityId === undefined) return undefined;
  return {
    timestamp, sourceId, abilityId, order,
    sourceInstance: integer(row.sourceInstance),
    targetId: integer(row.targetID),
    targetInstance: integer(row.targetInstance),
    packetId: positiveInteger(row.packetID),
  };
}

function ownedActors(report: FflogsReport, actorIds: readonly number[]): Set<number> {
  const children = Map.groupBy(report.actors, (actor) => actor.petOwner);
  const owned = new Set(actorIds);
  for (const owner of owned) for (const pet of children.get(owner) ?? []) owned.add(pet.id);
  return owned;
}

function damagePacket(event: AbilityEvent): string | undefined {
  if (event.packetId === undefined || event.targetId === undefined) return undefined;
  return [event.packetId, event.sourceId, event.sourceInstance || 1, event.targetId,
    event.targetInstance || 1, event.abilityId].join("/");
}

function castPacket(event: AbilityEvent): string | undefined {
  return event.packetId === undefined ? undefined : [event.packetId, event.sourceId, event.sourceInstance || 1].join("/");
}

function track<T>(map: Map<string, T[]>, key: string | undefined, value: T): void {
  if (key === undefined) return;
  const entries = map.get(key);
  if (entries) entries.push(value);
  else map.set(key, [value]);
}

const packetLifetimeMs = 60_000;
function previousPacket<T extends AbilityEvent>(rows: readonly T[] | undefined, timestamp: number): T | undefined {
  return rows?.findLast((row) => row.timestamp <= timestamp && timestamp - row.timestamp <= packetLifetimeMs);
}

function dotKey(event: AbilityEvent): string {
  return [event.sourceId, event.sourceInstance || 1, event.targetId, event.targetInstance || 1, event.abilityId].join("/");
}

const fatebreakerAttack = 40116;
const damnation = 1_003_832;
const damnationDurationMs = 15_000;

function prePullDamnation(statuses: readonly FflogsStatus[], actorId: number, fightStart: number) {
  const first = statuses.find(({ abilityId, sourceId, targetId }) =>
    abilityId === damnation && sourceId === actorId && targetId === actorId);
  // An opening observation with a shortened remaining duration can establish a pre-pull use.
  if (first?.type === "applybuff" && first.packetId === undefined && first.extraAbilityId === undefined &&
      first.duration !== undefined && first.duration > 0 &&
      first.timestamp + first.duration - damnationDurationMs < fightStart) return first;
  return undefined;
}

/** Uses landed damage once per event and pairs matching earlier snapshots. */
export function normalizeFflogsTimeline(
  report: FflogsReport,
  fightId: number,
  actorId: number,
  events: readonly unknown[],
): FflogsTimeline {
  const fight = getFight(report, fightId);
  const actor = fflogsFightPlayers(report, fightId).find((player) => player.id === actorId);
  if (!actor) throw new FflogsError("指定角色没有参加该次战斗或职业不受支持。");
  const owned = ownedActors(report, [actorId]);
  const party = new Set(fight.friendlyPlayerIds);
  const fatebreakers = actor.jobId === "WAR" && fight.encounterId === 1079 ? new Set(report.actors
    .filter(({ id, type, gameId }) => type === "NPC" && gameId === 17819 && fight.enemyActorIds.includes(id))
    .map(({ id }) => id)) : undefined;
  const combats = new Map<number, FflogsCombatantInfo>();
  const rows = events.map(object).filter((row): row is RecordValue => row !== undefined &&
    (row.fight === undefined || row.fight === fightId))
    .toSorted((a, b) => (number(a.timestamp) ?? 0) - (number(b.timestamp) ?? 0));
  const openingCasts = new Map<number, AbilityEvent & { duration?: number }>();
  const castSnapshots = new Map<string, AbilityEvent[]>();
  const damageSnapshots = new Map<string, FflogsDamageConfirmation[]>();
  const fatebreakerCasts = new Map<string, AbilityEvent[]>();
  const casts: FflogsCast[] = [];
  const statuses: FflogsStatus[] = [];
  const damage: FflogsDamage[] = [];
  const damageConfirmations: FflogsDamageConfirmation[] = [];
  const deaths: FflogsTimeline["deaths"][number][] = [];
  const targetability: FflogsTimeline["targetability"][number][] = [];

  for (const [order, row] of rows.entries()) {
    const timestamp = number(row.timestamp);
    const sourceId = integer(row.sourceID);
    const targetId = positiveInteger(row.targetID);
    if (timestamp === undefined || timestamp < fight.startTime || timestamp > fight.endTime) continue;
    if (row.type === "combatantinfo" && sourceId !== undefined && party.has(sourceId))
      combats.set(sourceId, parseCombatant(row));
    if (row.type === "death" && targetId && owned.has(targetId))
      deaths.push({ timestamp, actorId: targetId });
    if (row.type === "targetabilityupdate" && targetId && typeof row.targetable === "boolean")
      targetability.push({ timestamp, targetId, targetInstance: integer(row.targetInstance), targetable: row.targetable });
    const event = parseEvent(row, order);
    if (!event) continue;
    if (row.type === "cast" && row.fake !== true) {
      track(castSnapshots, castPacket(event), event);
      if (event.abilityId === fatebreakerAttack && row.melee === true &&
          fatebreakers?.has(event.sourceId) && event.targetId === actor.id) {
        track(fatebreakerCasts, damagePacket({ ...event, sourceId: actor.id, targetId: event.sourceId,
          sourceInstance: event.targetInstance, targetInstance: event.sourceInstance }), event);
      }
      if (!owned.has(event.sourceId) || row.melee === true || event.abilityId === 7 || event.abilityId === 8) continue;
      const begin = openingCasts.get(event.sourceId);
      openingCasts.delete(event.sourceId);
      const matchingBegin = begin?.abilityId === event.abilityId &&
        event.timestamp - begin.timestamp <= (begin.duration ?? 10_000) + 2_000;
      casts.push({
        ...event,
        timestamp: matchingBegin ? begin.timestamp : event.timestamp,
        completedAt: event.timestamp,
        castDuration: matchingBegin ? begin.duration : undefined,
      });
    } else if (row.type === "begincast" && owned.has(event.sourceId)) {
      openingCasts.set(event.sourceId, { ...event, duration: number(row.duration) });
    } else if (row.type === "calculateddamage" && owned.has(event.sourceId)) {
      const confirmation = { ...event, bonusPercent: number(row.bonusPercent), hitType: integer(row.hitType),
        unpaired: row.unpaired === true };
      damageConfirmations.push(confirmation);
      track(damageSnapshots, damagePacket(event), confirmation);
    } else if (typeof row.type === "string" && knownStatusTypes.has(row.type)) {
      statuses.push({
        ...event, type: row.type as FflogsStatus["type"],
        extraAbilityId: positiveInteger(row.extraAbilityGameID),
        duration: number(row.duration), stack: integer(row.stack),
      });
    } else if (row.type === "damage" && owned.has(event.sourceId)) {
      damage.push({
        ...event,
        amount: number(row.amount), unmitigatedAmount: number(row.unmitigatedAmount),
        hitType: integer(row.hitType), multiplier: number(row.multiplier),
        directHit: row.directHit === true, tick: row.tick === true, simulated: row.simulated === true,
        expectedAmount: number(row.expectedAmount), expectedCritRate: number(row.expectedCritRate),
        directHitPercentage: number(row.directHitPercentage), guessAmount: number(row.guessAmount),
        finalizedAmount: number(row.finalizedAmount), overkill: number(row.overkill),
        bonusPercent: number(row.bonusPercent),
      });
    }
  }

  const dotStatuses = new Map<string, FflogsStatus[]>();
  const flamethrower = 1_001_205;
  const channels = new Map<string, FflogsStatus[]>();
  for (const status of statuses) {
    const packet = castPacket(status);
    const cast = packet && previousPacket(castSnapshots.get(packet), status.timestamp);
    if (cast && (status.extraAbilityId === undefined || cast.abilityId === status.extraAbilityId)) {
      status.snapshotTime = cast.timestamp;
      status.snapshotOrder = cast.order;
    }
    if (status.type === "applydebuff" || status.type === "refreshdebuff" || status.type === "removedebuff")
      track(dotStatuses, dotKey(status), status);
    if (status.abilityId === flamethrower && status.sourceId === status.targetId &&
        (status.type === "applybuff" || status.type === "refreshbuff" || status.type === "removebuff"))
      track(channels, dotKey(status), status);
  }
  const openingDamnation = fatebreakerCasts.size ? prePullDamnation(statuses, actor.id, fight.startTime) : undefined;
  for (const event of damage) {
    if (event.tick || event.simulated) {
      // Flamethrower channels on the caster and can hit several enemies. Its
      // final tick shares the server timestamp of the removebuff packet.
      const channel = event.abilityId === flamethrower;
      const history = channel
        ? channels.get(dotKey({ ...event, targetId: event.sourceId, targetInstance: event.sourceInstance }))
        : dotStatuses.get(dotKey(event));
      const applied = history?.findLast((status) =>
        status.timestamp < event.timestamp || status.timestamp === event.timestamp &&
          (channel ? status.type !== "removebuff" : status.order! <= event.order!));
      if (applied && applied.type !== "removedebuff" && applied.type !== "removebuff" &&
          (applied.duration === undefined || applied.duration <= 0 || event.timestamp <= applied.timestamp + applied.duration)) {
        event.snapshotTime = applied.snapshotTime ?? applied.timestamp;
        event.snapshotOrder = applied.snapshotOrder ?? applied.order;
      }
    } else {
      const packet = damagePacket(event);
      const confirmations = packet ? damageSnapshots.get(packet) : undefined;
      const before = confirmations?.filter((row) => row.timestamp <= event.timestamp &&
        event.timestamp - row.timestamp <= packetLifetimeMs);
      // FFLogs may mark the confirmation as unpaired when the hit lands late.
      // Only a unique confirmation of this exact landed target/action qualifies.
      const snapshot = before?.findLast((row) => !row.unpaired) ?? (before?.length === 1 ? before[0] : undefined);
      if (snapshot) {
        event.snapshotTime = snapshot.timestamp;
        event.snapshotOrder = snapshot.order;
        event.bonusPercent ??= snapshot.bonusPercent;
        // FFLogs can label the opening counterattack with the triggering boss action
        // before the WAR's Damnation status is observed (QwA6d3t4hNkz2Vp8, fight 1).
        if (openingDamnation && snapshot.timestamp < openingDamnation.timestamp &&
            (snapshot.sourceInstance || 1) === (openingDamnation.targetInstance || 1) &&
            !snapshot.unpaired && before?.length === 1 && packet !== undefined &&
            fatebreakerCasts.get(packet)?.filter((cast) => cast.timestamp === snapshot.timestamp).length === 1) {
          const retaliationPacket = damagePacket({ ...event, abilityId: damnation })!;
          const alreadyRecorded = damageSnapshots.get(retaliationPacket)?.some((row) => row.timestamp === snapshot.timestamp) ||
            damage.some((row) => row.abilityId === damnation && row.timestamp >= snapshot.timestamp &&
              row.timestamp - snapshot.timestamp <= packetLifetimeMs && damagePacket(row) === retaliationPacket);
          if (!alreadyRecorded) {
            event.abilityId = damnation;
            snapshot.abilityId = damnation;
          }
        }
      } else {
        const castKey = castPacket(event);
        const casts = castKey ? castSnapshots.get(castKey)?.filter((row) => row.abilityId === event.abilityId &&
          row.timestamp <= event.timestamp && event.timestamp - row.timestamp <= 5_000) : undefined;
        if (casts?.length === 1) {
          event.snapshotTime = casts[0]!.timestamp;
          event.snapshotOrder = casts[0]!.order;
        }
      }
    }
  }
  return {
    reportCode: report.code, reportStartTime: report.startTime, fight, actor,
    actors: report.actors, abilities: report.abilities, ownedActorIds: [...owned].filter((id) => id !== actor.id),
    combatantInfo: combats.get(actor.id),
    partyCombatantInfo: [...combats].map(([actorId, info]) => ({ actorId, info })),
    gaugeUpdates: playerGaugeUpdates(actor, rows, fight),
    casts: casts.sort((a, b) => a.timestamp - b.timestamp),
    damage, damageConfirmations, statuses, deaths, targetability,
  };
}

export async function readFflogsFightTimeline(
  client: FflogsClient,
  report: FflogsReport,
  fightId: number,
  actorId: number,
  signal?: AbortSignal,
): Promise<FflogsTimeline> {
  return normalizeFflogsTimeline(report, fightId, actorId,
    await readFflogsFightEvents(client, report, fightId, signal, [actorId]));
}
