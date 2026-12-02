import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { parseSearchStrategies } from "../../../scripts/node-tests/search-strategies.mjs";
import { coefficientTimingLimit, coefficientTimingRule } from "./damage-coefficient-timing.mjs";
import { SINGLE_PRESSURE_CASES } from "./single-pressure-cases.mjs";
import { MIP_CASES } from "./mip-acceptance-cases.mjs";
import { jobCoefficientPresets } from "../../../src/domain/jobCoefficientPresets.ts";
import { VARIABLE_PRESSURE_CASES } from "./variable-pressure-cases.mjs";

const entry = fileURLToPath(import.meta.url);
const root = path.resolve(path.dirname(entry), "../../..");
const dataFile = path.join(root, "src/data/generated-data.bin");
const fourPlaces = { critical: 1.0137, directHit: 0.9731 };
const base = {
  clanIndex: 0, minItemLevel: 715, maxItemLevel: 795, maximizeTenacity: false,
  foodId: 0, objective: "dps",
};

function binding(gcdChoices, weights = fourPlaces) {
  return { gcdChoices, ...weights };
}

function single(id, jobId, settings = {}, groups) {
  const config = { ...base, jobId, ...settings };
  const damageCoefficientGroups = groups ?? [binding(config.gcdChoices ?? [2.50])];
  return { id, config, adjusted: { ...config, damageCoefficientGroups } };
}

function archived(id, scenarios, groups) {
  const { singleConfig } = scenarios.find((scenario) => scenario.id === id);
  return single(id, singleConfig.jobId, singleConfig, groups);
}

const sharedAccessories = ["earrings", "necklace", "bracelet", "ring", "ring2"];
const synchronizedTo345 = { minItemLevel: 340, maxItemLevel: 375, sync: { kind: "itemLevel", value: 345 } };
const synchronizedTo735 = { sync: { kind: "itemLevel", value: 735 } };

function joint(id, jobs, settings, weights, commonSlots = sharedAccessories, foodStrategy = "shared") {
  const config = {
    objective: settings.objective ?? base.objective,
    foodStrategy,
    commonSlots,
    jobs: jobs.map((job) => ({ ...base, ...settings, ...(typeof job === "string" ? { jobId: job } : job) })),
  };
  return {
    id, config,
    adjusted: {
      ...config,
      jobs: config.jobs.map((job) => ({
        ...job,
        ...(weights[job.jobId] && { damageCoefficientGroups: weights[job.jobId] }),
      })),
    },
  };
}

const syncedGcdCases = [
  single("mnk-sync345-combat-gcd", "MNK", { ...synchronizedTo345, gcdChoices: [2.06, 2.08, 2.10] },
    [binding([2.06], { critical: 1.08, directHit: 1 }), binding([2.08], { critical: 1.10, directHit: 1 })]),
  joint("mnk-sam-sync345-combat-gcd", [
    { jobId: "MNK", gcdChoices: [2.06, 2.08, 2.10] },
    { jobId: "SAM", gcdChoices: [2.20, 2.22, 2.24] },
  ], synchronizedTo345, {
    MNK: [binding([2.06], { critical: 1.08, directHit: 1 }), binding([2.08], { critical: 1.10, directHit: 1 })],
    SAM: [binding([2.20, 2.22], { critical: 0.91, directHit: 1 })],
  }, ["body", ...sharedAccessories]),
];

function longJointCases() {
  const bindings = (jobId) => jobCoefficientPresets.filter((entry) => entry.jobId === jobId)
    .map(({ gcd, critical, directHit }) => binding([gcd], { critical, directHit }));
  const tanks = MIP_CASES.find((scenario) => scenario.id === "forced-a");
  const tankCase = joint("four-tanks-forced-a-preset",
    tanks.jobs.map((jobId) => ({ jobId, ...tanks.jobConstraints[jobId] })),
    { objective: tanks.objective, minItemLevel: tanks.minItemLevel, maxItemLevel: tanks.maxItemLevel },
    { WAR: bindings("WAR").filter((group) => group.gcdChoices.includes(2.5)) }, tanks.commonSlots);
  return [
    { ...tankCase, requiredStrategies: tanks.requiredStrategies },
    joint("war-gnb-head-max-tenacity-preset", [
      { jobId: "WAR", gcdChoices: [2.5], maximizeTenacity: true }, { jobId: "GNB", gcdChoices: [2.47, 2.5] },
    ], { objective: "damage", minItemLevel: 750 }, {
      WAR: bindings("WAR").filter((group) => group.gcdChoices.includes(2.5)),
    }, ["head"], "independent"),
    joint("five-dexterity-sync735-wide-presets", ["BRD", "DNC", "MCH", "NIN", "VPR"], synchronizedTo735,
      Object.fromEntries(["BRD", "DNC", "MCH"].map((jobId) => [jobId, bindings(jobId)]))),
    // Freeze the FRU publication that exposed the fixed-GCD private state budget regression.
    joint("fru-three-ranged-fixed-gcd", ["BRD", "DNC", "MCH"],
      { ...synchronizedTo735, minItemLevel: 780, objective: "damage", gcdChoices: [2.5] }, {
        BRD: [binding([2.5], { critical: 1.0082, directHit: 0.9796 })],
        DNC: [binding([2.5], { critical: 1.0577, directHit: 0.9835 })],
        MCH: [binding([2.5], { critical: 0.9424, directHit: 0.9617 })],
      }),
  ];
}

