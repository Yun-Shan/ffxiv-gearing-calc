import { isPresetEligibleJob } from "../../src/fflogs/preset-eligible-jobs.ts";
import { ultimateBoard } from "../../src/fflogs/ultimate-encounters.ts";
export { ultimateBoard };

export const rankedJobs = {
  PLD: "Paladin", WAR: "Warrior", DRK: "DarkKnight", GNB: "Gunbreaker",
  WHM: "WhiteMage", SCH: "Scholar", AST: "Astrologian", SGE: "Sage",
  MNK: "Monk", DRG: "Dragoon", NIN: "Ninja", SAM: "Samurai", RPR: "Reaper", VPR: "Viper",
  BRD: "Bard", MCH: "Machinist", DNC: "Dancer",
  BLM: "BlackMage", SMN: "Summoner", RDM: "RedMage", PCT: "Pictomancer",
};

export const rankingMetric = "rdps";
export const rankingManifestVersion = 2;
export const rankingSampleLimit = 100;
export const rankingPercentileMethod = "floor(N / 100) < rank <= floor(N / 5)";

export const presetRankingBoards = ultimateBoard.flatMap((board) =>
  Object.entries(rankedJobs).filter(([jobId]) => isPresetEligibleJob(jobId, board.level))
    .map(([jobId, spec]) => ({ ...board, key: `${board.encounterId}-${jobId}`, jobId, spec })));

export function eligibleRankBand(totalRankedCharacters) {
  if (!Number.isSafeInteger(totalRankedCharacters) || totalRankedCharacters < 0) {
    throw new Error("Invalid FFLogs character denominator");
  }
  const firstEligibleRank = Math.floor(totalRankedCharacters / 100) + 1;
  const lastEligibleRank = Math.floor(totalRankedCharacters / 5);
  return { firstEligibleRank, lastEligibleRank, eligibleCount: lastEligibleRank - firstEligibleRank + 1 };
}

export const rankCatalogueQuery = `query UltimateRankingCatalogue {
  worldData {
    zones(expansion_id: 5) { id name encounters { id name } partitions { id name default } }
  }
}`;

// Several Partition records can be the current default. The first current
// standard entry is the whole-party leaderboard that FFLogs selects by default.
export function rankedUltimateBoards(response, filter = {}) {
  const zones = response?.worldData?.zones;
  if (!Array.isArray(zones)) throw new Error("FFLogs did not return the zone catalogue");
  const result = [];
  for (const board of presetRankingBoards) {
    if (filter.encounters && !filter.encounters.includes(board.encounterId)) continue;
    if (filter.jobs && !filter.jobs.includes(board.jobId)) continue;
    const zone = zones.find(({ id }) => id === board.zoneId);
    if (!zone?.encounters?.some(({ id }) => id === board.encounterId)) {
      throw new Error(`FFLogs zone ${board.zoneId} is missing Ultimate encounter ${board.encounterId}`);
    }
    const partition = zone.partitions?.filter((entry) => entry.default).toSorted((a, b) => a.id - b.id)[0];
    if (!Number.isSafeInteger(partition?.id) || typeof partition.name !== "string" ||
        !partition.name.startsWith("Standard Comps")) {
      throw new Error(`FFLogs zone ${board.zoneId} has no current standard composition partition`);
    }
    result.push({ ...board, partition: partition.id, partitionName: partition.name });
  }
  return result;
}

export function rankingBatchQuery(requests) {
  const rankingQueries = requests.map(({board, page}, index) => {
    const { encounterId, partition, spec } = board;
    if (!Number.isSafeInteger(encounterId) || !Number.isSafeInteger(partition) ||
        !Number.isSafeInteger(page) || page < 1 || !Object.values(rankedJobs).includes(spec))
      throw new Error("Invalid FFLogs ranking query values");
    return `r${index}: encounter(id: ${encounterId}) { id characterRankings(
      partition: ${partition}, specName: "${spec}", metric: ${rankingMetric}, leaderboard: LogsOnly, page: ${page}
    ) }`;
  });
  return `query UltimateRankings {
    worldData { ${rankingQueries.join("\n")} }
    rateLimitData { limitPerHour pointsSpentThisHour pointsResetIn
      currentRequest databaseLimitPerHour databasePointsSpentThisHour }
  }`;
}

