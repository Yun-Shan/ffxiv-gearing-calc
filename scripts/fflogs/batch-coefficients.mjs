import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs, promisify } from "node:util";
import { gzip, gunzip } from "node:zlib";
import { COEFFICIENT_SCALE, damageCoefficientsError } from "../../src/domain/damage-coefficients.ts";
import { shellPotencySource } from "../../src/fflogs/shell-potencies.ts";
import {
  FFLOGS_EVENT_FILTER_VERSION, fflogsFightPlayers, isLoggingActor, normalizeFflogsTimeline,
  readFflogsFightEvents, readFflogsGaugeEvents, readFflogsReport,
} from "../../src/fflogs/report.ts";
import { UnreplayableReportError } from "../../src/fflogs/unreplayable-report.ts";
import { createCliClient } from "./credentials.mjs";
import {
  eligibleRankBand, hasRankedReport, presetRankingBoards, rankingManifestVersion,
  rankingMetric, rankingPercentileMethod, rankingSampleLimit, resolveRankActor, stratifiedPlayers,
} from "./rankings.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const temporaryRoot = join(root, ".tmp");
const compress = promisify(gzip);
const decompress = promisify(gunzip);
const quotaFields = "batchQuota: rateLimitData { limitPerHour pointsSpentThisHour pointsResetIn currentRequest }";
const isPositiveInt = (number) => Number.isSafeInteger(number) && number > 0;
const isReportRevision = (number) => Number.isSafeInteger(number) && number >= 0;
const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const hashJson = (value) => sha256(JSON.stringify(value));
const fightKey = ({ reportCode, fightId }) => `${reportCode}-${fightId}`;
const sampleKey = ({ board, sample }) => `${board.key}:${sample.rank}`;
const requiredBoards = new Map(presetRankingBoards.map((board) => [board.key, board]));

export function makeCollectionPlan(manifest, { encounters, jobs, limit = Infinity } = {}) {
  if (!Array.isArray(manifest?.boards) || manifest.boards.length !== manifest.completeBoards ||
      manifest.requestedBoards !== manifest.completeBoards) {
    throw new Error("榜单清单缺少已完成分组。");
  }
  if (manifest.schemaVersion !== rankingManifestVersion || manifest.metric !== rankingMetric ||
      manifest.percentileMethod !== rankingPercentileMethod || manifest.sampleLimit !== rankingSampleLimit) {
    throw new Error("榜单清单的版本、指标或取样口径不一致。");
  }
  const groups = new Map();
  for (const board of manifest.boards) {
    const required = requiredBoards.get(board?.key);
    const rankCount = board?.totalRankedCharacters;
    const band = Number.isSafeInteger(rankCount) && rankCount >= 0 ? eligibleRankBand(rankCount) : undefined;
    if (!required || board.encounterId !== required.encounterId || board.zoneId !== required.zoneId ||
        board.dutyId !== required.dutyId || board.level !== required.level || board.jobId !== required.jobId ||
        board.spec !== required.spec || board.metric !== rankingMetric || !band ||
        board.firstEligibleRank !== band.firstEligibleRank || board.lastEligibleRank !== band.lastEligibleRank ||
        board.eligibleCount !== band.eligibleCount ||
        groups.has(board.key) || !Array.isArray(board.sampled) || !Array.isArray(board.eligible) ||
        board.eligibleCount !== board.eligible.length || board.sampled.length > rankingSampleLimit) {
      throw new Error("榜单清单的副本、职业、级别或样本范围有误。");
    }
    const eligible = new Map();
    const identities = new Set();
    for (const [index, entry] of board.eligible.entries()) {
      if (entry.rank !== band.firstEligibleRank + index || typeof entry.identity !== "string" || identities.has(entry.identity)) {
        throw new Error(`${board.key} 的合格角色重复或顺序有误。`);
      }
      identities.add(entry.identity);
      eligible.set(entry.rank, entry);
    }
    const seen = new Set();
    for (const sample of board.sampled) {
      const entry = eligible.get(sample.rank);
      if (!entry || seen.has(sample.rank) || entry.identity !== sample.identity ||
          entry.reportCode !== sample.reportCode || entry.fightId !== sample.fightId ||
          !hasRankedReport(sample)) {
        throw new Error(`${board.key} 的已选样本缺少合格且唯一的 FFLogs 战斗来源。`);
      }
      seen.add(sample.rank);
    }
    const selected = (!encounters || encounters.includes(board.encounterId)) && (!jobs || jobs.includes(board.jobId));
    groups.set(board.key, { board: { ...board, name: required.name, sampled: board.sampled.map((sample) => eligible.get(sample.rank)) }, selected });
  }
  const boards = [...groups.values()].filter(({ selected }) => selected).map(({ board }) => board);
  if (!boards.length) throw new Error("筛选后的绝境战榜单为空。");
  // Interleave ranks so the early rounds cover all requested encounter/job pairs.
  const initial = [];
  for (let slot = 0; slot < rankingSampleLimit; slot++) for (const board of boards) {
    const sample = board.sampled[slot];
    if (sample) initial.push({ board, sample, original: true });
  }
  const fights = Map.groupBy(initial, ({ sample }) => fightKey(sample));
  return { boards, initial: [...fights.values()].slice(0, limit).flat(), bounded: limit !== Infinity, full:
    limit === Infinity && boards.length === requiredBoards.size };
}

export function assertStratifiedSelection(boards) {
  for (const board of boards) {
    const expected = stratifiedPlayers(board.eligible);
    if (board.sampled.length !== expected.length || board.sampled.some((sample, index) => {
      const candidate = expected[index];
      return sample.rank !== candidate.rank || sample.identity !== candidate.identity ||
        sample.reportCode !== candidate.reportCode || sample.fightId !== candidate.fightId;
    })) {
      throw new Error(`${board.key} 的首选角色和公开榜单区间的分层结果不一致。`);
    }
  }
}

class BatchStop extends Error {}

export function reconcileQuota(previous, rate, timestamp) {
  if (!Number.isFinite(rate?.limitPerHour) || !Number.isFinite(rate.pointsSpentThisHour) ||
      !Number.isFinite(rate.pointsResetIn)) return previous;
  const next = { limit: rate.limitPerHour,
    spent: rate.pointsSpentThisHour + (Number(rate.currentRequest?.total) || 0),
    resetAt: timestamp + rate.pointsResetIn * 1000 };
  // Reset countdowns are whole seconds, and concurrent responses finish out
  // of order. Compare windows before comparing spending within one window.
  if (!previous || next.resetAt > previous.resetAt + 5000) return next;
  if (next.resetAt < previous.resetAt - 5000 || next.spent < previous.spent) return previous;
  return next;
}