const cases = [
  single("mnk-fixed", "MNK", { gcdChoices: [1.94], objective: "damage" }),
  single("mnk-multi", "MNK", { gcdChoices: [1.93, 1.94, 1.95] },
    [binding([1.93], { critical: 1.116, directHit: 1 }), binding([1.94], { critical: 1.1112, directHit: 1 })]),
  single("mnk-multi-one-group", "MNK", { gcdChoices: [1.93, 1.94, 1.95] }, [binding([1.93, 1.94])]),
  single("mnk-multi-all-one-group", "MNK", { gcdChoices: [1.93, 1.94, 1.95] }, [binding([1.93, 1.94, 1.95])]),
  single("mnk-multi-explicit-default", "MNK", { gcdChoices: [1.93, 1.94, 1.95] },
    [binding([1.93, 1.94], { critical: 1, directHit: 1 })]),
  single("mch-free", "MCH"),
  archived("sam-unsynced-wide-gcd", SINGLE_PRESSURE_CASES),
  archived("war-unsynced-catalog-gcd", SINGLE_PRESSURE_CASES),
  archived("war-catalog-free", VARIABLE_PRESSURE_CASES),
  archived("war-i785-speed2916-2928-ten2580", VARIABLE_PRESSURE_CASES, [binding([2.21])]),
  archived("pld-i535-speed1950-1980-max-tenacity-relics", VARIABLE_PRESSURE_CASES, [binding([2.1])]),
  archived("blu-lv80-sps1633-1641", VARIABLE_PRESSURE_CASES, [binding([2.18])]),
  single("mch-one-zero", "MCH", { gcdChoices: [2.50], objective: "damage" }, [binding([2.5], { critical: 0, directHit: 0.9731 })]),
  single("war-both-zero", "WAR", { gcdChoices: [2.50], objective: "damage", minItemLevel: 750 },
    [binding([2.5], { critical: 0, directHit: 0 })]),
  single("mch-both-maximum", "MCH", { gcdChoices: [2.50], objective: "damage" }, [binding([2.5], { critical: 10, directHit: 10 })]),
  joint("vpr-mch-sync735-wide-rings", ["VPR", "MCH"], synchronizedTo735,
    { VPR: [binding([2.5, 2.49], { critical: 0.8931, directHit: 1.0137 })], MCH: [binding([2.48]), binding([2.49, 2.5], { critical: .9299, directHit: .9529 })] }),
  joint("brd-dnc-mch-sync735-wide-rings", ["BRD", "DNC", "MCH"], synchronizedTo735,
    { BRD: [binding([2.50], { critical: 0, directHit: 1 })], DNC: [binding([2.5], { critical: 1.2137, directHit: 0.8761 })], MCH: [binding([2.5])] }),
  joint("brd-dnc-mch-fixed", ["BRD", "DNC", "MCH"], { minItemLevel: 780, gcdChoices: [2.5] },
    { BRD: [binding([2.5], { critical: 1.0068, directHit: 0.982 })],
      DNC: [binding([2.5], { critical: 1.039, directHit: 0.982 })],
      MCH: [binding([2.5], { critical: 0.9299, directHit: 0.9529 })] }),
  joint("pld-war-drk-gnb-sync735-wide-shared-all", ["PLD", "WAR", "DRK", "GNB"], synchronizedTo735,
    { WAR: [binding([2.5], { critical: 0.8969, directHit: 0.9604 }), binding([2.45], { critical: 0.8969, directHit: 0.9457 })] },
    ["head", "body", "hands", "legs", "feet", ...sharedAccessories]),
  joint("brd-dnc-mch-vpr-sync735-wide-rings", ["BRD", "DNC", "MCH", "VPR"], synchronizedTo735,
    { BRD: [binding([2.5], { critical: 1.0068, directHit: 0.982 }),
        binding([2.49], { critical: 1.0068, directHit: 0.9819 }), binding([2.48], { critical: 1.0066, directHit: 0.9819 })],
      DNC: [binding([2.5], { critical: 1.039, directHit: 0.982 })],
      MCH: [binding([2.5], { critical: 0.9299, directHit: 0.9529 })] }),
];

