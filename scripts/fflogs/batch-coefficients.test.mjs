import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gzipSync, gunzipSync } from "node:zlib";
import {
  assertNoRetryableIssues, assertPublishable, assertStratifiedSelection, chooseAlternatives, chooseDeterminationCohorts,
  collectPublication, combatInputChecksum, makeCollectionPlan, openUnavailableLedger, reconcileQuota, replaceSampleSummary,
  reportCache, summarizePresets, summarizePublication,
} from "./batch-coefficients.mjs";
import { FFLOGS_EVENT_FILTER_VERSION, parseFflogsReport } from "../../src/fflogs/report.ts";
import {
  eligibleRankBand, presetRankingBoards, rankedJobs, rankingManifestVersion, rankingMetric,
  rankingPercentileMethod, rankingSampleLimit, ultimateBoard,
} from "./rankings.mjs";

const duty = ultimateBoard[0];
const reportCode = "abcdefghijklmnop";

function boardFor(jobId, selected = [1, 3], totalRankedCharacters = 30, encounter = duty) {
  const band = eligibleRankBand(totalRankedCharacters);
  const eligible = Array.from({ length: band.eligibleCount }, (_, index) => {
    const rank = band.firstEligibleRank + index;
    return { rank, leaderboardPosition: rank, identity: `${jobId}-${rank}`,
      reportCode, fightId: rank, rDps: 1200 - rank };
  });
  return {
    ...encounter, key: `${encounter.encounterId}-${jobId}`, jobId, spec: rankedJobs[jobId], metric: rankingMetric,
    partition: 37, partitionName: "Standard Comps (7.5)",
    totalRankedCharacters, ...band,
    eligible, sampled: selected.map((rank) => eligible[rank - band.firstEligibleRank]),
  };
}

function manifestFor(boards, override) {
  return { boards, completeBoards: boards.length, requestedBoards: boards.length,
    schemaVersion: rankingManifestVersion, metric: rankingMetric, percentileMethod: rankingPercentileMethod,
    sampleLimit: rankingSampleLimit, ...override };
}

function makePlan(boards, options, override) {
  return makeCollectionPlan(manifestFor(boards, override), options);
}

const fixtureRoot = fileURLToPath(new URL("../../.tmp/fflogs/batch-fixtures/", import.meta.url));
async function fixtureDirectory() {
  await mkdir(fixtureRoot, { recursive: true });
  return mkdtemp(join(fixtureRoot, "case-"));
}

function rawReport(jobId, revision) {
  return { reportData: { report: {
    code: reportCode, revision, startTime: 0,
    fights: [{ id: 1, name: "Fixture", encounterID: duty.encounterId, startTime: 0, endTime: 10_000,
      kill: true, friendlyPlayers: [7], enemyNPCs: [{ id: 13 }] }],
    masterData: { actors: [{ id: 7, gameID: 1_000_007, name: "Fixture", type: "Player", subType: rankedJobs[jobId], server: "Example" }], abilities: [] },
  } } };
}

function fixtureEntry(jobId) {
  const board = boardFor(jobId, [1]);
  Object.assign(board.sampled[0], { name: "Fixture", server: "Example" });
  return makePlan([board]).initial;
}

const actorPanel = { type: "combatantinfo", sourceID: 7, level: 70, skillSpeed: 500, timestamp: 0 };
const rawGauge = { type: "gaugeupdate", sourceID: 7, timestamp: 2_000 };
const rawDamage = { type: "damage", sourceID: 7, targetID: 13, abilityGameID: 31, timestamp: 2_000 };
const newCounters = () => ({ checkedFights: 0, reusedFights: 0, downloadedFights: 0 });
const writeGzip = (path, contents) => writeFile(path, gzipSync(JSON.stringify(contents)));

