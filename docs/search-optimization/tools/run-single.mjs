import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import { Worker } from "node:worker_threads";
import { parseSearchStrategies } from "../../../scripts/node-tests/search-strategies.mjs";
import { parseJobConstraints } from "../../../scripts/node-tests/v3/config.mjs";

const generatedDataBytes = new Uint8Array(await readFile(
  new URL("../../../src/data/generated-data.bin", import.meta.url),
));
globalThis.__FFXIV_GENERATED_DATA_BINARY__ = generatedDataBytes;
const [{ gameData }, { jobSchemas }] = await Promise.all([
  import("../../../src/domain/data.ts"),
  import("../../../src/domain/jobs.ts"),
]);

const MAX_RSS_BYTES = Math.floor(3.5 * 1024 * 1024 * 1024);
const UNLIMITED_SEARCH_MS = Number.MAX_SAFE_INTEGER;

function positiveInteger(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${name} 必须是正安全整数`);
  return value;
}

function nonNegativeInteger(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${name} 必须是非负安全整数`);
  return value;
}

function parseTimeout() {
  const raw = process.env.DATA_TEST_SINGLE_TIMEOUT_MS ?? "unlimited";
  if (raw.trim().toLowerCase() === "unlimited") return UNLIMITED_SEARCH_MS;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error("DATA_TEST_SINGLE_TIMEOUT_MS 必须是正安全整数或 unlimited");
  }
  return value;
}

function processPeakRssBytes() {
  const operatingSystemPeakKiB = process.resourceUsage().maxRSS;
  return Math.max(
    process.memoryUsage.rss(),
    Number.isFinite(operatingSystemPeakKiB) ? operatingSystemPeakKiB * 1024 : 0,
  );
}

function makeConfig() {
  const fixedPressureConfig = process.env.DATA_TEST_SINGLE_PRESSURE_CONFIG;
  const variablePressureConfig = process.env.DATA_TEST_VARIABLE_PRESSURE_CONFIG;
  if (fixedPressureConfig !== undefined && variablePressureConfig !== undefined) {
    throw new Error("只可提供一种单职业压力验收配置");
  }
  const pressureConfig = fixedPressureConfig ?? variablePressureConfig;
  const rawPressureFoodIds = process.env.DATA_TEST_SINGLE_PRESSURE_FOOD_IDS;
  const pressureFoodIds = rawPressureFoodIds === undefined ? undefined : JSON.parse(rawPressureFoodIds);
  if (rawPressureFoodIds !== undefined && (fixedPressureConfig === undefined || !Array.isArray(pressureFoodIds) ||
    pressureFoodIds.length === 0 || pressureFoodIds.some((id) => !Number.isSafeInteger(id) || id < 1) ||
    new Set(pressureFoodIds).size !== pressureFoodIds.length)) {
    throw new Error("归档食物候选必须是非空、互不重复的物品 ID 列表，并搭配单职业压力配置");
  }
  if (pressureConfig !== undefined) {
    const input = JSON.parse(pressureConfig);
    if (pressureFoodIds !== undefined && input.foodId !== 0) throw new Error("归档食物候选需要自动食物配置");
    const maxSearchMs = parseTimeout();
    const config = { ...input };
    if (maxSearchMs === UNLIMITED_SEARCH_MS) delete config.maxSearchMs;
    else config.maxSearchMs = maxSearchMs;
    return { config, maxSearchMs, pressureConfig: input, pressureFoodIds, variablePressure: variablePressureConfig !== undefined };
  }
  const jobId = process.env.DATA_TEST_SINGLE_JOB ?? "VPR";
  const schema = jobSchemas[jobId];
  if (!schema) throw new Error(`不支持的职业缩写：${jobId}`);
  const minItemLevel = positiveInteger("DATA_TEST_SINGLE_MIN_ITEM_LEVEL", schema.defaultItemLevel[0]);
  const maxItemLevel = positiveInteger("DATA_TEST_SINGLE_MAX_ITEM_LEVEL", schema.defaultItemLevel[1]);
  if (minItemLevel > maxItemLevel) throw new Error(`装备品级范围无效：${minItemLevel}–${maxItemLevel}`);

  const objective = process.env.DATA_TEST_SINGLE_OBJECTIVE ?? "dps";
  if (objective !== "damage" && objective !== "dps") {
    throw new Error("DATA_TEST_SINGLE_OBJECTIVE 必须是 damage 或 dps");
  }
  const foodId = nonNegativeInteger("DATA_TEST_SINGLE_FOOD_ID", 0);
  const syncLevel = process.env.DATA_TEST_SINGLE_SYNC_LEVEL === undefined
    ? undefined
    : positiveInteger("DATA_TEST_SINGLE_SYNC_LEVEL", undefined);
  const syncJobLevel = process.env.DATA_TEST_SINGLE_SYNC_JOB_LEVEL === undefined
    ? undefined
    : positiveInteger("DATA_TEST_SINGLE_SYNC_JOB_LEVEL", undefined);
  if (syncLevel !== undefined && syncJobLevel !== undefined)
    throw new Error("仅等级同步与品级同步不能同时设置");
  const sync = syncLevel !== undefined
    ? { kind: "itemLevel", value: syncLevel }
    : syncJobLevel !== undefined ? { kind: "jobLevel", value: syncJobLevel } : undefined;
  const maxSearchMs = parseTimeout();
  const jobConstraints = parseJobConstraints(process.env, [jobId]).get(jobId) ?? {};

  return {
    config: {
      jobId,
      clanIndex: 0,
      minItemLevel,
      maxItemLevel,
      ...(sync === undefined ? {} : { sync }),
      maximizeTenacity: false,
      objective,
      excludedSources: [],
      forcedGear: {},
      foodId,
      ...jobConstraints,
      maxSearchMs,
    },
    maxSearchMs,
  };
}