/** Reuse the production report/continuation queries, adding only quota telemetry. */
function monitorQuota(base, { concurrency, waitForQuota, controller, log }) {
  const { signal } = controller;
  let quota;
  let pause;
  let requests = 0;
  let points = 0;
  let windowEpoch = 0;
  const margin = Math.max(5, concurrency * 2 + 1);
  function stopBatch(message) {
    const error = new BatchStop(message);
    controller.abort(error);
    throw error;
  }
  async function awaitCapacity(retryAfterSeconds) {
    const now = Date.now();
    const retry = retryAfterSeconds !== undefined ? now + 1000 * Math.max(1, retryAfterSeconds) : undefined;
    const reset = quota && quota.resetAt > now ? quota.resetAt : undefined;
    const until = retry ?? reset ?? now + 60_000;
    if (!waitForQuota) stopBatch(`FFLogs 查询额度不足。${new Date(until).toISOString()} 后可从缓存继续。`);
    if (!pause) {
      pause = (async () => {
        log(`FFLogs 额度达到上限附近，等待至 ${new Date(until).toISOString()} 后继续。`);
        while (Date.now() <= until) await delay(Math.min(until - Date.now() + 1000, 30_000), undefined, { signal });
        quota = undefined;
        windowEpoch++;
      })().finally(() => { pause = undefined; });
    }
    return pause;
  }
  return {
    stats: () => ({ requests, points, quota }),
    async query(document, variables, querySignal = signal) {
      if (document.trimStart().startsWith("query ")) document = document.replace("{", `{ ${quotaFields}`);
      else throw new Error("查询额度监控仅接受命名 GraphQL 查询。");
      let transientAttempts = 0;
      let resetRetries = 0;
      while (true) {
        await pause;
        signal?.throwIfAborted();
        if (quota && quota.resetAt > Date.now() && quota.limit - quota.spent <= margin) await awaitCapacity();
        const requestEpoch = windowEpoch;
        try {
          requests++;
          const response = await base.query(document, variables, querySignal);
          const rate = response.batchQuota;
          points += Number(rate?.currentRequest?.total) || 0;
          if (requestEpoch === windowEpoch) quota = reconcileQuota(quota, rate, Date.now());
          return response;
        } catch (error) {
          signal?.throwIfAborted();
          if (error.status === 401) stopBatch(error.message);
          if (error.status === 429) {
            if (requestEpoch !== windowEpoch) continue;
            // FFLogs can briefly reject a request just after other requests
            // already reported the fresh hour and ample available points.
            const justReset = quota && Date.now() + 3_580_000 < quota.resetAt && quota.limit - quota.spent > margin;
            if (justReset && ++resetRetries <= 2) {
              await delay(3000 * resetRetries, undefined, { signal });
              continue;
            }
            await awaitCapacity(error.retryAfterSeconds);
            continue;
          }
          const temporary = error.status >= 500 || /超时|无法连接/u.test(error.message);
          if (!temporary) throw error;
          if (++transientAttempts >= 3) {
            if (waitForQuota) stopBatch(`FFLogs 服务暂时不可用，已保留缓存。${formatError(error)}`);
            throw error;
          }
          await delay(transientAttempts * 1000, undefined, { signal });
        }
      }
    },
  };
}

async function saveAtomic(path, data, workspace) {
  const temporary = join(workspace, `write-${randomUUID()}.tmp`);
  await writeFile(temporary, data, { flag: "wx" });
  await rename(temporary, path);
}

async function cachedGzip(path) {
  try {
    return JSON.parse(await decompress(await readFile(path)));
  } catch (error) {
    if (error.code !== "ENOENT") throw new Error(`缓存 ${path} 无法读取。`, { cause: error });
  }
}

class CacheMiss extends Error {}

export function reportCache(directory, client, signal, counters) {
  const pendingReports = new Map();
  async function getReport(code, force = false) {
    const existing = pendingReports.get(code);
    if (existing && !force) return existing;
    if (existing) await existing;
    const path = join(directory, `report-${code}.json.gz`);
    const task = (async () => {
      const cached = force ? undefined : await cachedGzip(path);
      if (cached !== undefined) {
        if (cached.code !== code) throw new Error(`报告缓存编号与 ${code} 不一致。`);
        if (isReportRevision(cached.revision)) return cached;
      }
      if (!client) throw new CacheMiss(cached === undefined
        ? "报告目录未缓存。" : "报告目录缓存缺少有效版本号，请在线重新读取。");
      const report = await readFflogsReport(client, code, signal);
      if (report.code !== code || !isReportRevision(report.revision)) throw new Error("FFLogs 报告目录编号或版本号无效。");
      await saveAtomic(path, await compress(JSON.stringify(report)), directory);
      return report;
    })().finally(() => pendingReports.delete(code));
    pendingReports.set(code, task);
    return task;
  }

  return async function capture(entries, force = false) {
    signal.throwIfAborted();
    const primary = entries[0].sample;
    const report = await getReport(primary.reportCode, force);
    if (report.archiveAccessible === false) throw new Error("当前 FFLogs 令牌无法读取此归档报告。");
    const sources = [];
    const failed = [];
    for (const entry of entries) {
      try {
        sources.push({ entry, actorId: resolveRankActor(report, entry.board, entry.sample) });
      } catch (error) {
        failed.push({ entry, error });
      }
    }
    if (!sources.length) return { report, sources, failed, events: [] };
    const path = join(directory, `fight-${fightKey(primary)}.json.gz`);
    const cached = await cachedGzip(path);
    if (cached !== undefined && (!Array.isArray(cached.actorIds) || !Array.isArray(cached.events) ||
        cached.code !== report.code || cached.fightId !== primary.fightId ||
        ![1, 2, FFLOGS_EVENT_FILTER_VERSION].includes(cached.eventFilterVersion ?? 1))) {
      throw new Error("战斗缓存的身份或事件结构有误。");
    }
    const sameRevision = isReportRevision(cached?.revision) && cached.revision === report.revision;
    const coversActors = cached?.events.length && sameRevision &&
      sources.every(({ actorId }) => cached.actorIds.includes(actorId));
    const oldProjection = (cached?.eventFilterVersion ?? 1) < 3;
    const uploaderMonk = oldProjection && coversActors && sources.some(({ entry, actorId }) =>
      entry.board.jobId === "MNK" && isLoggingActor(actorId, cached.events));
    if (!force && coversActors && !uploaderMonk) {
      // Bard only reads gauges strictly before a consumption. Monk also
      // compares order within the same millisecond and needs a full refresh.
      const needsBardGauge = oldProjection && !cached.gaugesChecked &&
        sources.some(({ entry, actorId }) => entry.board.jobId === "BRD" && isLoggingActor(actorId, cached.events));
      if (needsBardGauge && !cached.events.some((event) => event.type === "gaugeupdate")) {
        if (!client) throw new CacheMiss("上传者的职业量谱事件未缓存。");
        let extra;
        try {
          extra = await readFflogsGaugeEvents(client, report, primary.fightId, signal);
        } catch (error) {
          if (/报告在读取时已更新/u.test(error.message)) return capture(entries, true);
          throw error;
        }
        cached.events.push(...extra);
        cached.gaugesChecked = true;
        await saveAtomic(path, await compress(JSON.stringify(cached)), directory);
      }
      counters.reusedFights++;
      return { report, sources, failed, events: cached.events, eventFilterVersion: cached.eventFilterVersion ?? 1 };
    }
    if (!client) {
      if (uploaderMonk) throw new CacheMiss("旧缓存缺少武僧量谱的同毫秒事件顺序，请在线重新读取。");
      if (cached !== undefined && !sameRevision) throw new CacheMiss("战斗事件缓存缺少匹配的报告版本，请在线重新读取。");
      throw new CacheMiss("该战斗或所选角色的事件未缓存。");
    }
    const selectable = new Set(fflogsFightPlayers(report, primary.fightId).map(({ id }) => id));
    const earlierActors = sameRevision ? cached.actorIds.filter((id) => selectable.has(id)) : [];
    const actorIds = [...new Set([...sources.map(({ actorId }) => actorId), ...earlierActors])].sort((a, b) => a - b);
    let events;
    try {
      events = await readFflogsFightEvents(client, report, primary.fightId, signal, actorIds);
    } catch (error) {
      if (!force && /报告在读取时已更新/u.test(error.message)) return capture(entries, true);
      throw error;
    }
    if (!events.length) throw new Error("FFLogs 返回空的战斗事件。");
    await saveAtomic(path, await compress(JSON.stringify({ code: report.code, revision: report.revision, fightId: primary.fightId,
      eventFilterVersion: FFLOGS_EVENT_FILTER_VERSION, actorIds, events })), directory);
    counters.downloadedFights++;
    return { report, sources, failed, events, eventFilterVersion: FFLOGS_EVENT_FILTER_VERSION };
  };
}