test("requires matching safe nonnegative revisions, repairs legacy event caches online and rejects offline", async () => {
  const dir = await fixtureDirectory();
  const directoryPath = join(dir, `report-${reportCode}.json.gz`);
  const eventPath = join(dir, `fight-${reportCode}-1.json.gz`);
  const report = parseFflogsReport(rawReport("WAR", 0));
  await writeGzip(directoryPath, report);
  const base = { code: reportCode, fightId: 1, actorIds: [7], events: [rawDamage], eventFilterVersion: FFLOGS_EVENT_FILTER_VERSION };
  const calls = [];
  const client = { async query(document, variables) {
    calls.push({ document, variables });
    if (document.includes("FflogsReport(")) return rawReport("WAR", 0);
    return { reportData: { report: { revision: 0, events: { data: [rawDamage], nextPageTimestamp: null } } } };
  } };
  const signal = new AbortController().signal;
  const entries = fixtureEntry("WAR");
  const offline = reportCache(dir, undefined, signal, newCounters());
  const online = reportCache(dir, client, signal, newCounters());
  for (const revision of [undefined, null, -1, "0", 0.5, 1, Number.MAX_SAFE_INTEGER + 1]) {
    await writeGzip(eventPath, { ...base, revision });
    await assert.rejects(offline(entries), /报告版本/u);
  }
  await online(entries);
  assert.equal(calls.length, 1);
  assert.match(calls[0].document, /FflogsFightEvents/u);
  assert.equal(JSON.parse(gunzipSync(await readFile(eventPath))).revision, 0);
  await offline(entries);
  await writeGzip(directoryPath, { ...report, revision: undefined });
  await assert.rejects(offline(entries), /报告目录缓存缺少有效版本号/u);
  await online(entries);
  assert.equal(calls.length, 2);
  assert.match(calls[1].document, /FflogsReport\(/u);
});

test("old uploader Monk caches are freshly projected for ties while Bard may supplement gauges", async () => {
  for (const job of ["MNK", "BRD"]) {
    const dir = await fixtureDirectory();
    const catalogue = parseFflogsReport(rawReport(job, 3));
    const eventPath = join(dir, `fight-${reportCode}-1.json.gz`);
    await writeGzip(join(dir, `report-${reportCode}.json.gz`), catalogue);
    await writeGzip(eventPath, {
      code: reportCode, fightId: 1, revision: 3, actorIds: [7], eventFilterVersion: 2,
      events: job === "MNK" ? [actorPanel, rawDamage, rawGauge] : [actorPanel, rawDamage],
      ...(job === "MNK" ? { gaugesChecked: true } : {}),
    });
    const signal = new AbortController().signal;
    const entries = fixtureEntry(job);
    const offline = reportCache(dir, undefined, signal, newCounters());
    await assert.rejects(offline(entries), job === "MNK" ? /同毫秒/u : /量谱事件未缓存/u);
    const queries = [];
    const full = [actorPanel, rawGauge, rawDamage];
    const online = reportCache(dir, { async query(_document, variables) {
      queries.push(variables.filterExpression);
      return { reportData: { report: { revision: 3, events: {
        data: variables.filterExpression === 'type = "gaugeupdate"' ? [rawGauge] : full,
        nextPageTimestamp: null,
      } } } };
    } }, signal, newCounters());
    const capture = await online(entries);
    assert.equal(queries.length, 1);
    assert.equal(queries[0] === 'type = "gaugeupdate"', job === "BRD");
    assert.deepEqual(capture.events, job === "BRD" ? [actorPanel, rawDamage, rawGauge] : full);
    assert.deepEqual((await offline(entries)).events, capture.events);
    assert.equal(capture.eventFilterVersion, job === "BRD" ? 2 : FFLOGS_EVENT_FILTER_VERSION);
  }
});

test("unavailable report evidence survives reopening without memoizing ordinary API failures", async () => {
  const dir = await fixtureDirectory();
  const manifestSha = "d".repeat(64);
  const [entry] = fixtureEntry("WAR");
  const other = { ...entry, sample: { ...entry.sample, fightId: 2 } };
  const issue = "FFLogs 报告不存在或当前令牌无权读取。";
  const ledger = await openUnavailableLedger(dir, manifestSha);
  const online = ledger.wrap(async ([{ sample }]) => {
    throw new Error(sample.fightId === 1 ? issue : "FFLogs 返回报告数据结构无效（503）。");
  }, true);
  await assert.rejects(online([entry]), { message: issue });
  await assert.rejects(online([other]), /503/u);
  await ledger.save();
  const reopened = await openUnavailableLedger(dir, manifestSha);
  const offline = reopened.wrap(async () => "still retryable");
  await assert.rejects(offline([entry]), { message: issue });
  assert.equal(await offline([other]), "still retryable");
});

test("online publication replays the final shared event projection and matches a fresh offline run", async () => {
  const dir = await fixtureDirectory();
  const manifestSha = "e".repeat(64);
  const war = boardFor("WAR", [1], 5);
  const machinist = boardFor("MCH", [1], 10);
  machinist.eligible[0].reportCode = "zyxwvutsrqponmlk";
  machinist.eligible[1].fightId = 1;
  const plan = makePlan([war, machinist]);
  const unavailable = await openUnavailableLedger(dir, manifestSha);
  const signal = new AbortController().signal;
  const report = parseFflogsReport(rawReport("WAR", 4));
  const other = { ...report.actors[0], id: 8, gameId: 1_000_008, jobId: "MCH" };
  report.actors.push(other);
  report.fights[0].friendlyPlayerIds.push(8);
  const cachedActors = new Set();
  const captures = [];
  async function capture(entries, online) {
    if (entries[0].sample.reportCode !== reportCode) throw new Error("FFLogs 报告不存在或当前令牌无权读取。");
    const sources = entries.map((entry) => ({ entry, actorId: entry.board.jobId === "WAR" ? 7 : 8 }));
    if (online) for (const { actorId } of sources) cachedActors.add(actorId);
    assert.ok(sources.every(({ actorId }) => cachedActors.has(actorId)));
    const events = [...cachedActors].map((sourceID) => ({ ...rawDamage, sourceID }));
    captures.push({ online, events: events.length });
    return { report, events, sources, failed: [], eventFilterVersion: FFLOGS_EVENT_FILTER_VERSION };
  }
  const online = unavailable.wrap((entries) => capture(entries, true), true);
  const readOnly = unavailable.wrap((entries) => capture(entries, false));
  const outcomes = new Map();
  function context(capture, outcomes) {
    return {
      capture, outcomes, signal, concurrency: 1, counters: newCounters(), log() {},
      minimumDetermination: () => 1,
      analyze(timeline, { level }) { return { ...analysis(1, 1), jobId: timeline.actor.jobId, level }; },
    };
  }
  await collectPublication(plan, context(online, outcomes), readOnly);
  assert.deepEqual(captures.map(({ events }) => events), [1, 2, 2, 2]);
  const result = summarizePresets(plan.boards, outcomes);
  assert.doesNotThrow(() => assertPublishable(result));
  assert.equal(result.samples.find((sample) => sample.unavailable)?.issue, "FFLogs 报告不存在或当前令牌无权读取。");
  assert.ok(result.samples.filter(({ usedForPreset }) => usedForPreset).every(({ input, reportRevision }) =>
    input.eventCount === 2 && reportRevision === 4));
  await unavailable.save();
  const reopened = await openUnavailableLedger(dir, manifestSha);
  const offlineOutcomes = new Map();
  await collectPublication(plan, context(reopened.wrap((entries) => capture(entries, false)), offlineOutcomes));
  assert.deepEqual(summarizePresets(plan.boards, offlineOutcomes), result);
});

test("offline download and trial commands fail on ordinary missing or invalid inputs", async () => {
  const dir = await fixtureDirectory();
  const manifest = join(dir, "manifest.json");
  await writeFile(manifest, JSON.stringify(manifestFor([boardFor("WAR", [1])])));
  const script = fileURLToPath(new URL("./batch-coefficients.mjs", import.meta.url));
  const options = ["--offline", "--cache", dir, "--manifest", manifest, "--limit", "1"];
  for (const mode of [[], ["--download-only"]]) {
    const result = spawnSync(process.execPath, [script, ...options, ...mode], { encoding: "utf8" });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /需要重新读取或分析/u);
  }
});