const reportCode = /^[A-Za-z0-9]{16}$/;
const positiveInt = (value) => Number.isSafeInteger(value) && value > 0;

function assertRankingRow(row, board, page, index) {
  const prefix = `${board.key} p${page} row ${index + 1}`;
  if (row?.spec !== board.spec || !Number.isFinite(row.amount) || row.amount < 0 ||
      (row.rDPS !== undefined && row.rDPS !== row.amount))
    throw new Error(`${prefix}: invalid rDPS rank`);
  if (row.hidden === true) return;
  if (typeof row?.name !== "string" || !row.name.trim() ||
      typeof row.server?.name !== "string" || !row.server.name.trim() ||
      !positiveInt(row.server.id))
    throw new Error(`${prefix}: invalid public character identity`);
}

function rankedReportReference(row) {
  if (reportCode.test(row.report?.code ?? "") && positiveInt(row.report.fightID))
    return { reportCode: row.report.code, fightId: row.report.fightID };
}

export function hasRankedReport(entry) {
  return typeof entry?.reportCode === "string" && reportCode.test(entry.reportCode) && positiveInt(entry.fightId);
}

export function readLeaderboardPage(payload, aliasIndex, request) {
  const { board, page } = request;
  const encounter = payload?.worldData?.[`r${aliasIndex}`];
  const value = encounter?.characterRankings;
  if (encounter?.id !== board.encounterId || value?.page !== page ||
      value?.count !== value?.rankings?.length)
    throw new Error(`${board.key} p${page}: invalid FFLogs ranking page`);
  return validateLeaderboardPage(value, request);
}

export function validateLeaderboardPage(value, { board, page }) {
  if (value?.page !== page ||
      typeof value.hasMorePages !== "boolean" ||
      !Array.isArray(value.rankings) ||
      (value.hasMorePages && value.rankings.length === 0))
    throw new Error(`${board.key} p${page}: invalid FFLogs ranking page`);
  for (const [index, row] of value.rankings.entries()) {
    assertRankingRow(row, board, page, index);
    if (index && row.amount > value.rankings[index - 1].amount)
      throw new Error(`${board.key} p${page}: FFLogs rDPS ranking is out of order`);
  }
  return {
    page: value.page,
    hasMorePages: value.hasMorePages,
    // Anonymous rows have no public identity and are only counted for coverage.
    rankings: value.rankings.map((row) => row.hidden === true
      ? { hidden: true, spec: row.spec, amount: row.amount }
      : row),
    ...(typeof value.observedAt === "string" ? { observedAt: value.observedAt } : {}),
  };
}

function characterKey(row) {
  return `${row.server.id}:${row.name.normalize("NFC").trim().toLowerCase()}`;
}