function runInWorker(config, maxSearchMs, startedAt, strategies, { profilePressure, pressureFoodIds }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let peakRssBytes = processPeakRssBytes();
    let worker;
    const finish = (callback) => {
      if (settled) return false;
      settled = true;
      clearInterval(memoryMonitor);
      clearInterval(memoryLog);
      clearTimeout(timeWatchdog);
      callback();
      return true;
    };
    const stopWithError = (error) => {
      if (settled) return;
      const reason = error instanceof Error ? error : new Error(String(error));
      reason.peakRssBytes = Math.max(peakRssBytes, processPeakRssBytes());
      finish(() => {
        if (worker) void worker.terminate().then(() => reject(reason), () => reject(reason));
        else reject(reason);
      });
    };
    const updatePeakRss = () => {
      peakRssBytes = Math.max(peakRssBytes, processPeakRssBytes());
      return peakRssBytes;
    };
    const memoryMonitor = setInterval(() => {
      if (updatePeakRss() >= MAX_RSS_BYTES) {
        stopWithError(new Error(`Node 单职业验收 RSS 达到 ${MAX_RSS_BYTES} 字节保护线；搜索未报告成功`));
      }
    }, 50);
    const memoryLog = profilePressure ? setInterval(() => {
      console.log(`[压力 RSS] ${JSON.stringify({ elapsedMs: performance.now() - startedAt, peakRssBytes })}`);
    }, 5000) : undefined;
    memoryLog?.unref();
    const timeWatchdog = maxSearchMs === UNLIMITED_SEARCH_MS ? undefined : setTimeout(() => {
      stopWithError(new Error(`Node 单职业验收达到 ${maxSearchMs}ms 时限；搜索未完成最优性证明`));
    }, maxSearchMs);

    try {
      worker = new Worker(new URL("./single-worker.mjs", import.meta.url), {
        workerData: { config, dataBinary: generatedDataBytes, strategies, profilePressure, pressureFoodIds },
        resourceLimits: { maxOldGenerationSizeMb: 2560 },
      });
    } catch (error) {
      stopWithError(error);
      return;
    }
    updatePeakRss();

    worker.on("message", (message) => {
      if (message?.type === "progress") {
        console.log(`[搜索进度] ${message.message}`);
      } else if (message?.type === "candidateCounts") {
        console.log(`[候选数] ${JSON.stringify({
          ...message.counts,
          ...(profilePressure ? { preparationMs: message.preparationMs } : {}),
        })}`);
      } else if (message?.type === "solverProgress") {
        console.log(`[求解器诊断] ${JSON.stringify(message.progress)}`);
      } else if (message?.type === "error") {
        const error = new Error(message.error?.message ?? "单职业搜索 worker 失败");
        error.name = message.error?.name ?? "Error";
        if (message.error?.stack) error.stack = message.error.stack;
        stopWithError(error);
      } else if (message?.type === "result") {
        const peak = updatePeakRss();
        if (performance.now() - startedAt >= maxSearchMs) {
          stopWithError(new Error(`Node 单职业验收达到 ${maxSearchMs}ms 时限；搜索未完成最优性证明`));
          return;
        }
        if (peak >= MAX_RSS_BYTES) {
          stopWithError(new Error(`Node 单职业验收 RSS 达到 ${MAX_RSS_BYTES} 字节保护线；搜索未报告成功`));
          return;
        }
        finish(() => resolve({
          result: message.result,
          solverStatuses: message.solverStatuses ?? [],
          pressureFoodIds: message.pressureFoodIds,
          peakRssBytes: peak,
        }));
        void worker.terminate();
      }
    });
    worker.once("error", stopWithError);
    worker.once("exit", (code) => {
      if (!settled) stopWithError(new Error(`单职业搜索 worker 退出（代码 ${code}），没有返回结果`));
    });
  });
}

