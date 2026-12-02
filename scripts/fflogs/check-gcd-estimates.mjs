import { createHash } from "node:crypto";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { gunzip } from "node:zlib";
import { gcdActions } from "../../src/fflogs/gcd-actions.generated.ts";
import { fflogsFightPlayers, normalizeFflogsTimeline } from "../../src/fflogs/report.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const temporaryRoot = join(root, ".tmp");
const defaultCache = join(temporaryRoot, "fflogs", "report-cache-v1");
const decompress = promisify(gunzip);
const { values } = parseArgs({
  options: {
    cache: { type: "string", default: defaultCache },
    fixture: { type: "string", multiple: true, default: [] },
    output: { type: "string" },
    jobs: { type: "string" },
    "include-instant-uploaders": { type: "boolean" },
  },
});
const selectedJobs = values.jobs && new Set(values.jobs.toUpperCase().split(","));

globalThis.__FFXIV_GENERATED_DATA_BINARY__ = await readFile(join(root, "src/data/generated-data.bin"));
const { jobLevelModifiers, jobSchemas } = await import("../../src/domain/jobs.ts");
const { calculateGcdTier, getSpeedStat } = await import("../../src/domain/rules.ts");
const estimatorSha256 = createHash("sha256").update(await readFile(join(root, "src/fflogs/gcd.ts"))).digest("hex");
const inputHashes = Object.fromEntries(await Promise.all([
  "src/fflogs/gcd-actions.generated.ts", "src/fflogs/report.ts", "src/domain/gcd.ts",
  "src/domain/rules.ts", "src/data/generated-data.bin",
].map(async (path) => [path, createHash("sha256").update(await readFile(join(root, path))).digest("hex")])));
const { estimateTimelineGcd } = await import("../../src/fflogs/gcd.ts");

async function readJson(path, compressed = false) {
  const bytes = await readFile(path);
  return JSON.parse((compressed ? await decompress(bytes) : bytes).toString("utf8"));
}

const rows = [];
const panelsMissing = new Map();
function inspectFight(report, fightId, events, actorIds, source) {
  const players = fflogsFightPlayers(report, fightId);
  const playersById = new Map(players.map((player) => [player.id, player]));
  const combatants = new Map(events.filter((event) => event.type === "combatantinfo").map((event) => [event.sourceID, event]));
  for (const actorId of actorIds ?? playersById.keys()) {
    const actor = playersById.get(actorId);
    if (!actor) throw new Error(`${report.code} #${fightId}/${actorId} 不是本次战斗的职业角色。`);
    if (selectedJobs && !selectedJobs.has(actor.jobId)) continue;
    const fight = report.fights.find(({ id }) => id === fightId);
    const job = jobSchemas[actor.jobId];
    const speedStat = getSpeedStat(job);
    const panel = combatants.get(actorId);
    const level = panel?.level;
    const speed = speedStat === "SKS" ? panel?.skillSpeed : panel?.spellSpeed;
    if (!Number.isSafeInteger(speed) || !jobLevelModifiers[level] || speed < jobLevelModifiers[level].sub) {
      const key = `${source}/${fight.encounterId}/${actor.jobId}`;
      panelsMissing.set(key, (panelsMissing.get(key) ?? 0) + 1);
      continue;
    }
    const timeline = normalizeFflogsTimeline(report, fightId, actorId, events);
    const hideSpeed = (info) => ({ ...info, skillSpeed: undefined, spellSpeed: undefined });
    const blindTimeline = {
      ...timeline,
      combatantInfo: hideSpeed(timeline.combatantInfo),
      partyCombatantInfo: timeline.partyCombatantInfo.map((member) => member.actorId === actorId
        ? { ...member, info: hideSpeed(member.info) }
        : member),
    };
    const expected = calculateGcdTier({ [speedStat]: speed }, job, level);
    const estimate = estimateTimelineGcd(blindTimeline, level);
    const errorCentiseconds = estimate ? Math.round((estimate.gcd - expected) * 100) : null;
    rows.push({
      source, reportCode: report.code, fightId, actorId, encounterId: fight.encounterId,
      jobId: actor.jobId, level, speedStat, speed, expected, estimate, errorCentiseconds,
      actorCasts: timeline.casts.filter((cast) => cast.sourceId === actorId).length,
      castStarts: timeline.casts.filter((cast) => cast.sourceId === actorId && cast.timestamp !== cast.completedAt).length,
    });
  }
}