/** Take each character's best leaderboard position. The denominator uses every returned page. */
export function summarizeLeaderboard(board, pages) {
  if (!pages.length || pages.at(-1).hasMorePages || pages.some((page, i) =>
    page.page !== i + 1 || page.hasMorePages !== (i + 1 < pages.length) ||
    (i > 0 && page.rankings.length > pages[0].rankings.length) ||
    (i > 0 && page.rankings.length && page.rankings[0].amount > pages[i - 1].rankings.at(-1).amount) ||
    (i + 1 < pages.length && page.rankings.length !== pages[0].rankings.length))) {
    throw new Error(`${board.key}: ranking pages are incomplete or unstable`);
  }
  const rows = pages.flatMap(({rankings}) => rankings);
  const hiddenRows = rows.filter((row) => row.hidden === true).length;
  const lodestoneByCharacter = new Map();
  for (const row of rows) {
    if (row.hidden === true || !positiveInt(row.lodestoneID)) continue;
    const key = characterKey(row);
    const existing = lodestoneByCharacter.get(key);
    lodestoneByCharacter.set(key, existing === undefined || existing === row.lodestoneID ? row.lodestoneID : null);
  }
  const characters = new Map();
  const seenRankedFights = new Set();
  for (const [index, row] of rows.entries()) {
    if (row.hidden === true) continue;
    const key = characterKey(row);
    const lodestoneId = positiveInt(row.lodestoneID) ? row.lodestoneID : lodestoneByCharacter.get(key);
    if (lodestoneId === null) {
      throw new Error(`${board.key}: ambiguous public character identity at ranking row ${index + 1}`);
    }
    const identity = lodestoneId === undefined ? `name:${key}` : `lodestone:${lodestoneId}`;
    const ref = rankedReportReference(row);
    if (ref) {
      const rankedFight = `${identity}:${ref.reportCode}:${ref.fightId}`;
      if (seenRankedFights.has(rankedFight))
        throw new Error(`${board.key}: ranking rows repeated across API pages`);
      seenRankedFights.add(rankedFight);
    }
    if (characters.has(identity)) continue;
    characters.set(identity, { rank: characters.size + 1, leaderboardPosition: index + 1,
      identity, ...(lodestoneId === undefined ? {} : { lodestoneId }),
      name: row.name, server: row.server.name, serverId: row.server.id, spec: row.spec,
      rDps: row.amount, bracketData: row.bracketData, duration: row.duration, startTime: row.startTime,
      ...(ref ?? { issue: "FFLogs rank has no usable backing report" }),
    });
  }
  const totalRankedCharacters = characters.size;
  const band = eligibleRankBand(totalRankedCharacters);
  const eligible = [...characters.values()].slice(band.firstEligibleRank - 1, band.lastEligibleRank);
  const sampled = stratifiedPlayers(eligible);
  const times = pages.flatMap((page) => page.observedAt ? [page.observedAt] : []).toSorted();
  return { ...board, metric: rankingMetric, pages: pages.length, rankingRows: rows.length, hiddenRows,
    totalRankedCharacters, ...band, eligible, sampled,
    ...(times.length ? { firstPageObservedAt: times[0], lastPageObservedAt: times.at(-1) } : {}),
  };
}

/** Take the closest available report to each midpoint in the eligible rank band. */
export function stratifiedPlayers(eligible, maximum = rankingSampleLimit) {
  if (!Number.isSafeInteger(maximum) || maximum < 1) throw new Error("Invalid FFLogs sample count");
  const count = Math.min(eligible.length, maximum);
  const choices = [];
  const chosen = new Set();
  const emptyMidpoints = [];
  const rankOffset = (eligible[0]?.rank ?? 1) - 1;
  function closest(candidates, midpoint) {
    return candidates.filter((entry) => hasRankedReport(entry) && !chosen.has(entry.identity))
      .sort((a, b) => Math.abs(a.rank - midpoint) - Math.abs(b.rank - midpoint) || a.rank - b.rank)[0];
  }
  function include(entry) {
    choices.push(entry);
    chosen.add(entry.identity);
  }
  for (let stratum = 0; stratum < count; stratum++) {
    const start = Math.floor(stratum * eligible.length / count);
    const end = Math.floor((stratum + 1) * eligible.length / count);
    const midpoint = rankOffset + 1 + (start + end - 1) / 2;
    const nearest = closest(eligible.slice(start, end), midpoint);
    if (nearest) include(nearest);
    else emptyMidpoints.push(midpoint);
  }
  for (const midpoint of emptyMidpoints) {
    const nearest = closest(eligible, midpoint);
    if (!nearest) break;
    include(nearest);
  }
  return choices.toSorted((a, b) => a.rank - b.rank);
}

export function resolveRankActor(report, board, sample) {
  if (report.code !== sample.reportCode) throw new Error(`${board.key} rank ${sample.rank}: report code mismatch`);
  const fight = report.fights.find(({ id }) => id === sample.fightId);
  if (!fight?.kill || fight.encounterId !== board.encounterId || !Array.isArray(fight.friendlyPlayerIds))
    throw new Error(`${board.key} rank ${sample.rank}: report does not contain the ranked clear`);
  const actors = report.actors.filter((actor) => fight.friendlyPlayerIds.includes(actor.id) &&
    actor.name === sample.name && actor.server === sample.server && actor.jobId === board.jobId);
  if (actors.length !== 1) throw new Error(`${board.key} rank ${sample.rank}: ranked player could not be matched uniquely`);
  return actors[0].id;
}