function summarizeResult(config, result, solverStatuses, peakRssBytes) {
  const statistics = result.statistics;
  const signatureBandProof = statistics.signatureBandProof === true;
  const exactBandInfeasibilityProof = solverStatuses.some(({ phase, status }) =>
    phase === "exact_damage_band_feasibility" && status === "Infeasible");
  const maximumTenacityProof = solverStatuses.some(({ phase, status }) =>
    phase === "maximum_tenacity" && status === "Optimal");
  const output = {
    scenario: {
      jobId: config.jobId,
      itemLevelRange: [config.minItemLevel, config.maxItemLevel],
      ...(config.sync === undefined ? {} : { sync: config.sync }),
      objective: config.objective,
      foodId: config.foodId,
      maxSearchMs: (config.maxSearchMs ?? UNLIMITED_SEARCH_MS) === UNLIMITED_SEARCH_MS ? "unlimited" : config.maxSearchMs,
    },
    gameData: {
      version: gameData.version,
      referenceCommit: gameData.provenance.commit,
      importedAt: gameData.provenance.importedAt,
    },
    proof: {
      complete: (signatureBandProof || exactBandInfeasibilityProof) && (!config.maximizeTenacity || maximumTenacityProof),
      method: (statistics.singleGcdEnumeration || statistics.variableGcdEnumeration) &&
          (signatureBandProof || exactBandInfeasibilityProof)
        ? "固定食物分区整数枚举与实物见证复核"
        : signatureBandProof
        ? "签名带 BigInt 上界证明"
        : exactBandInfeasibilityProof
        ? "HiGHS 精确带宽不可行性证明"
        : "未确认",
      signatureBandProof,
      ...(config.maximizeTenacity ? { maximumTenacityProof } : {}),
      solverStatuses,
      solverRuns: statistics.solverRuns,
      excludedSignatures: statistics.excludedSignatures,
      signatureBandChecks: statistics.signatureBandChecks,
    },
    result: {
      score: result.score,
      damagePerPotency: result.effects.damage,
      damagePerSecond: result.damagePerSecond,
      gcd: result.gcdTier,
      totalAttributes: result.stats,
      food: { id: result.food.id, name: result.food.name, itemLevel: result.food.level },
      equipment: result.gear.map((gear) => ({
        slot: gear.slot,
        id: gear.id,
        name: gear.name,
        itemLevel: gear.level,
        finalStats: gear.finalStats,
        materia: gear.melds.map(({ stat, value, grade }) => ({ stat, value, grade })),
      })),
    },
    statistics: {
      ...statistics,
      searchedCandidates: result.searchedCandidates,
    },
    runtime: {
      peakRssBytes,
      rssLimitBytes: MAX_RSS_BYTES,
    },
  };
  return output;
}