function formatError(error) {
  return String(error?.message ?? error).replace(/[\r\n]+/g, " ").slice(0, 360);
}

function isUnavailableReport(error) {
  return /令牌无法读取此归档报告|FFLogs 报告不存在或当前令牌无权读取|(?:report|log) (?:is not public|not found|is private|is archived|is not accessible)/iu.test(error.message);
}

/** Keep explicit report-level failures for replays of this ranking snapshot. */
export async function openUnavailableLedger(directory, manifestSha256) {
  const path = join(directory, `unavailable-${manifestSha256}.json`);
  let saved;
  try {
    saved = JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const reports = new Map();
  if (saved !== undefined) {
    if (saved?.schemaVersion !== 1 || saved.manifestSha256 !== manifestSha256 || !Array.isArray(saved.reports)) {
      throw new Error("不可访问报告证据的版本或榜单清单不一致。");
    }
    for (const entry of saved.reports) {
      if (!hasRankedReport(entry) || typeof entry.issue !== "string" ||
          !isUnavailableReport({ message: entry.issue }) || reports.has(fightKey(entry))) {
        throw new Error("不可访问报告证据缺少明确的报告级失败。");
      }
      reports.set(fightKey(entry), entry);
    }
  }
  let changed = false;
  return {
    wrap(capture, remember = false) {
      return async (entries) => {
        const { reportCode, fightId } = entries[0].sample;
        const key = fightKey({ reportCode, fightId });
        const prior = reports.get(key);
        if (prior) throw new Error(prior.issue);
        try {
          return await capture(entries);
        } catch (error) {
          if (remember && isUnavailableReport(error)) {
            const issue = formatError(error);
            if (!isUnavailableReport({ message: issue })) throw error;
            reports.set(key, { reportCode, fightId, issue });
            changed = true;
          }
          throw error;
        }
      };
    },
    async save() {
      if (!changed) return;
      const sorted = [...reports.keys()].sort().map((key) => reports.get(key));
      await saveAtomic(path, JSON.stringify({ schemaVersion: 1, manifestSha256, reports: sorted }, null, 2) + "\n", directory);
      changed = false;
    },
  };
}

function assertAnalysis(analysis, entry) {
  if (analysis?.jobId !== entry.board.jobId || analysis.level !== entry.board.level ||
      !analysis.coefficients || damageCoefficientsError(analysis.coefficients) ||
      analysis.gcd !== undefined && (!Number.isFinite(analysis.gcd) || analysis.gcd <= 0 || analysis.gcd > 2.5 ||
        Math.round(analysis.gcd * 100) / 100 !== analysis.gcd)) {
    throw new Error("分析输出的职业、等级、GCD 或系数无效。");
  }
}

async function collect(entries, {
  capture, analyze, minimumDetermination, outcomes, counters, log, concurrency, signal, stats, cohortReferences,
}) {
  const fights = [...Map.groupBy(entries, ({ sample }) => fightKey(sample)).values()];
  let index = 0;
  let stop;
  const workers = await Promise.allSettled(Array.from({ length: Math.min(concurrency, fights.length) }, async () => {
    while (!stop && index < fights.length) {
      signal.throwIfAborted();
      const entries = fights[index++];
      try {
        const { report, sources, failed, events, eventFilterVersion } = await capture(entries);
        const input = analyze && sources.length ? {
          reportSha256: hashJson(report), eventsSha256: hashJson(events), eventCount: events.length,
        } : undefined;
        for (const { entry, error } of failed) outcomes.set(sampleKey(entry), { entry, issue: formatError(error) });
        for (const { entry, actorId } of sources) {
          const record = { entry, actorId, reportRevision: report.revision, logVersion: report.logVersion,
            gameVersion: report.gameVersion, eventFilterVersion, input };
          outcomes.set(sampleKey(entry), record);
          if (!analyze) continue;
          const cohort = cohortReferences?.get(sampleKey(entry));
          try {
            const timeline = normalizeFflogsTimeline(report, entry.sample.fightId, actorId, events);
            record.determinationPanels = timeline.partyCombatantInfo.flatMap(({ actorId: donorId, info }) => {
              if (info.level !== entry.board.level || !isPositiveInt(info.determination) ||
                  info.determination < minimumDetermination(entry.board.level)) return [];
              const own = donorId === actorId;
              const jobId = own ? timeline.actor.jobId : timeline.actors.find(({ id }) => id === donorId)?.jobId;
              const origin = own ? "actor" : !jobId ? "unidentified-party" :
                jobId === timeline.actor.jobId ? "same-job-party" : "other-job-party";
              return [{ reportCode: report.code, fightId: entry.sample.fightId, actorId: donorId,
                determination: info.determination, own, jobId, origin }];
            });
            const analysis = analyze(timeline, { level: entry.board.level, ...(cohort ? {
              referenceDetermination: cohort.determination, referenceDeterminationRange: cohort.range,
            } : {}) });
            assertAnalysis(analysis, entry);
            record.analysis = analysis;
            if (cohort && analysis.reference.origins.determination === "cohort") record.determinationCohort = cohort;
          } catch (error) {
            record.issue = formatError(error);
            if (error instanceof UnreplayableReportError) record.unreplayable = true;
            if (!cohort && /日志缺少可用的 determination 参考值/u.test(record.issue)) record.determinationMissing = true;
          }
        }
      } catch (error) {
        if (error instanceof BatchStop) {
          stop = error;
          return;
        }
        signal.throwIfAborted();
        for (const entry of entries) {
          outcomes.set(sampleKey(entry), { entry, issue: formatError(error),
            unavailable: isUnavailableReport(error), uncached: error instanceof CacheMiss });
        }
      }
      counters.checkedFights++;
      if (counters.checkedFights % 25 === 0) {
        const rate = stats?.();
        log(`已处理 ${counters.checkedFights} 场，下载 ${counters.downloadedFights}，复用 ${counters.reusedFights}，异常 ${[...outcomes.values()].filter(({ issue }) => issue).length}。` +
          (rate?.quota ? ` FFLogs ${Math.round(rate.quota.spent)}/${rate.quota.limit} 点，本次 ${rate.points.toFixed(1)} 点。` : ""));
      }
    }
  }));
  signal.throwIfAborted();
  if (stop) throw stop;
  const rejected = workers.find((worker) => worker.status === "rejected");
  if (rejected) throw rejected.reason;
}

const recordsByBoard = (outcomes) => Map.groupBy(outcomes.values(), ({ entry }) => entry.board.key);

export function chooseDeterminationCohorts(outcomes) {
  const references = new Map();
  for (const sameBoard of recordsByBoard(outcomes).values()) {
    const panels = sameBoard.flatMap(({ determinationPanels }) => determinationPanels ?? []);
    const unique = new Map();
    const own = panels.some((panel) => panel.own);
    for (const panel of panels) {
      if (!own || panel.own) unique.set(`${panel.reportCode}:${panel.fightId}:${panel.actorId}`, panel);
    }
    const donors = [...unique.values()].sort((left, right) => left.determination - right.determination ||
      (left.reportCode > right.reportCode) - (left.reportCode < right.reportCode) ||
      left.fightId - right.fightId || left.actorId - right.actorId);
    if (!donors.length) continue;
    const cohort = { determination: donors[Math.floor(donors.length / 2)].determination,
      range: [donors[0].determination, donors.at(-1).determination], donors };
    for (const record of sameBoard) {
      if (record.determinationMissing) references.set(sampleKey(record.entry), cohort);
    }
  }
  return references;
}

export function chooseAlternatives(boards, outcomes) {
  const byBoard = recordsByBoard(outcomes);
  const pending = [];
  for (const board of boards) {
    const records = byBoard.get(board.key) ?? [];
    const actual = records.filter(({ issue }) => !issue);
    const desired = Math.min(rankingSampleLimit, board.eligibleCount);
    if (actual.length >= desired || records.some(({ issue, unavailable, unreplayable, determinationMissing }) =>
      issue && !unavailable && !unreplayable && !determinationMissing)) continue;
    const available = new Map(board.eligible.filter(hasRankedReport).map((entry) => [entry.rank, entry]));
    for (const { entry } of records) available.delete(entry.sample.rank);
    const recovered = new Set(actual.map(({ entry }) => entry.replacesRank));
    const missedRanks = records.filter(({ entry, issue }) => entry.original && issue)
      .map(({ entry }) => entry.sample.rank).filter((rank) => !recovered.has(rank)).sort((left, right) => left - right);
    const midpoint = (board.firstEligibleRank + board.lastEligibleRank) / 2;
    for (let index = 0; index < desired - actual.length; index++) {
      const replacesRank = missedRanks[index];
      const target = replacesRank ?? midpoint;
      const nearest = [...available.values()].sort((left, right) => Math.abs(left.rank - target) -
        Math.abs(right.rank - target) || left.rank - right.rank)[0];
      if (!nearest) break;
      available.delete(nearest.rank);
      pending.push({ board, sample: nearest, original: false, replacesRank });
    }
  }
  return pending;
}

function retryableIssues(outcomes) {
  return [...outcomes.values()].filter(({ issue, unavailable, unreplayable }) => issue && !unavailable && !unreplayable);
}

export function assertNoRetryableIssues(outcomes) {
  const issues = retryableIssues(outcomes);
  if (issues.length) {
    const { entry, issue } = issues[0];
    throw new Error(`有 ${issues.length} 个样本需要重新读取或分析。首个问题为 ${entry.board.key} 第 ${entry.sample.rank} 名，${issue}`);
  }
}

async function collectSelected(plan, collection) {
  const { analyze, outcomes, log } = collection;
  async function refineCohortReferences() {
    if (!analyze) return;
    const cohortReferences = chooseDeterminationCohorts(outcomes);
    if (!cohortReferences.size) return;
    const retry = [...cohortReferences.keys()].map((key) => outcomes.get(key).entry);
    log(`使用同副本职业组其他报告的实测信念重算 ${retry.length} 名角色。`);
    await collect(retry, { ...collection, cohortReferences });
  }
  await collect(plan.initial, collection);
  await refineCohortReferences();
  if (plan.bounded) return;
  for (;;) {
    const alternatives = chooseAlternatives(plan.boards, outcomes);
    if (!alternatives.length) break;
    log(`在同一合格榜单区间补取 ${alternatives.length} 名角色。`);
    await collect(alternatives, collection);
    await refineCohortReferences();
  }
}

export async function collectPublication(plan, collection, readOnlyCapture) {
  await collectSelected(plan, collection);
  if (!readOnlyCapture) return;
  const fetched = new Set();
  for (;;) {
    collection.log("使用最终只读战斗缓存重新择样并拟合。");
    collection.outcomes.clear();
    await collectSelected(plan, { ...collection, capture: readOnlyCapture });
    const issues = retryableIssues(collection.outcomes);
    if (!issues.length || issues.some(({ uncached }) => !uncached)) return;
    const pending = issues.map(({ entry }) => entry);
    if (pending.some((entry) => fetched.has(sampleKey(entry)))) return;
    for (const entry of pending) fetched.add(sampleKey(entry));
    collection.log(`只读择样发现 ${pending.length} 个新增缓存请求，补齐后重新拟合。`);
    const repair = new Map();
    await collect(pending, { ...collection, analyze: undefined, outcomes: repair });
    for (const issue of retryableIssues(repair)) collection.outcomes.set(sampleKey(issue.entry), issue);
    if (retryableIssues(repair).length) return;
  }
}

const roundPercent = (value) => Math.round(value * 1_000_000) / 1_000_000;

function quantile(values, fraction) {
  const sorted = values.toSorted((a, b) => a - b);
  const position = (sorted.length - 1) * fraction;
  const low = Math.floor(position);
  const high = Math.ceil(position);
  return sorted[low] + (position - low) * (sorted[high] - sorted[low]);
}

function coefficientQuantile(values, fraction) {
  const integerValues = values.map((value) => Math.round(value * COEFFICIENT_SCALE));
  return Math.round(quantile(integerValues, fraction)) / COEFFICIENT_SCALE;
}

function aggregatePair(analyses) {
  return {
    critical: coefficientQuantile(analyses.map(({ coefficients }) => coefficients.critical), 0.5),
    directHit: coefficientQuantile(analyses.map(({ coefficients }) => coefficients.directHit), 0.5),
  };
}

function summarizeErrors(results) {
  if (!results.length || results.some((entry) => !entry ||
      ![entry.rmsPercent, entry.maxPercent, entry.selectionLossPercent].every((value) => Number.isFinite(value) && value >= 0))) {
    throw new Error("缺少可比较的留出点误差。");
  }
  return {
    rmsPercent: roundPercent(Math.sqrt(results.reduce((sum, { rmsPercent }) => sum + rmsPercent ** 2, 0) / results.length)),
    maxPercent: roundPercent(Math.max(...results.map(({ maxPercent }) => maxPercent))),
    maxSelectionLossPercent: roundPercent(Math.max(...results.map(({ selectionLossPercent }) => selectionLossPercent))),
  };
}

function summarizeGroup(board, members, gcd, boardMembers = members) {
  const analyses = members.map(({ analysis }) => analysis);
  const boardAnalyses = boardMembers.map(({ analysis }) => analysis);
  const pair = aggregatePair(analyses);
  const fieldSummary = (key) => {
    const values = analyses.map(({ coefficients }) => coefficients[key]);
    const ranges = analyses.map(({ sensitivity }) => sensitivity[key]);
    return {
      playerQ25: coefficientQuantile(values, 0.25),
      playerQ75: coefficientQuantile(values, 0.75),
      referenceScenarioLow: coefficientQuantile(ranges.map(([low]) => low), 0.5),
      referenceScenarioHigh: coefficientQuantile(ranges.map(([, high]) => high), 0.5),
    };
  };
  const holdoutBySample = members.map((member) => {
    const { entry, analysis } = member;
    function heldOut(remaining) {
      const coefficients = aggregatePair(remaining.filter((other) => other !== member).map((other) => other.analysis));
      return { coefficients, errors: analysis.validateCoefficients(coefficients) };
    }
    return {
      rank: entry.sample.rank,
      neutral: analysis.validation.neutral,
      group: analysis.validateCoefficients(pair),
      ...(members.length > 1 ? { leaveOnePlayerOut: heldOut(members) } : {}),
      ...(gcd !== undefined ? { pooledLeaveOnePlayerOut: heldOut(boardMembers) } : {}),
    };
  });
  const validation = {
    neutral: summarizeErrors(holdoutBySample.map(({ neutral }) => neutral)),
    group: summarizeErrors(holdoutBySample.map(({ group }) => group)),
    ...(analyses.length > 1 ? { leaveOnePlayerOut: summarizeErrors(holdoutBySample.map(({ leaveOnePlayerOut }) =>
      leaveOnePlayerOut.errors)) } : {}),
    ...(gcd !== undefined ? { pooledLeaveOnePlayerOut: summarizeErrors(holdoutBySample.map(({ pooledLeaveOnePlayerOut }) =>
      pooledLeaveOnePlayerOut.errors)) } : {}),
  };
  const gcdCounts = {
    panel: analyses.filter(({ gcd, gcdSource }) => gcd !== undefined && gcdSource !== "estimated").length,
    estimated: analyses.filter(({ gcd, gcdSource }) => gcd !== undefined && gcdSource === "estimated").length,
    missing: analyses.filter(({ gcd }) => gcd === undefined).length,
  };
  function groupingScenario(predicate) {
    const matching = boardAnalyses.filter(predicate);
    return { sampleCount: matching.length, ...(matching.length ? aggregatePair(matching) : {}) };
  }
  const gcdGroupingSensitivity = gcd === undefined ? undefined : {
    panelOnly: groupingScenario((analysis) => analysis.gcd === gcd && analysis.gcdSource !== "estimated"),
    estimatedDownOneTier: groupingScenario((analysis) => analysis.gcd !== undefined &&
      Math.round(100 * analysis.gcd) - (analysis.gcdSource === "estimated" ? 1 : 0) === Math.round(100 * gcd)),
    estimatedUpOneTier: groupingScenario((analysis) => analysis.gcd !== undefined &&
      Math.round(100 * analysis.gcd) + (analysis.gcdSource === "estimated" ? 1 : 0) === Math.round(100 * gcd)),
  };
  return {
    preset: { encounterId: board.encounterId, name: board.name, level: board.level,
      jobId: board.jobId, ...(gcd !== undefined ? { gcd, ...(gcdCounts.estimated > 0 ? { estimatedGcdCount: gcdCounts.estimated } : {}) } : {}),
      ...(gcd === undefined && validation.leaveOnePlayerOut &&
        validation.leaveOnePlayerOut.rmsPercent >= validation.neutral.rmsPercent ? { neutralPreferred: true } : {}),
      ...pair, sampleCount: analyses.length },
    evidence: { ...(gcd !== undefined ? { gcd } : {}), sampleCount: analyses.length,
      gcdCounts, gcdGroupingSensitivity, critical: fieldSummary("critical"), directHit: fieldSummary("directHit"),
      validation, holdoutBySample },
  };
}

export function summarizePresets(boards, outcomes) {
  const presets = [];
  const evidence = [];
  const samples = [];
  const characterIdentities = new Set();
  const byBoard = recordsByBoard(outcomes);
  for (const board of boards) {
    const records = (byBoard.get(board.key) ?? []).toSorted((a, b) => a.entry.sample.rank - b.entry.sample.rank);
    const usable = records.filter(({ analysis }) => analysis !== undefined);
    const target = Math.min(rankingSampleLimit, board.eligibleCount);
    // Newly available cohort panels can restore an original selection during
    // a replacement round. Prefer that original selection and cap the group.
    const successful = usable.toSorted((a, b) => Number(b.entry.original) - Number(a.entry.original)).slice(0, target);
    const sampledRanks = new Set(successful.map(({ entry }) => entry.sample.rank));
    for (const { entry } of successful) characterIdentities.add(entry.sample.identity);
    const groups = successful.length ? [summarizeGroup(board, successful)] : [];
    const strata = Map.groupBy(successful.filter(({ analysis }) => analysis.gcd !== undefined), ({ analysis }) => analysis.gcd);
    for (const [gcd, matching] of [...strata].sort((a, b) => b[0] - a[0])) {
      if (matching.length < 2) continue;
      const stratum = summarizeGroup(board, matching, gcd, successful);
      const samePair = stratum.preset.critical === groups[0].preset.critical &&
        stratum.preset.directHit === groups[0].preset.directHit;
      const { leaveOnePlayerOut, pooledLeaveOnePlayerOut } = stratum.evidence.validation;
      if (samePair) stratum.evidence.exclusionReason = "same-coefficients";
      else if (leaveOnePlayerOut.rmsPercent >= pooledLeaveOnePlayerOut.rmsPercent) {
        stratum.evidence.exclusionReason = "pooled-leave-one-out-no-worse";
      } else if (leaveOnePlayerOut.rmsPercent >= stratum.evidence.validation.neutral.rmsPercent) {
        stratum.evidence.exclusionReason = "neutral-no-worse";
      }
      groups.push(stratum);
    }
    for (const { preset, evidence } of groups) {
      evidence.published = evidence.exclusionReason === undefined;
      if (evidence.published) presets.push(preset);
    }
    const attemptedRanks = new Set(records.map(({ entry }) => entry.sample.rank));
    const ranksWithoutReport = board.eligible.filter((entry) => !hasRankedReport(entry)).map(({ rank }) => rank);
    const eligibleUnattemptedCount = board.eligible.filter((entry) => hasRankedReport(entry) && !attemptedRanks.has(entry.rank)).length;
    evidence.push({ key: board.key, encounterId: board.encounterId, jobId: board.jobId, level: board.level,
      partition: board.partition, partitionName: board.partitionName, totalRankedCharacters: board.totalRankedCharacters,
      rankingRows: board.rankingRows, hiddenRows: board.hiddenRows,
      firstEligibleRank: board.firstEligibleRank, lastEligibleRank: board.lastEligibleRank, eligibleCount: board.eligibleCount,
      eligibleWithReport: board.eligibleCount - ranksWithoutReport.length, eligibleUnattemptedCount,
      ranksWithoutReport, originallySelected: board.sampled.length,
      unreplayableCount: records.filter(({ unreplayable }) => unreplayable).length,
      attempted: records.length, analyzed: usable.length, successful: successful.length, target,
      groups: groups.map(({ evidence }) => evidence) });
    for (const { entry, actorId, reportRevision, logVersion, gameVersion, eventFilterVersion, input,
      analysis, determinationCohort, issue, unavailable, unreplayable, uncached, determinationMissing } of records) {
      const { rank, leaderboardPosition, reportCode, fightId, rDps, startTime, duration, bracketData } = entry.sample;
      samples.push({
        board: board.key, rank, leaderboardPosition, reportCode, fightId, actorId, rDps,
        reportRevision, logVersion, gameVersion, eventFilterVersion, input,
        startTime, duration, bracketData, original: entry.original, replacesRank: entry.replacesRank, usedForPreset: sampledRanks.has(rank),
        ...(analysis ? {
          gcd: analysis.gcd, gcdSource: analysis.gcdSource ?? (analysis.gcd !== undefined ? "panel" : undefined),
          gcdEstimate: analysis.gcdEstimate, coefficients: analysis.coefficients,
          reference: analysis.reference, determinationCohort, observations: analysis.observations,
          sensitivity: analysis.sensitivity, validation: analysis.validation,
          diagnostics: analysis.diagnostics,
        } : { issue, ...(unavailable ? { unavailable: true } : {}),
          ...(unreplayable ? { unreplayable: true } : {}),
          ...(determinationMissing ? { missingReference: "determination" } : {}),
          ...(uncached ? { uncached } : {}) }),
      });
    }
  }
  return { presets, evidence, samples, distinctCharacters: characterIdentities.size };
}

function asLines(records, indentation) {
  return records.map((record) => `${indentation}${JSON.stringify(record)}`).join(",\n");
}

export function combatInputChecksum(samples) {
  return hashJson(samples.map(({ board, rank, reportCode, fightId, actorId, reportRevision, eventFilterVersion, input, usedForPreset }) =>
    [board, rank, reportCode, fightId, actorId, reportRevision, eventFilterVersion, input, usedForPreset]));
}

async function modelIntegrity() {
  const runtimeFiles = await readdir(join(root, "src", "fflogs"), { recursive: true });
  const paths = [
    "scripts/fflogs/batch-coefficients.mjs", "scripts/fflogs/rankings.mjs",
    "src/data/generated-data.bin", "src/domain/clans.ts", "src/domain/damage-coefficients.ts",
    "src/domain/data.ts", "src/domain/gcd.ts", "src/domain/jobs.ts", "src/domain/rules.ts",
    ...runtimeFiles.filter((file) => /\.(?:ts|json)$/u.test(file) &&
      !file.endsWith(".test.ts") && file !== "ultimate-presets.generated.json")
      .map((file) => "src/fflogs/" + file.replaceAll(sep, "/")),
  ].sort();
  const modelFiles = await Promise.all(paths.map(async (path) => ({
    path,
    sha256: sha256(await readFile(join(root, path))),
  })));
  return { modelSha256: hashJson(modelFiles), modelFiles };
}

function increments(target, counter, value) {
  target[counter] = (target[counter] ?? 0) + value;
}

export function summarizePublication({ presets, evidence, samples, distinctCharacters }) {
  const included = samples.filter(({ usedForPreset }) => usedForPreset);
  const boards = new Map(evidence.map((board) => [board.key, board]));
  const byJob = new Map();
  for (const sample of included) {
    const { jobId } = boards.get(sample.board);
    let row = byJob.get(jobId);
    if (!row) {
      row = {
        jobId, samples: 0, potencySamples: 0, weightedPotency: 0, ownCriticalBuffEvents: 0, ownDirectBuffEvents: 0,
        missingDotSnapshots: 0, missingHitSnapshots: 0, zeroPotencyEvents: 0,
        chakraEstimateSamples: 0, resourceEstimateSamples: 0, warningSamples: 0,
      };
      byJob.set(jobId, row);
    }
    const diagnostics = sample.diagnostics ?? {};
    row.samples++;
    row.potencySamples += Number(diagnostics.weightBasis === "potency");
    row.weightedPotency += diagnostics.totalPotency ?? 0;
    row.ownCriticalBuffEvents += diagnostics.criticalBuffEvents ?? 0;
    row.ownDirectBuffEvents += diagnostics.directBuffEvents ?? 0;
    row.missingDotSnapshots += diagnostics.missingDotSnapshots ?? 0;
    row.missingHitSnapshots += diagnostics.missingHitSnapshots ?? 0;
    row.zeroPotencyEvents += diagnostics.zeroPotencyEvents ?? 0;
    row.chakraEstimateSamples += Number(Boolean(diagnostics.includesChakra));
    row.resourceEstimateSamples += Number((diagnostics.resourceEstimates?.length ?? 0) > 0);
    row.warningSamples += Number((diagnostics.warnings?.length ?? 0) > 0);
  }
  const gcdSources = {};
  const determinationSources = {};
  for (const sample of included) {
    increments(gcdSources, sample.gcdSource ?? "unavailable", 1);
    increments(determinationSources, sample.reference?.origins?.determination ?? "unavailable", 1);
  }
  const groups = evidence.flatMap(({ groups }) => groups.filter(({ gcd }) => gcd === undefined));
  const comparable = groups.filter(({ validation }) => validation.leaveOnePlayerOut !== undefined);
  const comparisons = comparable.flatMap(({ holdoutBySample }) => holdoutBySample);
  function aggregate(key) {
    const entries = comparisons.map((row) => key === "neutral" ? row.neutral : row.leaveOnePlayerOut.errors);
    if (!entries.length) return undefined;
    return {
      rmsPercent: roundPercent(Math.sqrt(entries.reduce((sum, row) => sum + row.rmsPercent ** 2, 0) / entries.length)),
      maxSelectionLossPercent: roundPercent(Math.max(...entries.map((row) => row.selectionLossPercent))),
    };
  }
  return {
    boards: evidence.length, includedSamples: included.length, distinctCharacters,
    distinctFights: new Set(included.map(({ reportCode, fightId }) => `${reportCode}/${fightId}`)).size,
    distinctReports: new Set(included.map(({ reportCode }) => reportCode)).size,
    unavailableSamples: samples.filter(({ unavailable }) => unavailable).length,
    unreplayableSamples: samples.filter(({ unreplayable }) => unreplayable).length,
    missingReportReferences: evidence.reduce((sum, board) => sum + board.ranksWithoutReport.length, 0),
    boardsBelowTarget: evidence.filter(({ successful, target }) => successful < target).length,
    pooledPresets: presets.filter(({ gcd }) => gcd === undefined).length,
    tierPresets: presets.filter(({ gcd }) => gcd !== undefined).length,
    estimatedTierPresets: presets.filter(({ estimatedGcdCount }) => estimatedGcdCount).length,
    gcdSources, determinationSources,
    jobs: [...byJob.values()],
    validation: {
      comparableBoards: comparable.length, comparableSamples: comparisons.length,
      improvedBoards: comparable.filter(({ validation: { neutral, leaveOnePlayerOut } }) => leaveOnePlayerOut.rmsPercent < neutral.rmsPercent).length,
      tiedBoards: comparable.filter(({ validation: { neutral, leaveOnePlayerOut } }) => leaveOnePlayerOut.rmsPercent === neutral.rmsPercent).length,
      worseBoards: comparable.filter(({ validation: { neutral, leaveOnePlayerOut } }) => leaveOnePlayerOut.rmsPercent > neutral.rmsPercent).length,
      neutral: aggregate("neutral"), leaveOnePlayerOut: aggregate("leaveOnePlayerOut"),
    },
  };
}

const readmeStart = "<!-- FFLOGS SAMPLE SUMMARY START -->";
const readmeEnd = "<!-- FFLOGS SAMPLE SUMMARY END -->";

export function replaceSampleSummary(readme, markdown) {
  const start = readme.indexOf(readmeStart);
  const end = readme.indexOf(readmeEnd);
  if (start === -1 || end <= start || readme.lastIndexOf(readmeStart) !== start || readme.lastIndexOf(readmeEnd) !== end) {
    throw new Error("样本研究文档缺少唯一的生成摘要区。");
  }
  const lineEnding = readme.includes("\r\n") ? "\r\n" : "\n";
  return readme.slice(0, start + readmeStart.length) + lineEnding +
    markdown.replaceAll("\n", lineEnding) + lineEnding + readme.slice(end);
}

function renderSampleSummary(data, sourcesSha256) {
  const {
    boards, includedSamples, distinctCharacters, distinctFights, distinctReports, unavailableSamples, unreplayableSamples, missingReportReferences,
    boardsBelowTarget, pooledPresets, tierPresets, estimatedTierPresets, gcdSources, determinationSources, jobs, validation,
  } = data.publication;
  const number = new Intl.NumberFormat("en-US");
  const count = (value) => number.format(value ?? 0);
  const percent = (value) => `${value.toFixed(6)}%`;
  const holdout = validation.neutral && validation.leaveOnePlayerOut
    ? `按人次加权，通用 1/1 与留一系数的误差均方根分别为 ${percent(validation.neutral.rmsPercent)} 和 ${percent(validation.leaveOnePlayerOut.rmsPercent)}。最大选择损失分别为 ${percent(validation.neutral.maxSelectionLossPercent)} 和 ${percent(validation.leaveOnePlayerOut.maxSelectionLossPercent)}。`
    : "本批次没有可比较的留一验证组。";
  return [
    "",
    "## 当前生成结果",
    "",
    `榜单清单于 ${data.rankingsCheckedAt} 生成。覆盖 ${count(boards)} 个副本职业组，采用 ${count(includedSamples)} 个角色×副本×职业样本，涉及 ${count(distinctCharacters)} 个不同角色、${count(distinctFights)} 场战斗和 ${count(distinctReports)} 份公开报告。永久不可用的样本 ${count(unavailableSamples)} 个，确认无法按威力回放的样本 ${count(unreplayableSamples)} 个，合格区间无报告引用的角色 ${count(missingReportReferences)} 个，穷尽后低于目标数的组合 ${count(boardsBelowTarget)} 个。生成 ${count(pooledPresets)} 条整组预设和 ${count(tierPresets)} 条 GCD 专档，${count(estimatedTierPresets)} 条专档含估计 GCD。[运行时预设](../../../src/fflogs/ultimate-presets.generated.json) · [样本来源与逐组误差](sources.generated.json)`,
    "",
    `GCD 来自本人面板和时间轴估计的样本分别为 ${count(gcdSources.panel)} 和 ${count(gcdSources.estimated)} 个，${count(gcdSources.unavailable)} 个缺少可用档位。信念来自本人、同场和同副本职业组其他报告的样本分别为 ${count(determinationSources.actor)}、${count(determinationSources.party)} 和 ${count(determinationSources.cohort)} 个。`,
    "",
    `${count(validation.comparableBoards)} 组含 ${count(validation.comparableSamples)} 个留一验证样本。误差低于通用 1/1 的有 ${count(validation.improvedBoards)} 组，持平 ${count(validation.tiedBoards)} 组，更高 ${count(validation.worseBoards)} 组。${holdout}`,
    "",
    "| 职业 | 样本 | 威力权重总计 | 自身暴击率增益命中 | 自身直击率增益命中 | 缺直接伤害快照 | 缺持续伤害快照 | 零威力事件 | 斗气边际估计样本 | 资源估计样本 | 有说明样本 |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...jobs.map((row) => `| ${row.jobId} | ${[row.samples, Math.round(row.weightedPotency), row.ownCriticalBuffEvents,
      row.ownDirectBuffEvents, row.missingHitSnapshots, row.missingDotSnapshots, row.zeroPotencyEvents,
      row.chakraEstimateSamples, row.resourceEstimateSamples, row.warningSamples].map(count).join(" | ")} |`),
    "",
    "以下是本批次的 SHA-256 校验值。",
    "",
    "```text",
    `榜单清单  ${data.manifestSha256}`,
    `战斗输入  ${data.combatInputSha256}`,
    `回放模型  ${data.modelSha256}`,
    `运行时预设  ${data.runtimeSha256}`,
    `来源明细  ${sourcesSha256}`,
    "```",
    "",
  ].join("\n");
}