async function cliRecoveryFixture({ unavailable = false } = {}) {
  const dir = await fixtureDirectory();
  const board = boardFor("WAR", [1, 2, 3, 4, 5]);
  for (const sample of board.eligible) Object.assign(sample, { name: "Fixture", server: "Example" });
  if (unavailable) board.eligible[0].reportCode = "qrstuvwxyzABCDEF";
  const manifestBytes = JSON.stringify(manifestFor([board]));
  const manifest = join(dir, "manifest.json");
  const token = join(dir, "token.txt");
  const mock = join(dir, "mock-fetch.mjs");
  const requests = join(dir, "requests.jsonl");
  const raw = rawReport("WAR", 4);
  raw.reportData.report.fights = board.eligible.map(({ fightId }) => ({ ...raw.reportData.report.fights[0], id: fightId }));
  await writeFile(manifest, manifestBytes);
  await writeFile(token, "fixture-token");
  await writeGzip(join(dir, `report-${reportCode}.json.gz`), parseFflogsReport(raw));
  // Preloading the mock replaces fetch for every request; there is no real-network fallback.
  await writeFile(mock, `
    import { appendFileSync } from "node:fs";
    let attempts = 0;
    let startThird, startPause, startPending;
    const third = new Promise((resolve) => { startThird = resolve; });
    const pause = new Promise((resolve) => { startPause = resolve; });
    const pending = new Promise((resolve) => { startPending = resolve; });
    const waitForAbort = (signal) => new Promise((_, reject) => {
      if (signal.aborted) reject(signal.reason);
      else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    const originalError = console.error;
    console.error = (...args) => {
      if (args.join(" ").includes("等待至")) startPause();
      originalError(...args);
    };
    globalThis.fetch = async (url, options) => {
      if (url !== "https://www.fflogs.com/api/v2/user" || options.headers.Authorization !== "Bearer fixture-token") {
        throw new Error("Unexpected request or token");
      }
      const { query, variables } = JSON.parse(options.body);
      const operation = query.includes("FflogsReport(") ? "report" : "events";
      appendFileSync(process.env.FFLOGS_MOCK_REQUESTS, JSON.stringify({ operation,
        reportCode: variables.reportCode, ...(variables.fightId && { fightId: variables.fightId }) }) + "\\n");
      const scenario = process.env.FFLOGS_MOCK_SCENARIO;
      if (operation === "report") return Response.json({ data: { reportData: { report: null } } });
      if (["unauthorized", "limited"].includes(scenario)) {
        if (variables.fightId === 1) {
          const wait = waitForAbort(options.signal);
          startPending();
          return wait;
        }
        if (variables.fightId === 2) {
          await pending;
          return new Response(null, { status: scenario === "unauthorized" ? 401 : 429 });
        }
      }
      if (scenario === "signal" && variables.fightId === 2) {
        const wait = waitForAbort(options.signal);
        setImmediate(() => process.emit("SIGTERM"));
        return wait;
      }
      if (scenario === "parallel" && variables.fightId === 2) {
        await third;
        return Response.json({ data: { batchQuota: { limitPerHour: 100, pointsSpentThisHour: 95,
          pointsResetIn: 3600, currentRequest: { total: 1 } }, reportData: { report: { revision: 4,
          events: { data: [${JSON.stringify(rawDamage)}], nextPageTimestamp: null } } } } });
      }
      if ((scenario === "outage" && variables.fightId === 4) ||
          (scenario === "recover" && variables.fightId === 4 && ++attempts <= 2) ||
          (scenario === "parallel" && variables.fightId === 1)) {
        if (scenario === "parallel" && ++attempts === 3) {
          startThird();
          let timeout;
          await Promise.race([pause, new Promise((resolve) => { timeout = setTimeout(resolve, 2000); })]);
          clearTimeout(timeout);
        }
        return new Response(null, { status: 503 });
      }
      return Response.json({ data: { reportData: { report: { revision: 4,
        events: { data: [${JSON.stringify(rawDamage)}], nextPageTimestamp: null } } } } });
    };
  `);
  const script = fileURLToPath(new URL("./batch-coefficients.mjs", import.meta.url));
  const run = (scenario, concurrency = 1, waitForQuota = true) => spawnSync(process.execPath, ["--import", pathToFileURL(mock).href, script,
    "--manifest", manifest, "--cache", dir, "--download-only", ...(waitForQuota ? ["--wait-for-quota"] : []),
    "--limit", "5", "--concurrency", String(concurrency)], {
    encoding: "utf8", timeout: 10_000, killSignal: "SIGKILL",
    env: { ...process.env, NODE_OPTIONS: "", FFLOGS_TOKEN_FILE: token,
      FFLOGS_MOCK_REQUESTS: requests, FFLOGS_MOCK_SCENARIO: scenario },
  });
  const readRequests = async () => (await readFile(requests, "utf8")).trim().split("\n").map(JSON.parse);
  const readStatus = async () => JSON.parse(await readFile(join(dir, "download-status.json"), "utf8"));
  const ledger = join(dir, `unavailable-${createHash("sha256").update(manifestBytes).digest("hex")}.json`);
  return { dir, ledger, requests, run, readRequests, readStatus };
}