function fractionEqual(left, right) {
  return BigInt(left.numerator) * BigInt(right.denominator) === BigInt(right.numerator) * BigInt(left.denominator);
}

async function runWorker(input, trace) {
  globalThis.__FFXIV_GENERATED_DATA_BINARY__ = new Uint8Array(await readFile(dataFile));
  const [domain, audit, score] = await Promise.all([
    import("../../../src/domain/optimizer.ts"),
    import("./single-pressure-result.mjs"),
    import("../../../src/domain/search/joint-loadout/score.ts"),
  ]);
  const solverStatuses = [];
  let lastTraceAt = -Infinity;
  const options = {
    strategies: parseSearchStrategies(),
    onProgress(message) {
      const match = /^HiGHS (\S+) 状态=([^；]+)/.exec(message);
      if (match) solverStatuses.push({ phase: match[1], status: match[2] });
      const now = performance.now();
      if (trace && now - lastTraceAt >= 200) {
        console.error(`${now.toFixed(0)}ms ${message}`);
        lastTraceAt = now;
      }
    },
  };
  const auditJob = (config, result) => {
    const check = config.gcdChoices?.length === 1 ? audit.checkSinglePressureResult : audit.checkVariablePressureResult;
    return check(config, result).exactObjective;
  };
  const finalIdentity = (item) => [item.id, item.melds.map(({ stat, grade, value, slotIndex }) => [stat, grade, value, slotIndex])];
  let result, proof, exactObjective, gear;
  if (input.jobs) {
    result = await domain.runJointOptimizationLocally(input, options);
    assert.ok(result, "联合搜索没有返回配装");
    proof = result.proof.complete;
    gear = {};
    let normalizedValue = score.rational(0n, 1n);
    for (const config of input.jobs) {
      const { jobId } = config;
      const joint = result.jobResults[jobId], solo = result.optima[jobId];
      assert.ok(joint && solo, `缺少 ${jobId} 的联合配装或基线`);
      const numerator = auditJob(config, joint);
      const denominator = auditJob(config, solo);
      const ratio = score.rational(
        BigInt(numerator.numerator) * BigInt(denominator.denominator),
        BigInt(numerator.denominator) * BigInt(denominator.numerator),
      );
      assert.ok(ratio.numerator <= ratio.denominator, `${jobId} 联合配装高于独立最优`);
      normalizedValue = score.addRational(normalizedValue, ratio);
      if (input.foodStrategy === "shared") assert.equal(joint.food.id, result.commonFood?.id);
      for (const slot of input.commonSlots) {
        const chosen = joint.gear.find((item) => item.slot === slot);
        assert.deepEqual(finalIdentity(chosen), finalIdentity(result.commonGear[slot][0]));
      }
      gear[jobId] = { gcd: joint.gcdTier, foodId: joint.food.id, score: joint.score, baseline: solo.score };
    }
    assert.ok(fractionEqual(normalizedValue, result.value), "联合指标与逐职业复算的比值和不一致");
    exactObjective = result.value;
  } else {
    result = await domain.runOptimizationLocally(input, options);
    assert.ok(result, "单职业搜索没有返回配装");
    const hasStatus = (name, value) => solverStatuses.some(({ phase, status }) => phase === name && status === value);
    proof = (result.statistics.signatureBandProof === true || hasStatus("exact_damage_band_feasibility", "Infeasible")) &&
      (!input.maximizeTenacity || hasStatus("maximum_tenacity", "Optimal"));
    exactObjective = auditJob(input, result);
    gear = { gcd: result.gcdTier, foodId: result.food.id, score: result.score };
  }
  const elapsedMs = result.statistics.elapsedMs;
  assert.ok(Number.isFinite(elapsedMs) && elapsedMs > 0, "完整领域耗时无效");
  return {
    elapsedMs, proof, legal: true, exactObjective, gear, statistics: result.statistics, solverStatuses,
    ...(input.jobs && { proofDetail: result.proof }),
  };
}