export function assertPublishable(result) {
  const insufficient = result.evidence.filter(({ successful, target, eligibleUnattemptedCount }) =>
    successful < target && eligibleUnattemptedCount > 0);
  const blocked = result.samples.filter(({ issue, unavailable, unreplayable }) => issue && !unavailable && !unreplayable);
  if (insufficient.length || blocked.length) {
    throw new Error(`有 ${insufficient.length} 个未达样本目标的副本职业组仍有合格报告未尝试，${blocked.length} 个样本有待修复的读取或分析错误。详见本地来源明细。`);
  }
  const hash = (value) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
  for (const sample of result.samples) {
    if (!sample.usedForPreset && !sample.unreplayable) continue;
    if (!isReportRevision(sample.reportRevision)) {
      throw new Error(`${sample.board} 第 ${sample.rank} 名缺少非负整数报告版本。`);
    }
    if (!isPositiveInt(sample.actorId) || !isPositiveInt(sample.input?.eventCount) ||
        !hash(sample.input.reportSha256) || !hash(sample.input.eventsSha256)) {
      throw new Error(`${sample.board} 第 ${sample.rank} 名的战斗输入证据不完整。`);
    }
    if (sample.usedForPreset && (sample.diagnostics?.weightBasis !== "potency" ||
        !Number.isFinite(sample.diagnostics.totalPotency) || sample.diagnostics.totalPotency <= 0)) {
      throw new Error(`${sample.board} 第 ${sample.rank} 名缺少可审核的威力回放。`);
    }
  }
}