test("CLI stops on repeated 503, persists prior cache and unavailable reports, and resumes transient failures", async () => {
  const fixture = await cliRecoveryFixture({ unavailable: true });
  const { dir, ledger, requests, run, readRequests, readStatus } = fixture;
  const cachedFight = { code: reportCode, fightId: 2, revision: 4, actorIds: [7],
    events: [rawDamage], eventFilterVersion: FFLOGS_EVENT_FILTER_VERSION };
  const cachedPath = join(dir, `fight-${reportCode}-2.json.gz`);
  await writeGzip(cachedPath, cachedFight);
  const originalCache = await readFile(cachedPath);

  const stopped = run("outage");
  assert.equal(stopped.error, undefined, stopped.stderr);
  assert.equal(stopped.status, 1, stopped.stderr);
  assert.match(stopped.stderr, /服务暂时不可用，已保留缓存.*503/u);
  assert.deepEqual(await readRequests(), [
    { operation: "report", reportCode: "qrstuvwxyzABCDEF" },
    { operation: "events", reportCode, fightId: 3 },
    ...Array.from({ length: 3 }, () => ({ operation: "events", reportCode, fightId: 4 })),
  ]);
  const status = await readStatus();
  assert.deepEqual([status.checkedFights, status.reusedFights, status.downloadedFights, status.roleSamples], [3, 1, 1, 3]);
  assert.equal(status.rate.requests, 5);
  assert.deepEqual(status.issues.map(({ rank, unavailable }) => [rank, unavailable]), [[1, true]]);
  const savedLedger = JSON.parse(await readFile(ledger, "utf8"));
  assert.deepEqual(savedLedger.reports.map(({ reportCode: code, fightId }) => [code, fightId]), [["qrstuvwxyzABCDEF", 1]]);
  assert.deepEqual(await readFile(cachedPath), originalCache);
  assert.deepEqual(JSON.parse(gunzipSync(await readFile(join(dir, `fight-${reportCode}-3.json.gz`)))).events, [rawDamage]);
  await assert.rejects(readFile(join(dir, `fight-${reportCode}-4.json.gz`)), { code: "ENOENT" });

  await writeFile(requests, "");
  const resumed = run("recover");
  assert.equal(resumed.error, undefined, resumed.stderr);
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.deepEqual(await readRequests(), [
    ...Array.from({ length: 3 }, () => ({ operation: "events", reportCode, fightId: 4 })),
    { operation: "events", reportCode, fightId: 5 },
  ]);
  const resumedStatus = await readStatus();
  assert.deepEqual([resumedStatus.checkedFights, resumedStatus.reusedFights, resumedStatus.downloadedFights,
    resumedStatus.roleSamples], [5, 2, 2, 5]);
  assert.equal(resumedStatus.rate.requests, 4);
  assert.deepEqual(JSON.parse(await readFile(ledger, "utf8")), savedLedger);
  for (const fightId of [4, 5]) {
    assert.deepEqual(JSON.parse(gunzipSync(await readFile(join(dir, `fight-${reportCode}-${fightId}.json.gz`)))).events, [rawDamage]);
  }
});

