import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createCliClient } from "./credentials.mjs";
import {
  rankCatalogueQuery,
  rankedJobs,
  rankedUltimateBoards,
  rankingBatchQuery,
  rankingManifestVersion,
  rankingMetric,
  rankingPercentileMethod,
  rankingSampleLimit,
  readLeaderboardPage,
  summarizeLeaderboard,
  ultimateBoard,
  validateLeaderboardPage,
} from "./rankings.mjs";

const defaultCache = fileURLToPath(new URL("../../.tmp/fflogs/leaderboards/", import.meta.url));
const batchSize = 10;
const maximumPages = 10_000;
const { values: flags } = parseArgs({
  options: {
    endpoint: { type: "string", default: "user" },
    cache: { type: "string", default: defaultCache },
    encounters: { type: "string" },
    jobs: { type: "string" },
    offline: { type: "boolean" },
  },
});

function validatedFilter() {
  const encounters = flags.encounters?.split(",").map(Number);
  if (encounters?.some((id) => !ultimateBoard.some(({ encounterId }) => encounterId === id)))
    throw new Error("绝境战 encounter ID 无效。");
  const jobs = flags.jobs?.split(",").map((job) => job.trim().toUpperCase());
  if (jobs?.some((job) => !Object.hasOwn(rankedJobs, job)))
    throw new Error("职业缩写无效。");
  return { encounters, jobs };
}

const filter = validatedFilter();
const cache = resolve(flags.cache);
const pagesDirectory = join(cache, "pages");
const catalogueFile = join(cache, "catalogue.json");
const outputFile = join(cache, "rank-samples.json");
const issuesFile = join(cache, "rank-errors.json");
const startedAt = Date.now();
const client = flags.offline ? undefined : await createCliClient(flags.endpoint);
const issues = [];
let requests = 0;
let pagesFetched = 0;
let rateLimit;

await mkdir(pagesDirectory, { recursive: true });

async function saveJson(path, value) {
  const temp = path + ".tmp";
  await writeFile(temp, JSON.stringify(value, null, 2) + "\n");
  await rename(temp, path);
}

async function cachedJson(path) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

let catalogue = await cachedJson(catalogueFile);
if (catalogue === undefined) {
  if (client === undefined) throw new Error("离线取样需要已缓存的绝境战排行榜目录。");
  const result = await client.query(rankCatalogueQuery);
  catalogue = { ...result, observedAt: new Date().toISOString() };
  await saveJson(catalogueFile, catalogue);
}

const work = rankedUltimateBoards(catalogue, filter).map((board) => ({
  board,
  page: 1,
  pages: [],
  complete: false,
  failed: false,
}));
if (!work.length) throw new Error("筛选后的绝境战职业没有符合条件的预设榜单。");

function pagePath({ board, page }) {
  return join(pagesDirectory, `${board.key}-partition-${board.partition}-${rankingMetric}-page-${page}.json`);
}

function appendPage(task, page) {
  task.pages.push(page);
  task.page++;
  task.complete = !page.hasMorePages;
}

function recordIssue(task, error) {
  issues.push({ board: task.board.key, page: task.page, message: error.message });
  task.failed = true;
}

async function loadCachedPages(task) {
  try {
    while (!task.complete) {
      const cached = await cachedJson(pagePath(task));
      if (cached === undefined) break;
      appendPage(task, validateLeaderboardPage(cached, task));
    }
  } catch (error) {
    recordIssue(task, error);
  }
}

async function requestBatch(group) {
  const query = rankingBatchQuery(group);
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await client.query(query);
      requests++;
      pagesFetched += group.length;
      rateLimit = response.rateLimitData;
      return response;
    } catch (error) {
      const temporaryFailure = error.status >= 500 || /连接|超时/.test(error.message);
      if (!temporaryFailure || attempt === 2) throw error;
      await setTimeout(1500 * (attempt + 1));
    }
  }
}

async function fetchBatch(group) {
  let response;
  try {
    response = await requestBatch(group);
  } catch (error) {
    if ([401, 403, 429].includes(error.status)) throw error;
    if (group.length === 1) {
      recordIssue(group[0], error);
      return;
    }
    const midpoint = Math.floor(group.length / 2);
    await fetchBatch(group.slice(0, midpoint));
    await fetchBatch(group.slice(midpoint));
    return;
  }
  for (const [index, task] of group.entries()) {
    try {
      const page = {
        ...readLeaderboardPage(response, index, task),
        observedAt: new Date().toISOString(),
      };
      await saveJson(pagePath(task), page);
      appendPage(task, page);
    } catch (error) {
      recordIssue(task, error);
    }
  }
}

async function saveProgress() {
  const boards = [];
  for (const task of work.filter(({ complete, failed }) => complete && !failed)) {
    try {
      boards.push(summarizeLeaderboard(task.board, task.pages));
    } catch (error) {
      recordIssue(task, error);
    }
  }
  const state = {
    schemaVersion: rankingManifestVersion,
    checkedAt: new Date().toISOString(),
    elapsedMs: Date.now() - startedAt,
    catalogueObservedAt: catalogue.observedAt,
    metric: rankingMetric,
    percentileMethod: rankingPercentileMethod,
    sampleLimit: rankingSampleLimit,
    requestedBoards: work.length,
    completeBoards: boards.length,
    requestsMade: requests,
    rankingPagesMade: pagesFetched,
    rateLimit,
  };
  await saveJson(outputFile, { ...state, boards });
  await saveJson(issuesFile, issues);
  console.log(JSON.stringify(state));
}

for (const task of work) await loadCachedPages(task);
try {
  for (;;) {
    const pending = work.filter(({ complete, failed }) => !complete && !failed);
    if (!pending.length) break;
    if (client === undefined) {
      for (const task of pending) recordIssue(task, new Error("离线缓存中缺少排行榜页。"));
      break;
    }
    for (let start = 0; start < pending.length; start += batchSize) {
      const group = pending.slice(start, start + batchSize).filter((task) => {
        if (task.page <= maximumPages) return true;
        recordIssue(task, new Error(`排行榜超出 ${maximumPages} 页。`));
        return false;
      });
      if (group.length) await fetchBatch(group);
    }
    await saveProgress();
  }
} catch (error) {
  issues.push({ status: error.status, retryAfterSeconds: error.retryAfterSeconds, message: error.message });
}
await saveProgress();
if (issues.length) process.exitCode = 1;