async function writePresets(result, provenance, { cache, publish }) {
  const runtime = `[\n${asLines(result.presets, "  ")}\n]\n`;
  const header = {
    ...provenance,
    combatInputSha256: combatInputChecksum(result.samples),
    runtimeSha256: sha256(runtime),
    publication: summarizePublication(result),
  };
  const meta = JSON.stringify(header, null, 2);
  const evidence = `${meta.slice(0, -2)},\n  "boards": [\n${asLines(result.evidence, "    ")}\n  ],\n  "samples": [\n${asLines(result.samples, "    ")}\n  ]\n}\n`;
  const names = {
    provenance: "sources.generated.json",
    presets: "ultimate-presets.generated.json",
  };
  await saveAtomic(join(cache, names.provenance), evidence, cache);
  await saveAtomic(join(cache, names.presets), runtime, cache);
  if (publish) {
    assertPublishable(result);
    const directory = join(root, "docs", "research", "绝境战系数样本");
    const readmePath = join(directory, "README.md");
    const readme = replaceSampleSummary(await readFile(readmePath, "utf8"), renderSampleSummary(header, sha256(evidence)));
    await saveAtomic(join(directory, names.provenance), evidence, cache);
    await saveAtomic(join(root, "src", "fflogs", names.presets), runtime, cache);
    await saveAtomic(readmePath, readme, cache);
  }
}