test("CLI interrupts a concurrent quota wait after repeated 503 and saves completed fights", async () => {
  const { dir, run, readRequests, readStatus } = await cliRecoveryFixture();
  const stopped = run("parallel", 2);
  assert.equal(stopped.error, undefined, `${stopped.error?.message ?? ""}\n${stopped.stderr}`);
  assert.equal(stopped.status, 1, stopped.stderr);
  assert.match(stopped.stderr, /等待至/u);
  assert.match(stopped.stderr, /服务暂时不可用，已保留缓存.*503/u);
  const calls = await readRequests();
  assert.deepEqual(calls.filter(({ fightId }) => fightId === 1),
    Array.from({ length: 3 }, () => ({ operation: "events", reportCode, fightId: 1 })));
  assert.deepEqual(calls.filter(({ fightId }) => fightId !== 1), [{ operation: "events", reportCode, fightId: 2 }]);
  const status = await readStatus();
  assert.deepEqual([status.checkedFights, status.downloadedFights, status.roleSamples], [1, 1, 1]);
  assert.deepEqual(status.issues, []);
  assert.deepEqual(JSON.parse(gunzipSync(await readFile(join(dir, `fight-${reportCode}-2.json.gz`)))).events, [rawDamage]);
});

test("CLI stops in-flight requests on authorization failure or a non-waiting quota failure", async () => {
  for (const [scenario, message] of [["unauthorized", /拒绝访问/u], ["limited", /查询额度不足/u]]) {
    const { run, readRequests, readStatus } = await cliRecoveryFixture();
    const stopped = run(scenario, 2, false);
    assert.equal(stopped.error, undefined, stopped.stderr);
    assert.equal(stopped.status, 1, stopped.stderr);
    assert.match(stopped.stderr, message);
    assert.deepEqual((await readRequests()).map(({ fightId }) => fightId).toSorted(), [1, 2]);
    const status = await readStatus();
    assert.deepEqual([status.checkedFights, status.downloadedFights, status.roleSamples], [0, 0, 0]);
    assert.deepEqual(status.issues, []);
  }
});

test("CLI handles a simulated SIGTERM by preserving completed fights and stopping in-flight requests", async () => {
  const { dir, run, readRequests, readStatus } = await cliRecoveryFixture();
  const stopped = run("signal");
  assert.equal(stopped.error, undefined, stopped.stderr);
  assert.equal(stopped.status, 1, stopped.stderr);
  assert.match(stopped.stderr, /批量读取已停止，可从缓存继续/u);
  assert.deepEqual((await readRequests()).map(({ fightId }) => fightId), [1, 2]);
  const status = await readStatus();
  assert.deepEqual([status.checkedFights, status.downloadedFights, status.roleSamples], [1, 1, 1]);
  assert.deepEqual(status.issues, []);
  assert.deepEqual(JSON.parse(gunzipSync(await readFile(join(dir, `fight-${reportCode}-1.json.gz`)))).events, [rawDamage]);
});

test("validates the visible character denominator and groups matching fight requests", () => {
  const boards = [boardFor("MNK"), boardFor("WAR")];
  const result = makePlan(boards, { limit: 1 });
  assert.equal(result.full, false);
  assert.deepEqual(result.initial.map(({ board, sample }) => [board.jobId, sample.rank]), [["MNK", 1], ["WAR", 1]]);
  assert.throws(() => makePlan([{ ...boards[0], totalRankedCharacters: 29 }]), /榜单清单/u);
  assert.throws(() => makePlan([{ ...boards[0], sampled: [boards[0].eligible[0], boards[0].eligible[0]] }]), /唯一/u);
  assert.throws(() => makePlan([boards[0], boards[0]]), /榜单清单/u);
  assert.throws(() => makePlan(boards, undefined, { requestedBoards: 3 }), /缺少已完成分组/u);
  assert.throws(() => makePlan(boards, undefined, { schemaVersion: 1 }), /版本/u);
  assert.throws(() => makePlan([boardFor("PLD")]), /榜单清单/u);
});

test("accepts only the complete job-level matrix for release and uses absolute ranks", () => {
  const boards = presetRankingBoards.map((row) => boardFor(row.jobId, [2, 8], 100, row));
  assert.equal(makePlan(boards).full, true);
  assert.equal(makePlan(boards.slice(1)).full, false);
  const board = boards[0];
  assert.throws(() => makePlan([{ ...board, eligible: [{ ...board.eligible[0], rank: 1 }, ...board.eligible.slice(1)] }]),
    /合格角色重复或顺序/u);
});