const cache = resolve(values.cache);
const names = await readdir(cache).catch((error) => {
  if (values.fixture.length > 0 && error.code === "ENOENT") return [];
  throw error;
});
const fightNames = names.filter((name) => /^fight-[A-Za-z0-9]+-\d+\.json\.gz$/.test(name)).sort();
let cursor = 0;
await Promise.all(Array.from({ length: Math.min(4, fightNames.length) }, async () => {
  while (cursor < fightNames.length) {
    const fightFile = join(cache, fightNames[cursor++]);
    const { code, fightId, actorIds, events, eventFilterVersion = 1 } = await readJson(fightFile, true);
    const report = await readJson(join(cache, `report-${code}.json.gz`), true);
    inspectFight(report, fightId, events, actorIds, "ranked");
    if (values["include-instant-uploaders"] && eventFilterVersion === 1) {
      // Only the older, wider projection retains every external completed cast.
      // Its unselected party members can be checked only for instant GCDs.
      const others = events.filter((event) => event.type === "combatantinfo" && !actorIds.includes(event.sourceID) &&
          (Number.isSafeInteger(event.skillSpeed) || Number.isSafeInteger(event.spellSpeed)))
        .map(({ sourceID }) => sourceID);
      const casts = Map.groupBy(events.filter((event) => event.type === "cast" && others.includes(event.sourceID)),
        (event) => event.sourceID);
      const instant = [...casts].filter(([, actorCasts]) => actorCasts.some((event) => gcdActions.has(event.abilityGameID)) &&
          actorCasts.every((event) => !gcdActions.get(event.abilityGameID)?.cast)).map(([id]) => id);
      inspectFight(report, fightId, events, instant, "party-instant");
    }
  }
}));

for (const prefix of values.fixture) {
  const [report, events] = await Promise.all([readJson(`${prefix}-report.json`), readJson(`${prefix}-events.json`)]);
  const fights = new Set(events.map(({ fight }) => fight).filter(Number.isSafeInteger));
  if (fights.size !== 1) throw new Error(`夹具 ${prefix} 须包含一场完整战斗。`);
  inspectFight(report, [...fights][0], events, undefined, "fixture");
}

rows.sort((a, b) => a.encounterId - b.encounterId || a.jobId.localeCompare(b.jobId) ||
  a.reportCode.localeCompare(b.reportCode) || a.fightId - b.fightId || a.actorId - b.actorId);
const distinct = [...new Map(rows.map((row) => [`${row.reportCode}/${row.fightId}/${row.actorId}`, row])).values()];
function summarize(cases) {
  const errors = cases.flatMap(({ errorCentiseconds }) => errorCentiseconds === null ? [] : [errorCentiseconds]);
  const within = (tolerance) => errors.filter((error) => Math.abs(error) <= tolerance).length;
  const mean = errors.length ? errors.reduce((sum, error) => sum + error, 0) / errors.length : null;
  return {
    panels: cases.length, estimated: errors.length, exact: within(0), within1: within(1), within2: within(2),
    meanErrorCentiseconds: mean, minErrorCentiseconds: errors.length ? Math.min(...errors) : null,
    maxErrorCentiseconds: errors.length ? Math.max(...errors) : null,
  };
}
function summarizeGroups(cases, getKey) {
  return Object.fromEntries([...Map.groupBy(cases, getKey)].map(([key, group]) => [key, summarize(group)]));
}
const evidence = {
  estimatorSha256, inputHashes, cachedFights: fightNames.length, explicitFixtures: values.fixture.length,
  total: summarize(distinct), bySource: summarizeGroups(rows, ({ source }) => source),
  byMethod: summarizeGroups(distinct, ({ estimate }) => estimate?.method ?? "unavailable"),
  byJob: summarizeGroups(distinct, ({ jobId }) => jobId),
  byEncounter: summarizeGroups(distinct, ({ encounterId }) => encounterId),
  byEncounterJob: summarizeGroups(distinct, ({ encounterId, jobId }) => `${encounterId}/${jobId}`),
  panelsMissing: Object.fromEntries([...panelsMissing].sort(([a], [b]) => a.localeCompare(b))),
  rows,
};
if (values.output) {
  const target = resolve(values.output);
  const checked = relative(temporaryRoot, target);
  if (!checked || checked === ".." || checked.startsWith(`..${sep}`) || isAbsolute(checked)) {
    throw new Error("盲测输出须放在项目 .tmp 内。");
  }
  await writeFile(target, JSON.stringify(evidence, null, 2) + "\n");
  console.log(JSON.stringify({ cachedFights: evidence.cachedFights, total: evidence.total, byJob: evidence.byJob }, null, 2));
} else {
  console.log(JSON.stringify(evidence, null, 2));
}
if (rows.length === 0) process.exitCode = 1;