function validateWorkDirectory(path) {
  const withinTmp = relative(temporaryRoot, path);
  if (withinTmp === ".." || withinTmp.startsWith(`..${sep}`) || isAbsolute(withinTmp)) {
    throw new Error("FFLogs 缓存与临时输出须放在项目 .tmp 内。");
  }
}

async function main() {
  const { values: options } = parseArgs({
    options: {
      manifest: { type: "string", default: join(temporaryRoot, "fflogs", "leaderboards", "rank-samples.json") },
      cache: { type: "string", default: join(temporaryRoot, "fflogs", "report-cache-v1") },
      endpoint: { type: "string", default: "user" },
      concurrency: { type: "string", default: "6" },
      limit: { type: "string" },
      encounters: { type: "string" },
      jobs: { type: "string" },
      "wait-for-quota": { type: "boolean" },
      "download-only": { type: "boolean" },
      offline: { type: "boolean" },
      publish: { type: "boolean" },
    },
  });
  const cache = resolve(options.cache);
  validateWorkDirectory(cache);
  const concurrency = Number(options.concurrency);
  const limit = options.limit === undefined ? Infinity : Number(options.limit);
  if (!isPositiveInt(concurrency) || concurrency > 12 || (limit !== Infinity && !isPositiveInt(limit))) {
    throw new Error("并行数须为 1 至 12，试跑的战斗上限须为正整数。");
  }
  const bytes = await readFile(resolve(options.manifest));
  const manifest = JSON.parse(bytes);
  const manifestSha256 = sha256(bytes);
  const plan = makeCollectionPlan(manifest, {
    encounters: options.encounters?.split(",").map(Number),
    jobs: options.jobs?.split(",").map((job) => job.trim().toUpperCase()),
    limit,
  });
  if (options.publish && (options["download-only"] || !plan.full)) {
    throw new Error("发布内置预设需要完整绝境战职业榜单与全部样本分析。");
  }
  if (options.publish) assertStratifiedSelection(plan.boards);
  let analyze;
  let minimumDetermination;
  let analyzedModel;
  if (!options["download-only"]) {
    analyzedModel = await modelIntegrity();
    globalThis.__FFXIV_GENERATED_DATA_BINARY__ = await readFile(join(root, "src", "data", "generated-data.bin"));
    analyze = (await import("../../src/fflogs/analyze.ts")).analyzeFflogsTimeline;
    const { jobLevelModifiers } = await import("../../src/domain/jobs.ts");
    minimumDetermination = (level) => jobLevelModifiers[level].main;
  }
  await mkdir(cache, { recursive: true });
  const signal = new AbortController();
  const cancel = () => signal.abort(new BatchStop("批量读取已停止，可从缓存继续。"));
  process.once("SIGINT", cancel);
  process.once("SIGTERM", cancel);
  const client = options.offline ? undefined : monitorQuota(await createCliClient(options.endpoint), {
    concurrency, controller: signal, waitForQuota: options["wait-for-quota"], log: console.error,
  });
  const counters = { checkedFights: 0, reusedFights: 0, downloadedFights: 0 };
  const outcomes = new Map();
  const unavailable = await openUnavailableLedger(cache, manifestSha256);
  const capture = unavailable.wrap(reportCache(cache, client, signal.signal, counters), Boolean(client));
  const readOnlyCapture = options.publish && client
    ? unavailable.wrap(reportCache(cache, undefined, signal.signal, counters)) : undefined;
  const collection = { capture, analyze, minimumDetermination, outcomes, counters, log: console.error,
    concurrency, signal: signal.signal, stats: client?.stats };
  try {
    console.error(`分析范围 ${plan.boards.length} 组，首批 ${plan.initial.length} 名角色、${new Set(plan.initial.map(({ sample }) => fightKey(sample))).size} 场。`);
    await collectPublication(plan, collection, readOnlyCapture);
    if (analyze) {
      const result = summarizePresets(plan.boards, outcomes);
      if ((await modelIntegrity()).modelSha256 !== analyzedModel.modelSha256) {
        throw new Error("拟合期间回放模型发生变化，请用同一版本重新运行。");
      }
      if (options.publish) await unavailable.save();
      await writePresets(result, {
        schemaVersion: 3,
        rankingManifestVersion: manifest.schemaVersion,
        manifestSha256,
        rankingsCheckedAt: manifest.checkedAt,
        metric: rankingMetric,
        sampleTarget: rankingSampleLimit,
        rankingPercentileMethod: manifest.percentileMethod,
        estimate: "equal-player component-wise median",
        replayModel: {
          source: "XIV in the Shell", ...shellPotencySource,
          weights: "executed action and tick potency", buffs: "self-applied job effects on own output",
          positionals: "correct", combos: "observed",
        },
        ...analyzedModel,
      }, { cache, publish: options.publish });
      console.error(`得到 ${result.presets.length} 条预设，${result.evidence.filter(({ successful }) => successful > 0).length} 组有结果。`);
    }
    assertNoRetryableIssues(outcomes);
  } finally {
    process.removeListener("SIGINT", cancel);
    process.removeListener("SIGTERM", cancel);
    await unavailable.save();
    const issues = [...outcomes.values()].filter(({ issue }) => issue)
      .map(({ entry, issue, unavailable, unreplayable }) => ({ board: entry.board.key, rank: entry.sample.rank,
        reportCode: entry.sample.reportCode, fightId: entry.sample.fightId, issue, unavailable, unreplayable }));
    const statusName = options["download-only"] ? "download-status.json" : "analysis-status.json";
    await saveAtomic(join(cache, statusName), JSON.stringify({
      manifestSha256,
      ...counters, roleSamples: outcomes.size, rate: client?.stats(), issues,
    }, null, 2) + "\n", cache);
    console.error(`处理 ${outcomes.size} 名角色、${counters.checkedFights} 场战斗，${issues.length} 个异常。`);
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  await main().catch((error) => {
    console.error(formatError(error));
    process.exitCode = 1;
  });
}