test("publication recomputes the original sample from eligible entries", () => {
  const valid = makePlan([boardFor("WAR", [1, 2, 3, 4, 5, 6])]);
  assert.doesNotThrow(() => assertStratifiedSelection(valid.boards));
  const modified = { ...valid.boards[0], sampled: valid.boards[0].sampled.toReversed() };
  assert.throws(() => assertStratifiedSelection([modified]), /分层结果不一致/u);
  assert.throws(() => assertStratifiedSelection(makePlan([boardFor("WAR")]).boards), /分层结果不一致/u);
});

test("replacements use eligible public reports and preserve previous attempts", () => {
  const { initial: [first, third], boards } = makePlan([boardFor("MNK")]);
  const key = (record) => `${record.board.key}:${record.sample.rank}`;
  const collected = new Map([
    [key(first), { entry: first, issue: "报告失效", unavailable: true }],
    [key(third), { entry: third }],
  ]);
  assert.deepEqual(chooseAlternatives(boards, collected).map(({ sample }) => sample.rank), [2, 4, 5, 6]);
  collected.set(key(first), { entry: first, issue: "离线缓存缺失", uncached: true });
  assert.deepEqual(chooseAlternatives(boards, collected), []);
  collected.set(key(first), { entry: first, issue: "服务超时" });
  assert.deepEqual(chooseAlternatives(boards, collected), []);
});

test("determination fallback uses traceable actual panels from the same encounter and job", () => {
  const { initial } = makePlan([boardFor("MNK", [1, 2, 3]), boardFor("WAR", [1, 2, 3])]);
  const outcomes = new Map(initial.map((entry) => {
    const { board, sample } = entry;
    const self = { reportCode, fightId: sample.fightId, actorId: 2, own: true, determination: 690 + sample.rank * 10,
      jobId: board.jobId, origin: "actor" };
    const party = { ...self, actorId: 4, own: false, determination: 999, jobId: "WHM", origin: "other-job-party" };
    return [`${board.key}:${sample.rank}`, { entry,
      determinationMissing: sample.rank === 3,
      determinationPanels: sample.rank === 3 ? [] : board.jobId === "WAR" ? [party] : [self, party],
    }];
  }));
  const references = chooseDeterminationCohorts(outcomes);
  const monk = references.get(`${duty.encounterId}-MNK:3`);
  assert.equal(monk.determination, 710);
  assert.deepEqual(monk.range, [700, 710]);
  assert.deepEqual(monk.donors.map(({ fightId, actorId }) => [fightId, actorId]), [[1, 2], [2, 2]]);
  const warrior = references.get(`${duty.encounterId}-WAR:3`);
  assert.equal(warrior.determination, 999);
  assert.ok(warrior.donors.every(({ jobId, origin }) => jobId === "WHM" && origin === "other-job-party"));
});

function analysis(critical, directHit, gcd, gcdSource) {
  return {
    coefficients: { critical, directHit }, gcd, gcdSource,
    sensitivity: { critical: [critical / 2, critical * 2], directHit: [directHit, directHit] },
    validation: { neutral: { rmsPercent: 2, maxPercent: 3, selectionLossPercent: 0.5 } },
    diagnostics: { weightBasis: "potency", totalPotency: 480 },
    validateCoefficients: ({ critical: fitted }) => {
      const delta = Math.abs(critical - fitted);
      return { rmsPercent: delta, maxPercent: delta, selectionLossPercent: delta };
    },
  };
}

const inputAudit = { actorId: 23, reportRevision: 0, input: {
  reportSha256: "a".repeat(64), eventsSha256: "b".repeat(64), eventCount: 100,
} };

test("publishes equal-player medians and validates the actual group and player holdout", () => {
  const { initial, boards } = makePlan([boardFor("MNK", [1, 2, 3])]);
  const outcomes = new Map(initial.map((entry) => [String(entry.sample.rank), { entry, actorId: 23, analysis:
    [analysis(1, 0.8, 1.94, "panel"), analysis(2, 1, 1.94, "estimated"), analysis(4, 1.2)][entry.sample.rank - 1] }]));
  const result = summarizePresets(boards, outcomes);
  assert.deepEqual(result.presets.map(({ gcd, critical, directHit, sampleCount }) => [gcd, critical, directHit, sampleCount]),
    [[undefined, 2, 1, 3], [1.94, 1.5, 0.9, 2]]);
  const [aggregate, stratum] = result.evidence[0].groups;
  assert.deepEqual(aggregate.gcdCounts, { panel: 1, estimated: 1, missing: 1 });
  assert.equal(aggregate.validation.group.rmsPercent, 1.290994);
  assert.equal(aggregate.validation.leaveOnePlayerOut.maxPercent, 2.5);
  assert.equal(stratum.validation.leaveOnePlayerOut.rmsPercent, 1);
  assert.equal(stratum.validation.pooledLeaveOnePlayerOut.rmsPercent, 1.457738);
  assert.deepEqual(stratum.holdoutBySample.map(({ rank, leaveOnePlayerOut, pooledLeaveOnePlayerOut }) =>
    [rank, leaveOnePlayerOut.coefficients.critical, pooledLeaveOnePlayerOut.coefficients.critical, leaveOnePlayerOut.errors.rmsPercent]),
  [[1, 2, 3, 1], [2, 1, 2.5, 1]]);
  assert.equal(stratum.published, true);
  assert.equal(result.presets[1].estimatedGcdCount, 1);
  assert.deepEqual(stratum.gcdGroupingSensitivity, {
    panelOnly: { sampleCount: 1, critical: 1, directHit: 0.8 },
    estimatedDownOneTier: { sampleCount: 1, critical: 1, directHit: 0.8 },
    estimatedUpOneTier: { sampleCount: 1, critical: 1, directHit: 0.8 },
  });
  assert.equal(result.samples[1].gcdSource, "estimated");
  assert.equal(result.samples[1].usedForPreset, true);
});