function cpuTimes() {
  return os.cpus().reduce(({ idle, total }, { times }) =>
    ({ idle: idle + times.idle, total: total + Object.values(times).reduce((sum, time) => sum + time, 0) }),
    { idle: 0, total: 0 },
  );
}

function runCold(config, timeoutMs, trace, requiredStrategies) {
  const start = cpuTimes();
  const startedAt = performance.now();
  const child = spawnSync(process.execPath, [
    "--max-old-space-size=2560", entry, "--worker", JSON.stringify(config), ...(trace ? ["--trace"] : []),
  ], { cwd: root, encoding: "utf8", timeout: timeoutMs, windowsHide: true,
    ...(requiredStrategies && { env: { ...process.env,
      FFXIV_SEARCH_STRATEGIES: JSON.stringify({ ...parseSearchStrategies(), ...requiredStrategies }) } }) });
  const end = cpuTimes();
  const total = end.total - start.total;
  const cpuBusy = total ? (total - (end.idle - start.idle)) / total : null;
  const execution = { exitCode: child.status, cpuBusy, timeoutMs, wallMs: performance.now() - startedAt };
  const diagnostics = child.stderr?.trim() ?? "";
  if (trace) execution.progressTail = diagnostics.split(/\r?\n/).filter(Boolean).slice(-40);
  if (child.status !== 0) return {
    ...execution, timedOut: child.error?.code === "ETIMEDOUT",
    error: child.error?.message ?? diagnostics,
  };
  return { ...execution, ...JSON.parse(child.stdout) };
}