async function main() {
  const strategies = parseSearchStrategies();
  const { config, maxSearchMs, pressureConfig, pressureFoodIds, variablePressure } = makeConfig();
  const pressureAudit = pressureConfig === undefined ? undefined : await import("./single-pressure-result.mjs");
  pressureAudit?.assertPressureConfig(pressureConfig, variablePressure);
  console.log("Node 单职业验收配置：");
  console.log(JSON.stringify({
    ...config,
    strategies,
    ...(pressureFoodIds !== undefined && { pressureFoodIds }),
    maxSearchMs: maxSearchMs === UNLIMITED_SEARCH_MS ? "unlimited" : maxSearchMs,
    gameData: {
      version: gameData.version,
      referenceCommit: gameData.provenance.commit,
      importedAt: gameData.provenance.importedAt,
    },
    solver: "src/domain/optimizer.ts -> runOptimizationLocally -> HiGHS",
  }, null, 2));

  const startedAt = performance.now();
  const { result, solverStatuses, peakRssBytes, pressureFoodIds: actualFoodIds } = await runInWorker(
    config, maxSearchMs, startedAt, strategies, { profilePressure: pressureConfig !== undefined, pressureFoodIds },
  );
  if (!result) {
    console.log(`没有满足全部约束的配装（峰值 RSS ${peakRssBytes} 字节）。`);
    process.exitCode = 2;
    return;
  }

  const output = summarizeResult(config, result, solverStatuses, peakRssBytes);
  if (pressureAudit !== undefined) {
    output.pressure = {
      config: pressureConfig, legal: false,
      ...(variablePressure && { variablePressure: true }),
      ...(actualFoodIds !== undefined && { foodIds: actualFoodIds }),
    };
    try {
      assert.deepEqual(actualFoodIds, pressureFoodIds, "归档食物候选池与配置不同");
      if (pressureFoodIds !== undefined) assert.ok(pressureFoodIds.includes(result.food.id), "配装食物位于归档候选池外");
      const checkResult = variablePressure ? pressureAudit.checkVariablePressureResult : pressureAudit.checkSinglePressureResult;
      Object.assign(output.pressure, checkResult(pressureConfig, result), { legal: true });
    } catch (error) {
      output.pressure.error = error instanceof Error ? error.message : String(error);
    }
  }
  output.sha256 = createHash("sha256").update(JSON.stringify(output)).digest("hex");
  console.log(`搜索完成（${result.statistics.elapsedMs.toFixed(0)}ms；最优性证明=${output.proof.complete}；方法=${output.proof.method}）。`);
  console.log(JSON.stringify(output, null, 2));
  if (!output.proof.complete) {
    throw new Error("搜索结果缺少完整的伤害或最高坚韧证明");
  }
  if (output.pressure?.legal === false) throw new Error(output.pressure.error);
}

main().catch((error) => {
  console.error(`Node 单职业验收失败：${error instanceof Error ? error.stack ?? error.message : String(error)}`);
  if (error instanceof Error && error.peakRssBytes !== undefined) {
    console.error(`已停止：峰值 RSS ${error.peakRssBytes} 字节；未报告成功。`);
  }
  process.exitCode = 1;
});