test("an estimated GCD stratum is omitted when equal to pooled or when the pooled holdout does better", () => {
  const run = (analyses) => {
    const { initial, boards } = makePlan([boardFor("MNK", analyses.map((_, i) => i + 1))]);
    const outcomes = new Map(initial.map((entry, index) => [index, { entry, actorId: 23, analysis: analyses[index] }]));
    const result = summarizePresets(boards, outcomes);
    assert.equal(result.presets.length, 1);
    assert.equal(result.evidence[0].groups[1].published, false);
    return result.evidence[0].groups[1];
  };
  const same = run([analysis(1, 1, 1.94, "estimated"), analysis(1, 1, 1.94, "estimated"), analysis(1, 1)]);
  assert.equal(same.exclusionReason, "same-coefficients");
  const weaker = run([analysis(1, 1, 1.94, "estimated"), analysis(5, 1, 1.94, "estimated"),
    ...Array.from({ length: 4 }, () => analysis(2, 1))]);
  assert.equal(weaker.exclusionReason, "pooled-leave-one-out-no-worse");
  assert.ok(weaker.validation.pooledLeaveOnePlayerOut.rmsPercent < weaker.validation.leaveOnePlayerOut.rmsPercent);
});

test("the neutral holdout can defeat a stratum and marks a published pooled preset", () => {
  const { initial, boards } = makePlan([boardFor("MNK", [1, 2, 3])]);
  const profiles = [analysis(1, 1, 1.94, "panel"), analysis(2, 1, 1.94, "estimated"), analysis(4, 1)];
  for (const profile of profiles) profile.validation.neutral = { rmsPercent: 0.1, maxPercent: 0.2, selectionLossPercent: 0 };
  const outcomes = new Map(initial.map((entry, index) => [index, { entry, actorId: 23, analysis: profiles[index] }]));
  const result = summarizePresets(boards, outcomes);
  assert.equal(result.presets.length, 1);
  assert.equal(result.presets[0].neutralPreferred, true);
  assert.equal(result.evidence[0].groups[1].exclusionReason, "neutral-no-worse");
});

test("a replacement round never adds more than 100 fitted players to one preset", () => {
  const board = boardFor("MNK", [], 540);
  board.sampled = board.eligible.slice(1, 101);
  const outcomes = new Map(board.eligible.map((sample) => [sample.rank, {
    entry: { board, sample, original: board.sampled.includes(sample) },
    analysis: analysis(1, 1),
  }]));
  const result = summarizePresets([board], outcomes);
  assert.equal(result.presets[0].sampleCount, 100);
  assert.equal(result.evidence[0].analyzed, 103);
  assert.deepEqual(result.samples.filter(({ usedForPreset }) => !usedForPreset).map(({ rank }) => rank), [6, 107, 108]);
});

test("publication records unavailable or missing references only after exhausting the band", () => {
  const mockBoard = boardFor("MNK", [1, 2, 3, 4, 5]);
  mockBoard.eligible[5].reportCode = undefined;
  const { initial, boards } = makePlan([mockBoard]);
  const outcomes = new Map(initial.slice(1).map((entry) => [entry.sample.rank, { entry, ...inputAudit, analysis: analysis(1, 1) }]));
  assert.throws(() => assertPublishable(summarizePresets(boards, outcomes)), /合格报告未尝试/u);
  const entry = initial[0];
  outcomes.set(entry.sample.rank, { entry, issue: "invalid report payload" });
  assert.throws(() => assertPublishable(summarizePresets(boards, outcomes)), /1 个样本有待修复/u);
  outcomes.set(entry.sample.rank, { entry, issue: "archive inaccessible", unavailable: true });
  const exhausted = summarizePresets(boards, outcomes);
  assert.doesNotThrow(() => assertPublishable(exhausted));
  assert.equal(exhausted.evidence[0].successful, 4);
  assert.equal(exhausted.evidence[0].eligibleUnattemptedCount, 0);
  assert.deepEqual(exhausted.evidence[0].ranksWithoutReport, [6]);
  assert.deepEqual(chooseAlternatives(boards,outcomes), []);
});