async function runtimeFingerprint() {
  const directory = path.join(root, "src/domain");
  const files = (await readdir(directory, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts"))
    .map((entry) => path.join(entry.parentPath, entry.name));
  const inputs = ["damage-coefficient-timing.mjs", "single-pressure-result.mjs", "single-pressure-cases.mjs",
    "variable-pressure-cases.mjs", "mip-acceptance-cases.mjs"];
  files.push(entry, ...inputs.map((file) => path.join(path.dirname(entry), file)), path.join(root, "package-lock.json"));
  files.sort();
  const fingerprint = createHash("sha256");
  for (const file of files) fingerprint.update(path.relative(root, file)).update(await readFile(file));
  return fingerprint.digest("hex");
}

async function run() {
  const { values } = parseArgs({ options: {
    case: { type: "string" },
    repeat: { type: "string", default: "1" },
    "timeout-ms": { type: "string", default: "240000" },
    "cutoff-margin-ms": { type: "string" },
    presets: { type: "boolean" },
    trace: { type: "boolean" },
  } });
  const repeat = Number(values.repeat), timeoutMs = Number(values["timeout-ms"]);
  const cutoffMarginMs = values["cutoff-margin-ms"] === undefined ? undefined : Number(values["cutoff-margin-ms"]);
  assert.ok(Number.isSafeInteger(repeat) && repeat > 0, "--repeat 需要正整数");
  assert.ok(Number.isSafeInteger(timeoutMs) && timeoutMs > 0, "--timeout-ms 需要正整数");
  assert.ok(cutoffMarginMs === undefined || (Number.isSafeInteger(cutoffMarginMs) && cutoffMarginMs >= 0),
    "--cutoff-margin-ms 需要非负整数");
  const matrix = values.presets ? await presetCases() : cases;
  const caseIds = values.case?.split(",") ?? matrix.map(({ id }) => id);
  const available = values.presets ? matrix : [...matrix, ...syncedGcdCases, ...longJointCases(),
    archived("war-i375-six-gcd-ten860-no-pewter", VARIABLE_PRESSURE_CASES)];
  const selected = caseIds.map((id) => {
    const scenario = available.find((item) => item.id === id);
    assert.ok(scenario, `未知场景：${id}`);
    return scenario;
  });
  const output = path.join(root, ".tmp/job-coefficients/perf", new Date().toISOString().replaceAll(":", "-") + ".json");
  await mkdir(path.dirname(output), { recursive: true });
  const record = {
    node: process.version, cpu: os.cpus()[0]?.model, logicalCpus: os.cpus().length,
    binSha256: createHash("sha256").update(await readFile(dataFile)).digest("hex"),
    runtimeSha256: await runtimeFingerprint(),
    timingRule: coefficientTimingRule, strategies: parseSearchStrategies(), scenarios: selected, timeoutMs, cutoffMarginMs,
    trace: values.trace === true, pairs: [],
  };
  console.log(output);
  const previousBaselines = new Map();
  const exactReferences = new Map();
  for (let index = 0; index < repeat; index++) {
    for (const scenario of selected) {
      const jobCount = scenario.config.jobs?.length ?? 1;
      const order = index % 2 === 0 ? ["config", "adjusted"] : ["adjusted", "config"];
      const results = {};
      for (const variant of order) {
        const previous = previousBaselines.get(scenario.id);
        const legTimeout = variant === "adjusted" && previous !== undefined && cutoffMarginMs !== undefined
          ? Math.min(timeoutMs, Math.ceil(coefficientTimingLimit(previous, jobCount) + cutoffMarginMs)) : timeoutMs;
        const result = runCold(scenario[variant], legTimeout, record.trace, scenario.requiredStrategies);
        results[variant] = result;
        if (variant === "config" && result.legal && result.proof) previousBaselines.set(scenario.id, result.elapsedMs);
        await writeFile(output, JSON.stringify({ ...record, running: { id: scenario.id, jobCount, order, results } }, null, 2));
      }
      const { config: baseline, adjusted } = results;
      const complete = [baseline, adjusted].every((r) => r.exitCode === 0 && r.proof && r.legal);
      const inputStable = await runtimeFingerprint() === record.runtimeSha256;
      const defaultWeights = (scenario.adjusted.jobs ?? [scenario.adjusted]).every((job) =>
        job.damageCoefficientGroups?.every(({ critical, directHit }) => critical === 1 && directHit === 1) ?? true);
      const defaultObjectiveMatches = !complete || !defaultWeights || fractionEqual(baseline.exactObjective, adjusted.exactObjective);
      let repeatedObjectiveMatches = true;
      if (complete) {
        const previous = exactReferences.get(scenario.id);
        repeatedObjectiveMatches = previous === undefined ||
          (fractionEqual(baseline.exactObjective, previous.baseline) && fractionEqual(adjusted.exactObjective, previous.adjusted));
        exactReferences.set(scenario.id, { baseline: baseline.exactObjective, adjusted: adjusted.exactObjective });
      }
      const limitMs = baseline.legal && baseline.proof ? coefficientTimingLimit(baseline.elapsedMs, jobCount) : null;
      const differenceMs = complete ? adjusted.elapsedMs - baseline.elapsedMs : null;
      const passed = complete && inputStable && defaultObjectiveMatches && repeatedObjectiveMatches && adjusted.elapsedMs <= limitMs;
      record.pairs.push({ id: scenario.id, jobCount, round: index + 1, order, baseline, adjusted, complete, inputStable,
        defaultObjectiveMatches, repeatedObjectiveMatches, limitMs, differenceMs, passed });
      await writeFile(output, JSON.stringify(record, null, 2));
      const seconds = (ms) => ms === undefined ? "无结果" : (ms / 1000).toFixed(2) + "s";
      const label = !inputStable ? "源码变化" : !defaultObjectiveMatches || !repeatedObjectiveMatches ? "精确目标不一致"
        : passed ? "通过" : complete ? "超门槛" : "未完成";
      console.log(`[${index + 1}/${repeat}] ${scenario.id} ${seconds(baseline.elapsedMs)} → ${seconds(adjusted.elapsedMs)} ${label}`);
      if (!inputStable) {
        process.exitCode = 1;
        return;
      }
    }
  }
  if (record.pairs.some((pair) => !pair.passed)) process.exitCode = 1;
}

async function presetCases() {
  return jobCoefficientPresets.map(({ jobId, level, gcd, critical, directHit }) =>
    single(`preset-${jobId.toLowerCase()}-${level}-${gcd.toFixed(2)}`, jobId, {
      gcdChoices: [gcd], objective: "damage",
      ...(level !== 100 && { minItemLevel: 90, sync: { kind: "jobLevel", value: level } }),
    }, [binding([gcd], { critical, directHit })]),
  );
}

if (process.argv[2] === "--worker") {
  console.log(JSON.stringify(await runWorker(JSON.parse(process.argv[3]), process.argv[4] === "--trace")));
} else {
  await run();
}