test("confirmed unreplayable reports stay attributable and use only eligible substitutes", () => {
  const { initial, boards } = makePlan([boardFor("MCH", [1, 2, 3, 4, 5, 6])]);
  const miss = initial[2];
  const attempted = new Map(initial.filter((entry) => entry !== miss).map((entry) =>
    [entry.sample.rank, { entry, ...inputAudit, analysis: analysis(1, 1) }]));
  attempted.set(3, { entry: miss, ...inputAudit, issue: "confirmed missing potency", unreplayable: true });
  const result = summarizePresets(boards, attempted);
  assert.equal(result.samples[2].unreplayable, true);
  assert.equal(result.evidence[0].unreplayableCount, 1);
  assert.equal(summarizePublication(result).unreplayableSamples, 1);
  assert.doesNotThrow(() => assertPublishable(result));
  assert.throws(() => assertPublishable(summarizePresets(boards, new Map(attempted).set(3, {
    entry: miss, issue: "ordinary parsing error",
  }))), /1 个样本有待修复/u);
  assert.throws(() => assertPublishable(summarizePresets(boards, new Map(attempted).set(3, {
    entry: miss, reportRevision: 0, issue: "unverified source", unreplayable: true,
  }))), /输入证据不完整/u);
  assert.throws(() => assertPublishable(summarizePresets(boards, new Map(attempted).set(3, {
    entry: miss, ...inputAudit, reportRevision: undefined, issue: "unversioned source", unreplayable: true,
  }))), /非负整数报告版本/u);
  assert.throws(() => assertNoRetryableIssues(new Map(attempted).set(3, { entry: miss, issue: "FFLogs HTTP 503" })),
    /503/u);
  assert.doesNotThrow(() => assertNoRetryableIssues(attempted));
});

test("sample publication records source bindings and generates only the designated README region", () => {
  const { initial, boards } = makePlan([boardFor("MNK")]);
  const first = analysis(1, 1, 1.94, "panel");
  first.diagnostics = { ...first.diagnostics, criticalBuffEvents: 7, directBuffEvents: 2,
    missingHitSnapshots: 3, missingDotSnapshots: 1, zeroPotencyEvents: 1, includesChakra: true,
    resourceEstimates: ["chakraSpend"], warnings: ["recorded warning"] };
  const outcomes = new Map(initial.map((entry, index) => [index, { entry, ...inputAudit, eventFilterVersion: 3,
    analysis: index === 0 ? first : analysis(1.1, 1, 1.94, "estimated") }]));
  const result = summarizePresets(boards, outcomes);
  const summary = summarizePublication(result);
  assert.deepEqual(summary.gcdSources, { panel: 1, estimated: 1 });
  assert.equal(summary.jobs[0].weightedPotency, 960);
  assert.equal(summary.jobs[0].ownCriticalBuffEvents, 7);
  assert.equal(summary.jobs[0].resourceEstimateSamples, 1);
  assert.equal(summary.validation.neutral.rmsPercent, 2);
  assert.equal(summary.validation.leaveOnePlayerOut.rmsPercent, 0.1);
  const checksum = combatInputChecksum(result.samples);
  assert.equal(combatInputChecksum(JSON.parse(JSON.stringify(result.samples))), checksum);
  result.samples[1].input = { ...result.samples[1].input, eventsSha256: "c".repeat(64) };
  assert.notEqual(combatInputChecksum(result.samples), checksum);
  const start = "<!-- FFLOGS SAMPLE SUMMARY START -->";
  const end = "<!-- FFLOGS SAMPLE SUMMARY END -->";
  const readme = ["intro", start, "previous", end, "end"].join("\r\n");
  assert.equal(replaceSampleSummary(readme, "updated\nsecond line"),
    ["intro", start, "updated", "second line", end, "end"].join("\r\n"));
  assert.throws(() => replaceSampleSummary("missing marker", "result"), /唯一的生成摘要区/u);
});

test("median of a four-decimal tie rounds half up in coefficient units", () => {
  const { initial, boards } = makePlan([boardFor("MNK")]);
  const outcomes = new Map(initial.map((entry, index) => [index, {
    entry, analysis: index === 0 ? analysis(1, 0.9999) : analysis(1.0001, 1),
  }]));
  const [preset] = summarizePresets(boards, outcomes).presets;
  assert.equal(preset.critical, 1.0001);
  assert.equal(preset.directHit, 1);
});

test("a late prior-window response cannot renew throttling after reset", () => {
  const observation = (spent, reset) => ({ limitPerHour: 3600, pointsSpentThisHour: spent, pointsResetIn: reset,
    currentRequest: { total: 1 } });
  const prior = reconcileQuota(undefined, observation(3598, 1), 0);
  const now = reconcileQuota(prior, observation(2, 3599), 2000);
  assert.equal(now.spent, 3);
  assert.equal(reconcileQuota(now, observation(3599, 0), 2100), now);
  assert.equal(reconcileQuota(now, observation(1, 3599), 2200), now);
  assert.equal(reconcileQuota(now, observation(10, 3599), 2250).spent, 11);
});
