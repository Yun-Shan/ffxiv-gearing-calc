import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { closeSync, createReadStream, openSync } from "node:fs";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StringDecoder } from "node:string_decoder";
import { isDeepStrictEqual } from "node:util";
import { decodeGeneratedData } from "../../../src/data/binary/decode.ts";
import { compareHistoricalTiming, evaluateOptimizationTarget } from "./timing-acceptance.mjs";
import { EXISTING_MIP_CASE_IDS, MIP_CASES } from "./mip-acceptance-cases.mjs";
import { SINGLE_PRESSURE_CASES } from "./single-pressure-cases.mjs";
import { ARCHIVED_SINGLE_PRESSURE_CASES } from "./single-pressure-archive.mjs";
import { VARIABLE_PRESSURE_CASES } from "./variable-pressure-cases.mjs";
import { TIMING_BASELINE } from "./timing-baseline.mjs";
import ACCEPTANCE_BASELINE from "./acceptance-baseline.json" with { type: "json" };
import SINGLE_PRESSURE_BASELINE from "./single-pressure-baseline.json" with { type: "json" };
import { parseSearchStrategies } from "../../../scripts/node-tests/search-strategies.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(SCRIPT_DIR, "../../..");
const RUNS_ROOT = path.join(ROOT, "docs", "search-optimization", "acceptance-runs");
const SINGLE_PRESSURE_RUNS_ROOT = path.join(ROOT, ".tmp", "single-pressure-bench", "runs");
const VARIABLE_PRESSURE_RUNS_ROOT = path.join(ROOT, ".tmp", "variable-pressure-bench", "runs");
const DEFAULT_TIMEOUT_MS = 300_000;
const CHILD_HEAP_CAP_MIB = 2_560;
const TARGET_MS_PER_JOB = 30_000;
const SINGLE_JOB_TARGET_MS = 60_000;
let interruptedSignal = null;
let activeChild;
let forceTerminationTimer;

function optimizationTargetMs(caseItem) {
  return caseItem.jobs.length === 1 ? SINGLE_JOB_TARGET_MS : caseItem.jobs.length * TARGET_MS_PER_JOB;
}

function handleRunnerSignal(signal) {
  if (interruptedSignal !== null) {
    activeChild?.kill("SIGKILL");
    return;
  }
  interruptedSignal = signal;
  if (activeChild === undefined) return;
  activeChild.kill("SIGTERM");
  forceTerminationTimer = setTimeout(() => activeChild?.kill("SIGKILL"), 5_000);
  forceTerminationTimer.unref();
}

process.on("SIGINT", () => handleRunnerSignal("SIGINT"));
process.on("SIGTERM", () => handleRunnerSignal("SIGTERM"));

const ALL_NON_WEAPON_SLOTS = [
  "head", "body", "hands", "legs", "feet", "earrings", "necklace", "bracelet", "ring", "ring2",
];

const ACCEPTANCE_BASELINE_PATH = "docs/search-optimization/tools/acceptance-baseline.json";
const SINGLE_PRESSURE_BASELINE_PATH = "docs/search-optimization/tools/single-pressure-baseline.json";
const VARIABLE_PRESSURE_BASELINE_PATH = "docs/search-optimization/tools/variable-pressure-baseline.json";

function currentSoloThresholds(caseId, scores) {
  return Object.fromEntries(Object.entries(scores).map(([job, minimum]) => [job, {
    minimum,
    historyLabel: "当前九轮完整复跑确认的独立最优基线",
    matchingRecordCount: ACCEPTANCE_BASELINE.verifiedRunsPerCase,
    source: {
      record: ACCEPTANCE_BASELINE_PATH,
      caseId,
      jsonPointer: `/cases/${caseId}/expected/soloObjectiveScores/${job}`,
    },
  }]));
}

const ORIGINAL_CASES = [
  {
    id: "single-blm-sync735-730-795-damage",
    title: "BLM 单职业，同步 735，730–795，damage",
    jobs: ["BLM"], minItemLevel: 730, maxItemLevel: 795, syncLevel: 735,
    objective: "damage", metric: "damagePerPotency",
    commonSlots: [], foodStrategy: "independent", strategyTags: ["single", "job-count-1", "sync", "objective-damage"],
  },
  {
    id: "single-brd-unsynced-770-795-dps",
    title: "BRD 单职业，无同步，770–795，DPS",
    jobs: ["BRD"], minItemLevel: 770, maxItemLevel: 795,
    objective: "dps", metric: "damagePerSecond",
    commonSlots: [], foodStrategy: "independent", strategyTags: ["single", "job-count-1", "unsynced", "objective-dps"],
  },
  {
    id: "rdm-blm-780-795-shared-all-damage",
    title: "RDM+BLM，无同步，780–795，共享非武器装备与食物，damage",
    jobs: ["RDM", "BLM"], minItemLevel: 780, maxItemLevel: 795,
    objective: "damage",
    commonSlots: ALL_NON_WEAPON_SLOTS, foodStrategy: "shared", strategyTags: ["joint", "joint-2", "job-count-2", "unsynced", "shared-equipment", "shared-food", "objective-damage"],
  },
  {
    id: "rdm-blm-780-795-independent-damage",
    title: "RDM+BLM，无同步，780–795，不共享装备与食物，damage",
    jobs: ["RDM", "BLM"], minItemLevel: 780, maxItemLevel: 795,
    objective: "damage",
    commonSlots: [], foodStrategy: "independent", strategyTags: ["joint", "joint-2", "job-count-2", "unsynced", "unshared-equipment", "independent-food", "objective-damage"],
  },
  {
    id: "rpr-sam-sync735-rings-pair-dps",
    title: "RPR+SAM，同步 735，730–795，共享饰品和戒指对、食物，DPS",
    jobs: ["RPR", "SAM"], minItemLevel: 730, maxItemLevel: 795, syncLevel: 735,
    objective: "dps",
    commonSlots: ["earrings", "necklace", "bracelet", "ring", "ring2"], foodStrategy: "shared",
    strategyTags: ["joint", "joint-2", "job-count-2", "sync", "shared-equipment", "shared-food", "objective-dps"],
  },
  {
    id: "rdm-pct-sync735-gcd-shared-armor-dps",
    title: "RDM+PCT，同步 735，730–795，共享防具与常规饰品、食物，受 GCD 约束，DPS",
    jobs: ["RDM", "PCT"], minItemLevel: 730, maxItemLevel: 795, syncLevel: 735,
    objective: "dps",
    jobConstraints: { RDM: { gcdChoices: [2.48] }, PCT: { gcdChoices: [2.48, 2.5] } },
    commonSlots: ["head", "body", "hands", "legs", "feet", "earrings", "necklace", "bracelet"], foodStrategy: "shared",
    strategyTags: ["joint", "joint-2", "job-count-2", "sync", "shared-equipment", "shared-food", "gcd-constrained", "objective-dps"],
  },
  {
    id: "vpr-mch-sync735-rings-pair-dps",
    title: "VPR+MCH，同步 735，730–795，共享饰品和戒指对、食物，DPS",
    jobs: ["VPR", "MCH"], minItemLevel: 730, maxItemLevel: 795, syncLevel: 735,
    objective: "dps",
    commonSlots: ["earrings", "necklace", "bracelet", "ring", "ring2"], foodStrategy: "shared",
    strategyTags: ["joint", "joint-2", "job-count-2", "sync", "shared-equipment", "shared-food", "objective-dps"],
  },
  {
    id: "vpr-mch-sync735-wide715-795-rings-dps",
    title: "VPR+MCH，同步 735，715–795 宽域，共享饰品和戒指对、食物，DPS",
    jobs: ["VPR", "MCH"], minItemLevel: 715, maxItemLevel: 795, syncLevel: 735,
    objective: "dps",
    commonSlots: ["earrings", "necklace", "bracelet", "ring", "ring2"], foodStrategy: "shared",
    strategyTags: ["joint", "joint-2", "job-count-2", "sync", "wide-range", "shared-equipment", "shared-food", "objective-dps", "stress"],
  },
  {
    id: "rdm-blm-pct-sync735-gcd-shared-all-dps",
    title: "RDM+BLM+PCT，同步 735，730–795，共享非武器装备与食物、受 GCD 约束，DPS",
    jobs: ["RDM", "BLM", "PCT"], minItemLevel: 730, maxItemLevel: 795, syncLevel: 735,
    objective: "dps",
    jobConstraints: { RDM: { gcdChoices: [2.48] }, BLM: { gcdChoices: [2.48, 2.5] }, PCT: { gcdChoices: [2.48, 2.5] } },
    commonSlots: ALL_NON_WEAPON_SLOTS, foodStrategy: "shared",
    strategyTags: ["joint", "joint-3", "job-count-3", "sync", "shared-equipment", "shared-food", "gcd-constrained", "objective-dps"],
  },
  {
    id: "brd-dnc-mch-sync735-shared-all-dps",
    title: "BRD+DNC+MCH，同步 735，730–795，共享非武器装备与食物，DPS",
    jobs: ["BRD", "DNC", "MCH"], minItemLevel: 730, maxItemLevel: 795, syncLevel: 735,
    objective: "dps",
    commonSlots: ALL_NON_WEAPON_SLOTS, foodStrategy: "shared",
    strategyTags: ["joint", "joint-3", "job-count-3", "sync", "shared-equipment", "shared-food", "objective-dps"],
  },
  {
    id: "brd-dnc-mch-vpr-unsynced-independent-dps",
    title: "BRD+DNC+MCH+VPR，无同步，770–795，不共享装备与食物，DPS",
    jobs: ["BRD", "DNC", "MCH", "VPR"], minItemLevel: 770, maxItemLevel: 795,
    objective: "dps",
    commonSlots: [], foodStrategy: "independent",
    strategyTags: ["joint", "joint-4", "job-count-4", "unsynced", "unshared-equipment", "independent-food", "objective-dps"],
  },
  {
    id: "brd-dnc-mch-vpr-sync735-wide715-795-shared-accessories-dps",
    title: "BRD+DNC+MCH+VPR，同步 735，715–795 宽域，共享饰品和食物，DPS",
    jobs: ["BRD", "DNC", "MCH", "VPR"], minItemLevel: 715, maxItemLevel: 795, syncLevel: 735,
    objective: "dps",
    commonSlots: ["earrings", "necklace", "bracelet", "ring", "ring2"], foodStrategy: "shared",
    strategyTags: ["joint", "joint-4", "job-count-4", "sync", "wide-range", "shared-equipment", "shared-food", "objective-dps", "stress"],
  },
  {
    id: "brd-dnc-mch-nin-vpr-sync735-independent-dps",
    title: "BRD+DNC+MCH+NIN+VPR，同步 735，715–795，不共享装备与食物，DPS",
    jobs: ["BRD", "DNC", "MCH", "NIN", "VPR"], minItemLevel: 715, maxItemLevel: 795, syncLevel: 735,
    objective: "dps",
    commonSlots: [], foodStrategy: "independent",
    strategyTags: ["joint", "joint-5", "job-count-5", "sync", "unshared-equipment", "independent-food", "objective-dps"],
  },
  {
    id: "brd-dnc-mch-nin-vpr-sync735-wide715-795-shared-accessories-dps",
    title: "BRD+DNC+MCH+NIN+VPR，同步 735，715–795 宽域，共享饰品和食物，DPS",
    jobs: ["BRD", "DNC", "MCH", "NIN", "VPR"], minItemLevel: 715, maxItemLevel: 795, syncLevel: 735,
    objective: "dps",
    commonSlots: ["earrings", "necklace", "bracelet", "ring", "ring2"], foodStrategy: "shared",
    strategyTags: ["joint", "joint-5", "job-count-5", "sync", "wide-range", "shared-equipment", "shared-food", "objective-dps", "stress"],
  },
  {
    id: "pld-war-drk-gnb-sync735-wide715-795-shared-all-dps",
    title: "PLD+WAR+DRK+GNB，同步 735，715–795 宽域，共享非武器装备与食物，DPS",
    jobs: ["PLD", "WAR", "DRK", "GNB"], minItemLevel: 715, maxItemLevel: 795, syncLevel: 735,
    objective: "dps",
    commonSlots: ALL_NON_WEAPON_SLOTS, foodStrategy: "shared",
    strategyTags: ["joint", "joint-4", "job-count-4", "sync", "wide-range", "tank-group", "shared-equipment", "shared-food", "objective-dps", "stress"],
  },
  {
    id: "whm-sch-ast-sge-sync735-wide715-795-shared-all-dps",
    title: "WHM+SCH+AST+SGE，同步 735，715–795 宽域，共享非武器装备与食物，DPS",
    jobs: ["WHM", "SCH", "AST", "SGE"], minItemLevel: 715, maxItemLevel: 795, syncLevel: 735,
    objective: "dps",
    commonSlots: ALL_NON_WEAPON_SLOTS, foodStrategy: "shared",
    strategyTags: ["joint", "joint-4", "job-count-4", "sync", "wide-range", "healer-group", "shared-equipment", "shared-food", "objective-dps", "stress"],
  },
  {
    id: "blm-smn-rdm-pct-sync735-wide715-795-shared-all-dps",
    title: "BLM+SMN+RDM+PCT，同步 735，715–795 宽域，共享非武器装备与食物，DPS",
    jobs: ["BLM", "SMN", "RDM", "PCT"], minItemLevel: 715, maxItemLevel: 795, syncLevel: 735,
    objective: "dps",
    commonSlots: ALL_NON_WEAPON_SLOTS, foodStrategy: "shared",
    strategyTags: ["joint", "joint-4", "job-count-4", "sync", "wide-range", "int-dps-group", "shared-equipment", "shared-food", "objective-dps", "stress"],
  },
];

const CASES = [
  ...ORIGINAL_CASES.map((item) => EXISTING_MIP_CASE_IDS.includes(item.id)
    ? { ...item, strategyTags: [...item.strategyTags, "mip"] }
    : item),
  ...MIP_CASES,
].map((item) => {
  const timing = TIMING_BASELINE.cases[item.id];
  const baseline = ACCEPTANCE_BASELINE.cases[item.id];
  if (timing === undefined) throw new Error(`场景缺少九轮耗时基准：${item.id}`);
  if (baseline === undefined) throw new Error(`场景缺少当前结果基准：${item.id}`);
  assert.deepEqual({
    jobs: item.jobs.map((jobId) => ({
      jobId, clanIndex: 0, objective: item.objective,
      minItemLevel: item.minItemLevel, maxItemLevel: item.maxItemLevel,
      ...(item.syncLevel !== undefined && { sync: { kind: "itemLevel", value: item.syncLevel } }),
      maximizeTenacity: false, excludedSources: [], forcedGear: {}, foodId: 0,
      ...item.jobConstraints?.[jobId],
    })),
    commonSlots: item.commonSlots, foodStrategy: item.foodStrategy, objective: item.objective,
  }, baseline.configuration, `场景输入与当前结果基准不符：${item.id}`);
  if (item.jobs.length === 1) {
    assert.ok(Number.isFinite(baseline.expected.minimum) && baseline.expected.minimum > 0,
      `单职业结果基准缺少有效下限：${item.id}`);
  } else {
    assert.match(baseline.expected.normalizedJointValue?.numerator, /^[1-9][0-9]*$/);
    assert.match(baseline.expected.normalizedJointValue?.denominator, /^[1-9][0-9]*$/);
    assert.deepEqual(Object.keys(baseline.expected.soloObjectiveScores), item.jobs);
    assert.ok(Object.values(baseline.expected.soloObjectiveScores).every((score) => Number.isFinite(score) && score > 0));
  }
  return {
    ...item,
    ...(item.jobs.length === 1
      ? { minimum: baseline.expected.minimum }
      : {
          expectedRatio: baseline.expected.normalizedJointValue,
          soloObjectiveScoreThresholds: currentSoloThresholds(item.id, baseline.expected.soloObjectiveScores),
        }),
    baselineEvidence: {
      record: ACCEPTANCE_BASELINE_PATH,
      jsonPointer: `/cases/${item.id}`,
      dataSha256: ACCEPTANCE_BASELINE.dataSha256,
    },
    historyMs: timing.minMs,
    nineRound: { minMs: timing.minMs, averageMs: timing.averageMs, maxMs: timing.maxMs },
    historyLabel: "2026-11-01 同版本九轮完整复跑",
    historySource: "docs/search-optimization/tools/timing-baseline.mjs",
  };
});

const PACKAGE_MANIFEST_FILES = [
  "package.json",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "pnpm-lock.yaml",
  "yarn.lock",
];
const REQUIRED_BINARY_DATA_SOURCE_FILES = [
  "src/data/binary/schema.ts",
  "src/data/binary/types.ts",
  "src/data/binary/encode.ts",
  "src/data/binary/decode.ts",
];
const RUNTIME_SOURCE_EXTENSION = /\.(?:[cm]?[jt]sx?)$/i;
const TEST_SOURCE_FILE = /(?:^|[.-])(?:test|spec)\.[^.]+$/i;

function sha256(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function variablePressureInputSha256(config, dataSha256) {
  const input = JSON.stringify({ config, dataSha256 }, (_, value) => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]));
  });
  return sha256(input);
}

function printUsage() {
  console.log(`用法：node docs/search-optimization/tools/run-acceptance.mjs [选项]

默认按列表顺序运行全部 ${CASES.length} 个有效速度验收条件。选项：
  --list                                  只列场景，不运行
  --case ID1,ID2                          只运行指定场景（可重复）
  --job-count N                           只运行包含 N 个职业的场景
  --strategy TAG1,TAG2                    按策略标签筛选（命中任一标签）
  --timeout-ms N|unlimited                每案最长运行时间，默认 ${DEFAULT_TIMEOUT_MS}
  --single-pressure                       运行固定单档 GCD 单职业压力矩阵，目标 60 秒
  --archive-pressure                      复跑归档中的固定单档 GCD 单职业场景，目标 60 秒
  --variable-pressure                     运行单职业多档或不限 GCD 压力矩阵，目标 60 秒
  --reference FILE                        与对应单职业压力矩阵的 suite.json 逐案比较精确目标
  --help                                  显示帮助

优化目标为单职业 60 秒，联合搜索 30 秒 × 职业数。已有九轮历史的场景另行检查耗时劣化。

标签示例：single、joint、job-count-2、sync、unsynced、shared-equipment、
unshared-equipment、shared-food、independent-food、gcd-constrained、objective-dps、mip。
过滤条件可组合使用；若组合结果为空，命令会报错而不会生成空验收记录。`);
}

function parseArgs(argv) {
  const options = { caseIds: [], strategies: [], jobCount: undefined, list: false, help: false,
    timeoutMs: DEFAULT_TIMEOUT_MS, singlePressure: false, archivePressure: false, variablePressure: false, reference: undefined };
  const valueOptions = new Map([
    ["--case", "case"], ["--job-count", "jobCount"], ["--strategy", "strategy"],
    ["--timeout-ms", "timeoutMs"], ["--reference", "reference"],
  ]);
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    if (argument === "--list") { options.list = true; continue; }
    if (argument === "--single-pressure") { options.singlePressure = true; continue; }
    if (argument === "--archive-pressure") { options.archivePressure = true; continue; }
    if (argument === "--variable-pressure") { options.variablePressure = true; continue; }
    if (argument === "--help" || argument === "-h") { options.help = true; continue; }
    const equalIndex = argument.indexOf("=");
    const name = equalIndex < 0 ? argument : argument.slice(0, equalIndex);
    const key = valueOptions.get(name);
    if (!key) throw new Error(`不支持的参数：${argument}`);
    const value = equalIndex < 0 ? argv[++index] : argument.slice(equalIndex + 1);
    if (value === undefined || value === "") throw new Error(`${name} 缺少值`);
    if (key === "case") options.caseIds.push(...value.split(",").map((item) => item.trim()).filter(Boolean));
    else if (key === "strategy") options.strategies.push(...value.split(",").map((item) => item.trim()).filter(Boolean));
    else if (key === "jobCount") {
      const count = Number(value);
      if (!Number.isSafeInteger(count) || count < 1) throw new Error("--job-count 必须是正整数");
      options.jobCount = count;
    } else if (key === "timeoutMs") {
      if (value.trim().toLowerCase() === "unlimited") options.timeoutMs = null;
      else {
        const timeout = Number(value);
        if (!Number.isSafeInteger(timeout) || timeout <= 0) throw new Error("--timeout-ms 必须是正整数或 unlimited");
        options.timeoutMs = timeout;
      }
    } else if (key === "reference") options.reference = value;
  }
  if ([options.singlePressure, options.archivePressure, options.variablePressure].filter(Boolean).length > 1) {
    throw new Error("请单独选择 --single-pressure、--archive-pressure 或 --variable-pressure");
  }
  options.singlePressure ||= options.archivePressure;
  if (options.reference && !options.singlePressure && !options.variablePressure) {
    throw new Error("--reference 仅适用于单职业压力验收");
  }
  options.caseIds = [...new Set(options.caseIds)];
  options.strategies = [...new Set(options.strategies)];
  return options;
}

function formatVariablePressureLimits(config) {
  const { gcdChoices, speedMin, speedMax, minTenacity, toughnessMinPercent, maximizeTenacity, excludedGearIds, forcedGear } = config;
  const parts = [`GCD=${gcdChoices?.map((tier) => tier.toFixed(2)).join(",") ?? "不限"}`];
  if (speedMin !== undefined || speedMax !== undefined) parts.push(`速度=${speedMin ?? "不限"}–${speedMax ?? "不限"}`);
  if (minTenacity !== undefined) parts.push(`坚韧≥${minTenacity}`);
  if (toughnessMinPercent !== undefined) parts.push(`减伤≥${toughnessMinPercent}%`);
  if (maximizeTenacity) parts.push("最高坚韧");
  if (excludedGearIds?.length) parts.push(`排除装备=${excludedGearIds.join(",")}`);
  if (forcedGear) parts.push(`强制装备=${JSON.stringify(forcedGear)}`);
  return parts.join(" | ");
}

function formatCase(caseItem) {
  const sync = caseItem.syncJobLevel !== undefined ? `jobLevel${caseItem.syncJobLevel}`
    : caseItem.syncLevel === undefined ? "无同步" : `sync${caseItem.syncLevel}`;
  const common = caseItem.commonSlots.length === 0 ? "none" : caseItem.commonSlots.join(",");
  const expected = caseItem.singleConfig
    ? "完整证明、配装重算与精确目标复核"
    : caseItem.expectedRatio
      ? `${caseItem.expectedRatio.numerator}/${caseItem.expectedRatio.denominator}`
      : caseItem.minimum !== undefined
        ? `${caseItem.metric} >= ${caseItem.minimum}`
        : "首次完整证明建立精确结果基线";
  const history = caseItem.historyMs === undefined ? "n/a" : `${caseItem.historyMs}ms`;
  const soloScores = caseItem.soloObjectiveScoreThresholds
    ? ` | soloObjectiveScore=${caseItem.jobs.map((job) => `${job}>=${caseItem.soloObjectiveScoreThresholds[job]?.minimum ?? "NO_HISTORY_MATCH"}`).join(",")}`
    : "";
  const required = caseItem.requiredStrategies ? ` | requiredStrategies=${JSON.stringify(caseItem.requiredStrategies)}` : "";
  const gcd = caseItem.variablePressure ? ` | ${formatVariablePressureLimits(caseItem.singleConfig)}`
    : caseItem.singleConfig ? ` | GCD=${caseItem.singleConfig.gcdChoices[0].toFixed(2)}` : "";
  return `${caseItem.id} | ${caseItem.jobs.join("+")} | ${caseItem.minItemLevel}-${caseItem.maxItemLevel} ${sync} | common=${common} | food=${caseItem.foodStrategy} | ${caseItem.objective}${gcd} | ${expected}${soloScores} | history=${history}${caseItem.historyLabel ? ` (${caseItem.historyLabel})` : ""}${required} | target=${optimizationTargetMs(caseItem)}ms`;
}

function selectCases(options) {
  const cases = options.variablePressure ? VARIABLE_PRESSURE_CASES
    : options.archivePressure ? ARCHIVED_SINGLE_PRESSURE_CASES : options.singlePressure ? SINGLE_PRESSURE_CASES : CASES;
  const caseById = new Map(cases.map((caseItem) => [caseItem.id, caseItem]));
  const unknown = options.caseIds.filter((id) => !caseById.has(id));
  if (unknown.length) throw new Error(`未知场景 ID：${unknown.join(", ")}`);
  const selected = cases.filter((caseItem) =>
    (options.caseIds.length === 0 || options.caseIds.includes(caseItem.id)) &&
    (options.jobCount === undefined || caseItem.jobs.length === options.jobCount) &&
    (options.strategies.length === 0 || options.strategies.some((tag) => caseItem.strategyTags.includes(tag)))
  );
  if (selected.length === 0) {
    const filters = [
      options.caseIds.length ? `case=${options.caseIds.join(",")}` : undefined,
      options.jobCount === undefined ? undefined : `job-count=${options.jobCount}`,
      options.strategies.length ? `strategy=${options.strategies.join(",")}` : undefined,
    ].filter(Boolean).join("; ");
    throw new Error(`过滤条件没有匹配任何有效场景（${filters || "无"}）`);
  }
  return selected;
}

function gitCommand(args) {
  const result = spawnSync("git", args, { cwd: ROOT, encoding: "utf8", windowsHide: true });
  if (result.error || result.status !== 0) {
    return { ok: false, error: result.error?.message ?? result.stderr?.trim() ?? `git exit ${result.status}` };
  }
  return { ok: true, stdout: result.stdout };
}

function getGitState() {
  const head = gitCommand(["rev-parse", "HEAD"]);
  const status = gitCommand(["status", "--porcelain=v1", "--untracked-files=all"]);
  const paths = status.ok
    ? status.stdout.split(/\r?\n/).filter(Boolean).map((line) => ({ status: line.slice(0, 2), path: line.slice(3) }))
    : [];
  return {
    head: head.ok ? head.stdout.trim() : null,
    dirty: paths.length > 0,
    changedPaths: paths,
    ...(head.ok ? {} : { headError: head.error }),
    ...(status.ok ? {} : { statusError: status.error }),
  };
}

function getRuntimeEnvironment() {
  const cpus = os.cpus();
  return {
    node: {
      version: process.version,
      v8Version: process.versions.v8,
      executable: process.execPath,
    },
    platform: process.platform,
    architecture: process.arch,
    cpu: {
      model: cpus[0]?.model ?? null,
      logicalCoreCount: cpus.length,
      availableParallelism: typeof os.availableParallelism === "function"
        ? os.availableParallelism()
        : null,
    },
    memoryBytes: {
      total: os.totalmem(),
      freeAtSuiteStart: os.freemem(),
    },
  };
}

async function walkFiles(directory) {
  const files = [];
  let entries;
  try { entries = await readdir(directory, { withFileTypes: true }); }
  catch (error) { if (error?.code === "ENOENT") return files; throw error; }
  for (const entry of entries) {
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await walkFiles(absolute));
    else if (entry.isFile()) files.push(absolute);
  }
  return files;
}

async function strategyFiles() {
  const sourceRoots = [
    path.join(ROOT, "src", "domain"),
    path.join(ROOT, "src", "data"),
    path.join(ROOT, "scripts", "node-tests"),
    path.join(ROOT, "docs", "search-optimization", "tools"),
  ];
  const runtimeFiles = (await Promise.all(sourceRoots.map(walkFiles))).flat()
    .filter((file) => RUNTIME_SOURCE_EXTENSION.test(file) && !TEST_SOURCE_FILE.test(path.basename(file)) &&
      !file.split(path.sep).includes("__tests__"));
  const packageFiles = PACKAGE_MANIFEST_FILES.map((file) => path.join(ROOT, file));
  const baselinePaths = [ACCEPTANCE_BASELINE_PATH, SINGLE_PRESSURE_BASELINE_PATH, VARIABLE_PRESSURE_BASELINE_PATH];
  const allFiles = [...new Set([...packageFiles, ...runtimeFiles, ...baselinePaths.map((file) => path.join(ROOT, file))])]
    .sort((left, right) => left.localeCompare(right));
  const available = [];
  for (const file of allFiles) {
    try { if ((await stat(file)).isFile()) available.push(file); } catch { /* optional runner files may not exist */ }
  }
  const missingBinarySources = [...REQUIRED_BINARY_DATA_SOURCE_FILES, ...baselinePaths].filter((relative) =>
    !available.includes(path.join(ROOT, ...relative.split("/")))
  );
  if (missingBinarySources.length > 0) {
    throw new Error(`必需的运行时源码或验收基准缺失：${missingBinarySources.join(", ")}`);
  }
  return available;
}

async function createStrategySnapshot(runDir) {
  const files = await strategyFiles();
  const records = [];
  for (const source of files) {
    const relative = path.relative(ROOT, source).split(path.sep).join("/");
    const bytes = await readFile(source);
    const target = path.join(runDir, "strategy-snapshot", ...relative.split("/"));
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, bytes);
    records.push({ path: relative, sha256: sha256(bytes), bytes: bytes.byteLength, snapshot: `strategy-snapshot/${relative}` });
  }
  return records;
}

async function createDataSnapshot(runDir) {
  const source = path.join(ROOT, "src", "data", "generated-data.bin");
  const bytes = await readFile(source);
  const relative = "data-snapshot/generated-data.bin";
  const target = path.join(runDir, relative);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, bytes);
  return { path: relative, sha256: sha256(bytes), bytes: bytes.byteLength, sourceBytes: bytes };
}

function makeInputIntegrityBaseline(strategySources, dataSnapshot) {
  return {
    capturedAt: new Date().toISOString(),
    strategySources: strategySources.map(({ path: sourcePath, sha256: digest, bytes }) => ({
      path: sourcePath,
      sha256: digest,
      bytes,
    })),
    generatedData: {
      path: "src/data/generated-data.bin",
      sha256: dataSnapshot.sha256,
      bytes: dataSnapshot.bytes,
    },
  };
}

async function captureRuntimeInputHashes() {
  const files = await strategyFiles();
  const strategySources = [];
  const captureErrors = [];
  for (const source of files) {
    const relative = path.relative(ROOT, source).split(path.sep).join("/");
    try {
      const bytes = await readFile(source);
      strategySources.push({ path: relative, sha256: sha256(bytes), bytes: bytes.byteLength });
    } catch (error) {
      if (error?.code !== "ENOENT") captureErrors.push({ path: relative, error: error?.message ?? String(error) });
    }
  }
  let dataBytes = null;
  const dataPath = "src/data/generated-data.bin";
  try { dataBytes = await readFile(path.join(ROOT, ...dataPath.split("/"))); }
  catch (error) { if (error?.code !== "ENOENT") captureErrors.push({ path: dataPath, error: error?.message ?? String(error) }); }
  return {
    checkedAt: new Date().toISOString(),
    strategySources,
    captureErrors,
    generatedData: dataBytes === null ? null : {
      path: "src/data/generated-data.bin",
      sha256: sha256(dataBytes),
      bytes: dataBytes.byteLength,
    },
  };
}

function diffInputHashes(baseline, observed) {
  const expectedFiles = new Map([
    ...baseline.strategySources.map((item) => [`strategy/${item.path}`, { ...item, kind: "strategy" }]),
    [`generated-data/${baseline.generatedData.path}`, { ...baseline.generatedData, kind: "generated-data" }],
  ]);
  const observedFiles = new Map([
    ...observed.strategySources.map((item) => [`strategy/${item.path}`, { ...item, kind: "strategy" }]),
    ...(observed.generatedData
      ? [[`generated-data/${observed.generatedData.path}`, { ...observed.generatedData, kind: "generated-data" }]]
      : []),
  ]);
  const keys = [...new Set([...expectedFiles.keys(), ...observedFiles.keys()])].sort();
  return keys.flatMap((key) => {
    const expected = expectedFiles.get(key);
    const actual = observedFiles.get(key);
    if (expected?.sha256 === actual?.sha256 && expected?.bytes === actual?.bytes) return [];
    return [{
      kind: expected?.kind ?? actual?.kind,
      path: expected?.path ?? actual?.path,
      status: expected === undefined ? "added" : actual === undefined ? "removed" : "changed",
      baselineSha256: expected?.sha256 ?? null,
      observedSha256: actual?.sha256 ?? null,
      baselineBytes: expected?.bytes ?? null,
      observedBytes: actual?.bytes ?? null,
    }];
  });
}

async function readDataMetadata(sourceBytes = undefined) {
  const file = "src/data/generated-data.bin";
  const bytes = sourceBytes ?? await readFile(path.join(ROOT, ...file.split("/")));
  const gameData = await decodeGeneratedData(bytes);
  return {
    file,
    version: gameData.version,
    referenceCommit: gameData.provenance.commit,
    importedAt: gameData.provenance.importedAt,
    sha256: sha256(bytes),
    bytes: bytes.byteLength,
  };
}

function timestampToken(date = new Date()) {
  return date.toISOString().replace(/[-:.]/g, "").replace("Z", "Z");
}

async function createRunDirectory(runsRoot) {
  await mkdir(runsRoot, { recursive: true });
  const base = timestampToken();
  for (let suffix = 0; suffix < 1000; suffix++) {
    const name = suffix === 0 ? base : `${base}-${suffix}`;
    const candidate = path.join(runsRoot, name);
    try {
      await mkdir(candidate);
      return { name, path: candidate };
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
    }
  }
  throw new Error("无法为本次验收创建唯一输出目录");
}

function childEnvironment(caseItem, timeoutMs, searchStrategies) {
  const env = { ...process.env, FFXIV_PROFILE_TIMING: "1", FFXIV_SEARCH_STRATEGIES: JSON.stringify(searchStrategies) };
  for (const name of Object.keys(env)) {
    if (name.startsWith("DATA_TEST_")) delete env[name];
  }
  env.DATA_TEST_JOB_CONSTRAINTS = JSON.stringify(caseItem.jobConstraints ?? {});
  if (caseItem.singleConfig) {
    const configName = caseItem.variablePressure ? "DATA_TEST_VARIABLE_PRESSURE_CONFIG" : "DATA_TEST_SINGLE_PRESSURE_CONFIG";
    env[configName] = JSON.stringify(caseItem.singleConfig);
    env.DATA_TEST_SINGLE_TIMEOUT_MS = "unlimited";
    if (caseItem.pressureFoodIds !== undefined)
      env.DATA_TEST_SINGLE_PRESSURE_FOOD_IDS = JSON.stringify(caseItem.pressureFoodIds);
  } else if (caseItem.jobs.length === 1) {
    env.DATA_TEST_SINGLE_JOB = caseItem.jobs[0];
    env.DATA_TEST_SINGLE_MIN_ITEM_LEVEL = String(caseItem.minItemLevel);
    env.DATA_TEST_SINGLE_MAX_ITEM_LEVEL = String(caseItem.maxItemLevel);
    env.DATA_TEST_SINGLE_SYNC_LEVEL = caseItem.syncLevel === undefined ? "" : String(caseItem.syncLevel);
    env.DATA_TEST_SINGLE_OBJECTIVE = caseItem.objective;
    env.DATA_TEST_SINGLE_FOOD_ID = "0";
    env.DATA_TEST_SINGLE_TIMEOUT_MS = timeoutMs === null ? "unlimited" : String(timeoutMs);
  } else {
    env.DATA_TEST_JOBS = caseItem.jobs.join(",");
    env.DATA_TEST_COMMON_SLOTS = caseItem.commonSlots.length === 0 ? "none" : caseItem.commonSlots.join(",");
    env.DATA_TEST_FOOD_STRATEGY = caseItem.foodStrategy;
    env.DATA_TEST_OBJECTIVE = caseItem.objective;
    env.DATA_TEST_MIN_ITEM_LEVEL = String(caseItem.minItemLevel);
    env.DATA_TEST_MAX_ITEM_LEVEL = String(caseItem.maxItemLevel);
    env.DATA_TEST_SYNC_LEVEL = caseItem.syncLevel === undefined ? "" : String(caseItem.syncLevel);
    // The existing V3 entry caps finite budgets at 235 seconds. Larger suite deadlines
    // are enforced by this parent process and leave the V3 watchdog unlimited.
    env.DATA_TEST_V3_TIMEOUT_MS = timeoutMs === null || timeoutMs > 235_000
      ? "unlimited"
      : String(timeoutMs);
  }
  return env;
}

class ResultJsonParser {
  constructor() {
    this.decoder = new StringDecoder("utf8");
    this.pending = "";
    this.currentLine = "";
    this.candidate = undefined;
    this.lastResult = undefined;
  }

  add(chunk) {
    this.pending += this.decoder.write(chunk);
    let lineEnd;
    while ((lineEnd = this.pending.indexOf("\n")) >= 0) {
      const line = this.pending.slice(0, lineEnd).replace(/\r$/, "");
      this.pending = this.pending.slice(lineEnd + 1);
      this.consumeLine(line);
    }
  }

  finish() {
    this.pending += this.decoder.end();
    if (this.pending) this.consumeLine(this.pending.replace(/\r$/, ""));
    this.pending = "";
  }

  consumeLine(line) {
    if (!this.candidate) {
      const first = line.search(/\S/);
      if (first < 0 || line[first] !== "{") return;
      this.candidate = { text: "", depth: 0, inString: false, escaped: false };
      line = line.slice(first);
    }
    const candidate = this.candidate;
    candidate.text += `${line}\n`;
    for (const character of line) {
      if (candidate.inString) {
        if (candidate.escaped) candidate.escaped = false;
        else if (character === "\\") candidate.escaped = true;
        else if (character === '"') candidate.inString = false;
        continue;
      }
      if (character === '"') candidate.inString = true;
      else if (character === "{") candidate.depth++;
      else if (character === "}") candidate.depth--;
    }
    if (candidate.depth !== 0) return;
    try {
      const parsed = JSON.parse(candidate.text.trim());
      if (isResultObject(parsed)) this.lastResult = parsed;
    } catch {
      // Non-result JSON printed by the runner (for example its input configuration) is ignored.
    }
    this.candidate = undefined;
  }
}

class SolverProfileParser {
  constructor() {
    this.decoder = new StringDecoder("utf8");
    this.pending = "";
    this.events = [];
    this.candidateCounts = undefined;
    this.observedPeakRss = undefined;
  }

  add(chunk) {
    this.pending += this.decoder.write(chunk);
    let lineEnd;
    while ((lineEnd = this.pending.indexOf("\n")) >= 0) {
      this.consumeLine(this.pending.slice(0, lineEnd).replace(/\r$/, ""));
      this.pending = this.pending.slice(lineEnd + 1);
    }
  }

  finish() {
    this.pending += this.decoder.end();
    if (this.pending) this.consumeLine(this.pending.replace(/\r$/, ""));
    this.pending = "";
  }

  consumeLine(line) {
    const prefix = "[求解器诊断] ";
    try {
      const candidatePrefix = "[候选数] ";
      if (line.startsWith(candidatePrefix)) {
        this.candidateCounts = JSON.parse(line.slice(candidatePrefix.length));
        return;
      }
      const rssPrefix = "[压力 RSS] ";
      if (line.startsWith(rssPrefix)) {
        this.observedPeakRss = JSON.parse(line.slice(rssPrefix.length));
        return;
      }
      if (!line.startsWith(prefix)) return;
      const outer = JSON.parse(line.slice(prefix.length));
      if (typeof outer.message !== "string" || !outer.message.startsWith("PROFILE ")) return;
      const profile = JSON.parse(outer.message.slice("PROFILE ".length));
      this.events.push({
        sequence: this.events.length + 1,
        backend: outer.backend ?? null,
        model: outer.model ?? null,
        profile,
      });
    } catch {
      // Keep the raw log as the source of truth if a diagnostic line is truncated.
    }
  }
}

function isResultObject(value) {
  if (value === null || typeof value !== "object") return false;
  if (value.proof?.complete === true && value.normalizedJointValue && value.statistics) return true;
  return value.proof && value.result && value.statistics && value.scenario;
}

async function runChild(caseItem, runDir, timeoutMs, inputIntegrityBaseline, searchStrategies, referenceObjective) {
  const caseDir = path.join(runDir, "cases", caseItem.id);
  await mkdir(caseDir, { recursive: true });
  const scriptPath = caseItem.jobs.length === 1
    ? path.join(SCRIPT_DIR, "run-single.mjs")
    : path.join(ROOT, "scripts", "node-tests", "run-v3.mjs");
  const childArgs = [
    `--max-old-space-size=${CHILD_HEAP_CAP_MIB}`,
    "--experimental-strip-types",
    scriptPath,
  ];
  const runnerTimeoutMs = !caseItem.singleConfig &&
    (caseItem.jobs.length === 1 || timeoutMs === null || timeoutMs <= 235_000)
    ? timeoutMs
    : null;
  const execution = {
    command: process.execPath,
    args: childArgs,
    cwd: ROOT,
    heapCapMiB: CHILD_HEAP_CAP_MIB,
    stdioCapture: "direct-file-descriptors",
    profileTiming: true,
    parentWatchdogTimeoutMs: timeoutMs,
    runnerSearchTimeoutMs: runnerTimeoutMs,
    strategies: searchStrategies,
  };
  const caseConfig = {
    id: caseItem.id,
    title: caseItem.title,
    jobs: caseItem.jobs,
    itemLevelRange: [caseItem.minItemLevel, caseItem.maxItemLevel],
    ...(caseItem.singleConfig && { singleConfig: caseItem.singleConfig }),
    ...(caseItem.variablePressure && {
      variablePressure: true,
      inputSha256: variablePressureInputSha256(caseItem.singleConfig, inputIntegrityBaseline.generatedData.sha256),
    }),
    ...(caseItem.pressureFoodIds && { pressureFoodIds: caseItem.pressureFoodIds }),
    ...(caseItem.syncLevel === undefined ? {} : { syncLevel: caseItem.syncLevel }),
    objective: caseItem.objective,
    commonSlots: caseItem.commonSlots,
    foodStrategy: caseItem.foodStrategy,
    jobConstraints: caseItem.jobConstraints ?? {},
    searchDefaults: {
      maximizeTenacity: false,
      excludedSources: [],
      forcedGear: {},
      foodId: 0,
    },
    expected: caseItem.singleConfig
      ? referenceObjective ?? { exactObjective: null }
      : caseItem.expectedRatio
      ? { normalizedJointValueAtLeast: caseItem.expectedRatio }
      : caseItem.minimum !== undefined
        ? { [caseItem.metric]: { atLeast: caseItem.minimum } }
        : caseItem.establishExactBaseline ? { exactBaselineRequired: true } : null,
    soloObjectiveScoreAtLeast: caseItem.soloObjectiveScoreThresholds ?? null,
    ...(caseItem.baselineEvidence && { baselineEvidence: caseItem.baselineEvidence }),
    missingSoloObjectiveScoreThresholdJobs: caseItem.jobs.filter((job) => caseItem.jobs.length > 1 && !caseItem.soloObjectiveScoreThresholds?.[job]),
    historicalFastestMs: caseItem.historyMs ?? null,
    optimizationTargetMs: optimizationTargetMs(caseItem),
    historyLabel: caseItem.historyLabel ?? "最新已知耗时基线",
    historySource: caseItem.historySource,
    strategyTags: caseItem.strategyTags,
    requiredStrategies: caseItem.requiredStrategies ?? {},
    timeoutMs: timeoutMs ?? "unlimited",
    execution,
    process: caseItem.jobs.length === 1
      ? ["node", `--max-old-space-size=${CHILD_HEAP_CAP_MIB}`, "--experimental-strip-types", "docs/search-optimization/tools/run-single.mjs"]
      : ["node", `--max-old-space-size=${CHILD_HEAP_CAP_MIB}`, "--experimental-strip-types", "scripts/node-tests/run-v3.mjs"],
    environment: { FFXIV_PROFILE_TIMING: "1" },
    inputIntegrity: {
      suiteBaseline: inputIntegrityBaseline,
      before: null,
      beforeChangedPaths: [],
      after: null,
      afterChangedPaths: [],
    },
  };
  await writeFileJson(path.join(caseDir, "config.json"), caseConfig);

  const stdoutPath = path.join(caseDir, "stdout.log");
  const stderrPath = path.join(caseDir, "stderr.log");
  const before = await captureRuntimeInputHashes();
  const beforeChangedPaths = diffInputHashes(inputIntegrityBaseline, before);
  const runtimeInputIntegrity = {
    suiteBaseline: inputIntegrityBaseline,
    before,
    beforeChangedPaths,
    after: null,
    afterChangedPaths: [],
    changedPaths: beforeChangedPaths,
    status: beforeChangedPaths.length === 0 ? "preflight-matched" : "preflight-mismatch",
  };
  caseConfig.inputIntegrity = runtimeInputIntegrity;
  await writeFileJson(path.join(caseDir, "config.json"), caseConfig);

  if (beforeChangedPaths.length > 0) {
    const after = await captureRuntimeInputHashes();
    const afterChangedPaths = diffInputHashes(inputIntegrityBaseline, after);
    runtimeInputIntegrity.after = after;
    runtimeInputIntegrity.afterChangedPaths = afterChangedPaths;
    runtimeInputIntegrity.changedPaths = [...beforeChangedPaths, ...afterChangedPaths];
    runtimeInputIntegrity.status = "skipped-preflight-mismatch";
    caseConfig.inputIntegrity = runtimeInputIntegrity;
    await writeFileJson(path.join(caseDir, "config.json"), caseConfig);
    await Promise.all([
      writeFile(stdoutPath, "", { flag: "wx" }),
      writeFile(stderrPath, "", { flag: "wx" }),
    ]);
    const checks = [
      ...validateCase(caseItem, undefined, null, false, caseItem.variablePressure ? referenceObjective : undefined),
      {
        name: "runtime-inputs-match-suite-baseline-before-case",
        passed: false,
        expected: "suite snapshot SHA-256",
        changedPaths: beforeChangedPaths,
      },
      {
        name: "runtime-inputs-match-suite-baseline-after-case",
        passed: afterChangedPaths.length === 0,
        expected: "suite snapshot SHA-256",
        changedPaths: afterChangedPaths,
      },
    ];
    const targetMs = optimizationTargetMs(caseItem);
    const optimizationTarget = evaluateOptimizationTarget(null, targetMs);
    const record = {
      id: caseItem.id,
      title: caseItem.title,
      scenario: caseConfig,
      startedAt: before.checkedAt,
      finishedAt: after.checkedAt,
      childStarted: false,
      childExitCode: null,
      childSignal: null,
      timedOut: false,
      spawnError: null,
      measuredSearchMs: null,
      optimizationTarget,
      optimizationTargetMs: targetMs,
      optimizationTargetMet: optimizationTarget.met,
      optimizationTargetGapMs: optimizationTarget.gapMs,
      historicalFastestMs: caseItem.historyMs ?? null,
      historyLabel: caseItem.historyLabel ?? "最新已知耗时基线",
      historySource: caseItem.historySource,
      execution,
      runtimeInputIntegrity,
      soloObjectiveScores: summarizeSoloObjectiveScores(caseItem, undefined),
      strategy: describeStrategy(caseItem, undefined),
      solverProfiles: [],
      checks,
      ...(caseItem.variablePressure && { resultPassed: false }),
      passed: false,
      stdoutLog: `cases/${caseItem.id}/stdout.log`,
      stderrLog: `cases/${caseItem.id}/stderr.log`,
      error: "运行前源码或 generated-data.bin 与 suite 快照不一致，已跳过子进程。",
    };
    await writeFileJson(path.join(caseDir, "result.json"), { ...record, output: null });
    return record;
  }

  const stdoutFd = openSync(stdoutPath, "wx");
  let stderrFd;
  try {
    stderrFd = openSync(stderrPath, "wx");
  } catch (error) {
    closeSync(stdoutFd);
    throw error;
  }
  const parser = new ResultJsonParser();
  const profileParser = new SolverProfileParser();
  const start = new Date().toISOString();
  let child;
  try {
    child = spawn(process.execPath, childArgs, {
      cwd: ROOT,
      env: childEnvironment(caseItem, timeoutMs, searchStrategies),
      stdio: ["ignore", stdoutFd, stderrFd],
      windowsHide: true,
    });
  } finally {
    closeSync(stdoutFd);
    closeSync(stderrFd);
  }
  activeChild = child;
  if (interruptedSignal !== null) child.kill("SIGTERM");
  let timedOut = false;
  let spawnError = null;
  let timer;
  if (timeoutMs !== null) {
    timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      const forceTimer = setTimeout(() => child.kill("SIGKILL"), 5000);
      forceTimer.unref();
    }, timeoutMs);
    timer.unref();
  }
  child.once("error", (error) => { spawnError = error; });
  const exit = await new Promise((resolve) => child.once("close", (code, signal) => resolve({ code, signal })));
  if (activeChild === child) activeChild = undefined;
  if (forceTerminationTimer) {
    clearTimeout(forceTerminationTimer);
    forceTerminationTimer = undefined;
  }
  if (timer) clearTimeout(timer);
  for await (const chunk of createReadStream(stdoutPath)) {
    parser.add(chunk);
    profileParser.add(chunk);
  }
  parser.finish();
  profileParser.finish();
  const after = await captureRuntimeInputHashes();
  const afterChangedPaths = diffInputHashes(inputIntegrityBaseline, after);
  runtimeInputIntegrity.after = after;
  runtimeInputIntegrity.afterChangedPaths = afterChangedPaths;
  runtimeInputIntegrity.changedPaths = [...beforeChangedPaths, ...afterChangedPaths];
  runtimeInputIntegrity.status = afterChangedPaths.length === 0 ? "matched-through-case" : "changed-during-or-after-case";
  caseConfig.inputIntegrity = runtimeInputIntegrity;
  await writeFileJson(path.join(caseDir, "config.json"), caseConfig);
  const result = parser.lastResult;
  const measuredSearchMs = measuredSearchTime(result);
  const targetMs = optimizationTargetMs(caseItem);
  const optimizationTarget = evaluateOptimizationTarget(measuredSearchMs, targetMs);
  const historicalComparison = compareHistoricalTiming({
    actualMs: measuredSearchMs,
    historicalBestMs: caseItem.historyMs,
    nineRoundMinMs: caseItem.nineRound?.minMs,
    nineRoundAverageMs: caseItem.nineRound?.averageMs,
    nineRoundMaxMs: caseItem.nineRound?.maxMs,
  });
  const checks = [
    ...validateCase(caseItem, result, exit.code, timedOut, referenceObjective),
    {
      name: "optimization-target-met",
      passed: optimizationTarget.met,
      actualMs: optimizationTarget.actualMs,
      targetMs: optimizationTarget.targetMs,
      gapMs: optimizationTarget.gapMs,
    },
    ...(caseItem.singleConfig ? [] : [{
      name: "historical-comparison-not-regressed",
      passed: historicalComparison.passed,
      status: historicalComparison.status,
      actualMs: historicalComparison.actualMs,
      historicalBestMs: historicalComparison.historicalBestMs,
      nineRound: historicalComparison.nineRound,
    }]),
    {
      name: "runtime-inputs-match-suite-baseline-before-case",
      passed: beforeChangedPaths.length === 0,
      expected: "suite snapshot SHA-256",
      changedPaths: beforeChangedPaths,
    },
    {
      name: "runtime-inputs-match-suite-baseline-after-case",
      passed: afterChangedPaths.length === 0,
      expected: "suite snapshot SHA-256",
      changedPaths: afterChangedPaths,
    },
  ];
  const resultPassed = checks
    .filter((check) => !["optimization-target-met", "historical-comparison-not-regressed"].includes(check.name))
    .every((check) => check.passed);
  const solverProfiles = profileParser.events;
  const strategy = describeStrategy(caseItem, result, solverProfiles);
  const record = {
    id: caseItem.id,
    title: caseItem.title,
    scenario: caseConfig,
    startedAt: start,
    finishedAt: new Date().toISOString(),
    childStarted: true,
    childExitCode: exit.code,
    childSignal: exit.signal,
    interrupted: interruptedSignal !== null,
    interruptionSignal: interruptedSignal,
    timedOut,
    spawnError: spawnError?.message ?? null,
    measuredSearchMs,
    ...(caseItem.singleConfig && {
      exactObjective: result?.pressure?.exactObjective ?? null,
      ...(caseItem.singleConfig.maximizeTenacity && { maximumTenacity: result?.pressure?.maximumTenacity ?? null }),
      candidateCounts: profileParser.candidateCounts ?? null,
      observedPeakRssBytes: result?.runtime?.peakRssBytes ?? profileParser.observedPeakRss?.peakRssBytes ?? null,
      peakRssIsPartial: result?.runtime?.peakRssBytes === undefined,
      solverWallMs: result?.statistics?.solverWallMs ?? null,
      completedNativeSolveMs: solverProfiles.reduce((sum, { profile }) =>
        sum + (profile.phase === "highs-solve-end" ? profile.nativeRunMs ?? 0 : 0), 0),
    }),
    optimizationTarget,
    optimizationTargetMs: targetMs,
    optimizationTargetMet: optimizationTarget.met,
    optimizationTargetGapMs: optimizationTarget.gapMs,
    historicalComparison,
    historicalFastestMs: caseItem.historyMs ?? null,
    historyLabel: caseItem.historyLabel ?? "最新已知耗时基线",
    historySource: caseItem.historySource,
    execution,
    runtimeInputIntegrity,
    soloObjectiveScores: summarizeSoloObjectiveScores(caseItem, result),
    resultPassed,
    strategy,
    solverProfiles,
    checks,
    passed: checks.every((check) => check.passed),
    stdoutLog: `cases/${caseItem.id}/stdout.log`,
    stderrLog: `cases/${caseItem.id}/stderr.log`,
  };
  await writeFileJson(path.join(caseDir, "result.json"), {
    ...record,
    output: result ?? null,
    error: result ? null : (timedOut
      ? `进程超过 ${timeoutMs}ms 时限`
      : interruptedSignal !== null
        ? `验收运行器收到 ${interruptedSignal}，已保存中断前日志和 profile；搜索结果/证明未完成`
        : spawnError?.message ?? `未能从标准输出解析最终结果（exit=${exit.code}, signal=${exit.signal ?? "none"}）`),
  });
  return record;
}

function summarizeSoloObjectiveScores(caseItem, result) {
  if (caseItem.jobs.length < 2) return [];
  return caseItem.jobs.map((job) => {
    const threshold = caseItem.soloObjectiveScoreThresholds?.[job] ?? null;
    const soloActual = result?.jobs?.[job]?.soloOptimum?.objectiveScore;
    const jointActual = result?.jobs?.[job]?.joint?.objectiveScore;
    return {
      job,
      expectedMinimum: threshold?.minimum ?? null,
      actualSoloOptimum: Number.isFinite(soloActual) ? soloActual : null,
      actualJointObjectiveScore: Number.isFinite(jointActual) ? jointActual : null,
      historyLabel: threshold?.historyLabel ?? null,
      matchingRecordCount: threshold?.matchingRecordCount ?? null,
      source: threshold?.source ?? null,
      passed: threshold !== null && Number.isFinite(soloActual) && soloActual >= threshold.minimum,
    };
  });
}

function measuredSearchTime(result) {
  return result ? result.statistics.elapsedMs : null;
}

function exactRatioAtLeast(actual, minimum) {
  if (!actual || !minimum) return false;
  try {
    return BigInt(actual.numerator) * BigInt(minimum.denominator) >=
      BigInt(minimum.numerator) * BigInt(actual.denominator);
  } catch {
    return false;
  }
}

async function pressureReferences(file, cases, dataSha256, variableBaseline) {
  const references = new Map();
  const variablePressure = variableBaseline !== undefined;
  function addReference(caseItem, exactObjective, maximumTenacity, source) {
    assert.match(exactObjective?.numerator, /^[1-9][0-9]*$/);
    assert.match(exactObjective?.denominator, /^[1-9][0-9]*$/);
    if (caseItem.singleConfig.maximizeTenacity)
      assert.ok(Number.isSafeInteger(maximumTenacity), `参考结果缺少最高坚韧原始值：${caseItem.id}`);
    const previous = references.get(caseItem.id);
    if (previous) {
      assert.ok(exactRatioAtLeast(exactObjective, previous.exactObjective) &&
        exactRatioAtLeast(previous.exactObjective, exactObjective), `精确目标参考互相冲突：${caseItem.id}`);
      assert.equal(maximumTenacity, previous.maximumTenacity, `最高坚韧参考互相冲突：${caseItem.id}`);
    }
    references.set(caseItem.id, { exactObjective, ...(maximumTenacity !== undefined && { maximumTenacity }), source });
  }
  if (variablePressure) {
    assert.equal(variableBaseline.schemaVersion, 1, "多档或不限 GCD 基准版本无效");
    if (dataSha256 === variableBaseline.dataSha256) {
      for (const caseItem of cases) {
        const record = variableBaseline.cases[caseItem.id];
        if (record === undefined) continue;
        assert.deepEqual(caseItem.singleConfig, record.config, `多档或不限 GCD 基准的场景输入不同：${caseItem.id}`);
        addReference(caseItem, record.exactObjective, record.maximumTenacity, {
          record: VARIABLE_PRESSURE_BASELINE_PATH,
          jsonPointer: `/cases/${caseItem.id}`,
          evidence: record.source,
        });
      }
    }
  } else {
    const historicalCustomB = ACCEPTANCE_BASELINE.cases["custom-b"];
    for (const caseItem of cases) {
      if (caseItem.archiveExpectedObjective === undefined) continue;
      assert.equal(dataSha256, caseItem.baselineEvidence.dataSha256, `归档场景要求使用相同的游戏数据：${caseItem.id}`);
      addReference(caseItem, caseItem.archiveExpectedObjective, undefined, caseItem.baselineEvidence.record);
    }
    if (dataSha256 === ACCEPTANCE_BASELINE.dataSha256) {
      const customB = cases.find(({ id }) => id === "custom-b");
      if (customB) {
        assert.deepEqual({ excludedSources: [], forcedGear: {}, ...customB.singleConfig }, historicalCustomB.configuration.jobs[0]);
        addReference(customB, historicalCustomB.exact.single, undefined, ACCEPTANCE_BASELINE_PATH);
      }
    }
    if (dataSha256 === SINGLE_PRESSURE_BASELINE.dataSha256) {
      assert.equal(SINGLE_PRESSURE_BASELINE.schemaVersion, 1);
      for (const caseItem of cases) {
        const record = SINGLE_PRESSURE_BASELINE.cases[caseItem.id];
        if (record === undefined) continue;
        assert.deepEqual(caseItem.singleConfig, record.config, `固定精确目标的场景输入不同：${caseItem.id}`);
        addReference(caseItem, record.exactObjective, record.maximumTenacity, SINGLE_PRESSURE_BASELINE_PATH);
      }
    }
  }
  if (file === undefined) return references;

  const referenceBytes = await readFile(file);
  const reference = JSON.parse(referenceBytes.toString("utf8"));
  const mode = variablePressure ? "variablePressure" : "singlePressure";
  assert.equal(reference.options?.[mode], true, "参考结果须使用相同的单职业压力矩阵模式");
  assert.equal(reference.gameData?.sha256, dataSha256, "参考结果的游戏数据哈希不同");
  const source = variablePressure ? { record: file, sha256: sha256(referenceBytes) } : file;
  for (const caseItem of cases) {
    const record = reference.cases.find(({ id }) => id === caseItem.id);
    if (record === undefined) continue;
    assert.deepEqual(record.scenario?.singleConfig, caseItem.singleConfig, `参考场景输入不同：${caseItem.id}`);
    assert.deepEqual(record.scenario?.pressureFoodIds, caseItem.pressureFoodIds, `参考场景食物池不同：${caseItem.id}`);
    if (record.resultPassed !== true) continue;
    if (variablePressure) {
      const inputSha256 = variablePressureInputSha256(caseItem.singleConfig, dataSha256);
      assert.equal(record.scenario.inputSha256, inputSha256, `参考场景输入指纹不同：${caseItem.id}`);
    }
    addReference(caseItem, record.exactObjective, record.maximumTenacity, source);
  }
  return references;
}

function validateCase(caseItem, result, exitCode, timedOut, reference) {
  const checks = [
    { name: "child-exited-normally", passed: exitCode === 0 && !timedOut, actual: { exitCode, timedOut } },
    { name: "result-json-found", passed: result !== undefined, actual: result === undefined ? null : "parsed" },
    { name: "proof-complete", passed: result?.proof?.complete === true, actual: result?.proof?.complete ?? null },
  ];
  if (caseItem.singleConfig) {
    const actual = result?.pressure?.exactObjective;
    checks.push({
      name: "single-pressure-loadout-recalculated",
      passed: result?.pressure?.legal === true,
      error: result?.pressure?.error ?? null,
    }, {
      name: "single-pressure-config-matches",
      passed: isDeepStrictEqual(result?.pressure?.config, caseItem.singleConfig) &&
        (!caseItem.variablePressure || result?.pressure?.variablePressure === true),
    });
    if (reference !== undefined) checks.push({
      name: "single-pressure-exact-objective-equals-reference",
      passed: exactRatioAtLeast(actual, reference.exactObjective) && exactRatioAtLeast(reference.exactObjective, actual),
      actual: actual ?? null,
      expected: reference.exactObjective,
    });
    if (caseItem.pressureFoodIds !== undefined) checks.push({
      name: "archive-pressure-foods-match",
      passed: isDeepStrictEqual(result?.pressure?.foodIds, caseItem.pressureFoodIds),
      actual: result?.pressure?.foodIds ?? null,
      expected: caseItem.pressureFoodIds,
    });
    if (caseItem.singleConfig.maximizeTenacity) checks.push({
      name: "single-pressure-maximum-tenacity-proved",
      passed: result?.proof?.maximumTenacityProof === true,
      actual: result?.pressure?.maximumTenacity ?? null,
    });
    if (reference?.maximumTenacity !== undefined) checks.push({
      name: "single-pressure-maximum-tenacity-equals-reference",
      passed: result?.pressure?.maximumTenacity === reference.maximumTenacity,
      actual: result?.pressure?.maximumTenacity ?? null,
      expected: reference.maximumTenacity,
    });
  }
  if (caseItem.jobs.length > 1) {
    for (const job of caseItem.jobs) {
      const threshold = caseItem.soloObjectiveScoreThresholds?.[job];
      const actual = result?.jobs?.[job]?.soloOptimum?.objectiveScore;
      const jointActual = result?.jobs?.[job]?.joint?.objectiveScore;
      checks.push({
        name: `solo-objective-score-at-least-history-${job}`,
        passed: threshold !== undefined && Number.isFinite(actual) && actual >= threshold.minimum,
        expectedMinimum: threshold?.minimum ?? null,
        historyLabel: threshold?.historyLabel ?? "未找到精确匹配的历史 Node 记录；未猜测阈值",
        matchingRecordCount: threshold?.matchingRecordCount ?? 0,
        source: threshold?.source ?? null,
        actualSoloOptimum: Number.isFinite(actual) ? actual : null,
        actualJointObjectiveScore: Number.isFinite(jointActual) ? jointActual : null,
      });
    }
  }
  if (result) {
    if (caseItem.expectedRatio) {
      checks.push({
        name: "exact-normalized-result-at-least-history",
        passed: exactRatioAtLeast(result.normalizedJointValue, caseItem.expectedRatio),
        expected: caseItem.expectedRatio,
        actual: result.normalizedJointValue ?? null,
      });
    } else if (caseItem.minimum !== undefined) {
      const actual = caseItem.jobs.length === 1 ? result.result?.[caseItem.metric] : undefined;
      checks.push({
        name: `${caseItem.metric}-at-least-history`,
        passed: typeof actual === "number" && Number.isFinite(actual) && actual >= caseItem.minimum,
        expectedMinimum: caseItem.minimum,
        actual: actual ?? null,
      });
    } else if (caseItem.establishExactBaseline) {
      const ratio = result.normalizedJointValue;
      let valid = false;
      try {
        valid = typeof ratio?.numerator === "string" && typeof ratio?.denominator === "string" &&
          BigInt(ratio.numerator) >= 0n && BigInt(ratio.denominator) > 0n;
      } catch { /* a malformed or inexact baseline is not accepted */ }
      checks.push({
        name: "exact-result-baseline-established",
        passed: valid,
        actual: ratio ?? null,
      });
    }

  }
  return checks;
}

function describeStrategy(caseItem, result, solverProfiles = []) {
  const exactSearchesByJob = {};
  const jointModelEvents = [];
  for (const event of solverProfiles) {
    const profile = event.profile;
    if (profile?.phase === "exact-search-summary" && typeof profile.job === "string") {
      (exactSearchesByJob[profile.job] ??= []).push({
        model: event.model,
        elapsedMs: profile.elapsedMs ?? null,
        solverRuns: profile.solverRuns ?? null,
        variables: profile.variables ?? null,
        constraints: profile.constraints ?? null,
        primaryResourceSupportsEnabled: profile.primaryResourceSupportsEnabled ?? false,
        candidateUpperBound: profile.candidateUpperBound ?? null,
        conditionalResourceSupport: profile.conditionalResourceSupport ?? null,
      });
    }
    if ((typeof profile?.phase === "string" && profile.phase.startsWith("joint-")) ||
      (typeof event.model === "string" && event.model.startsWith("joint:"))) {
      jointModelEvents.push(event);
    }
  }
  return {
    entrypoint: caseItem.jobs.length === 1
      ? "docs/search-optimization/tools/run-single.mjs -> runOptimizationLocally -> exact MIP/signature-band proof"
      : "scripts/node-tests/run-v3.mjs -> runJointOptimizationLocally -> exact per-job baselines and joint proof",
    jobCount: caseItem.jobs.length,
    commonSlots: caseItem.commonSlots,
    foodStrategy: caseItem.foodStrategy,
    strategyTags: caseItem.strategyTags,
    exactSearchesByJob,
    jointModelEvents,
    orderedProfilePhases: solverProfiles.map((event) => ({
      sequence: event.sequence,
      phase: event.profile?.phase ?? "unlabeled-profile",
      backend: event.backend,
      model: event.model,
      job: event.profile?.job ?? null,
      elapsedMs: event.profile?.elapsedMs ?? event.profile?.totalMs ?? null,
      status: event.profile?.status ?? null,
      solverRuns: event.profile?.solverRuns ?? null,
      variables: event.profile?.variables ?? event.profile?.variableCount ?? null,
      constraints: event.profile?.constraints ?? event.profile?.rowCount ?? null,
      profile: event.profile,
    })),
    solverProfileEventCount: solverProfiles.length,
    solverProfiles,
    observedSearchStatistics: result?.statistics ?? null,
    sourceSnapshotDirectory: "../../strategy-snapshot",
  };
}

async function writeFileJson(file, value) {
  await writeFile(file, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function summarizeOutcomes(cases) {
  const historical = {
    optimized: 0,
    "optimized-with-warning": 0,
    "no-impact": 0,
    regression: 0,
    unavailable: 0,
  };
  const optimizationTarget = { met: 0, missed: 0, incomplete: 0 };
  for (const record of cases) {
    const targetStatus = record.optimizationTarget?.status ?? "incomplete";
    optimizationTarget[targetStatus === "met" ? "met" : targetStatus === "missed" ? "missed" : "incomplete"]++;
    const historyStatus = record.historicalComparison?.status ?? "unavailable";
    historical[Object.hasOwn(historical, historyStatus) ? historyStatus : "unavailable"]++;
  }
  return {
    cases: cases.length,
    resultPassed: cases.filter((record) => record.resultPassed === true).length,
    accepted: cases.filter((record) => record.passed === true).length,
    optimizationTarget,
    historicalComparison: historical,
  };
}

function formatSeconds(milliseconds) {
  return milliseconds === null ? "未完成" : `${(milliseconds / 1_000).toFixed(2)}s`;
}

function formatCaseProgress(record, index, total) {
  const proofPassed = record.checks?.find((check) => check.name === "proof-complete")?.passed === true;
  if (record.scenario?.singleConfig) {
    const legal = record.checks?.find(({ name }) => name === "single-pressure-loadout-recalculated")?.passed;
    const resultLabel = record.measuredSearchMs === null ? "无结果" : legal ? "重算通过" : "重算未通过";
    return `[${index + 1}/${total}] ${record.id} ${formatSeconds(record.measuredSearchMs)}；时限${record.optimizationTarget?.label ?? "未完成"}；配装${resultLabel}；证明${proofPassed ? "完整" : "未完成"}`;
  }
  return `[${index + 1}/${total}] ${record.id} ${formatSeconds(record.measuredSearchMs)}；时限${record.optimizationTarget?.label ?? "未完成"}；历史${record.historicalComparison?.label ?? "无法比较"}；结果${record.resultPassed ? "合法" : "非法"}；证明${proofPassed ? "完整" : "未完成"}`;
}

function renderMarkdown(suite) {
  if (suite.options.singlePressure || suite.options.variablePressure) return renderSinglePressureMarkdown(suite);
  const outcomes = summarizeOutcomes(suite.cases);
  const rows = suite.cases.map((record) => {
    const target = record.optimizationTarget;
    const proofPassed = record.checks?.find((check) => check.name === "proof-complete")?.passed === true;
    return `| ${record.id} | ${formatSeconds(record.measuredSearchMs)} / ${formatSeconds(target?.targetMs)} | ${target?.label ?? "未完成"} | ${record.historicalComparison?.label ?? "无法比较"} | ${record.resultPassed ? "合法" : "非法"} | ${proofPassed ? "完整" : "未完成"} |`;
  });
  const history = outcomes.historicalComparison;
  const lines = [
    "# Node 搜索优化验收",
    "",
    `- 运行时间：${suite.startedAt}；记录目录：\`${suite.runDirectory}\`；场景 ${outcomes.cases}。`,
    `- Git HEAD：\`${suite.repository.head ?? "unknown"}\`；dirty=${suite.repository.dirty}`,
    `- 游戏数据：\`${suite.gameData.version ?? "unknown"}\`；SHA-256 \`${suite.gameData.sha256}\`；参考 commit \`${suite.gameData.referenceCommit ?? "unknown"}\``,
    `- 策略快照文件：${suite.strategySources.length} 个；逐文件 SHA-256 和快照路径见 suite.json。`,
    `- 输入完整性基线：${suite.inputIntegrityBaseline.strategySources.length} 个策略文件和 generated-data.bin SHA-256；每案启动前与结束后重新计算并和基线比较。`,
    "- 联合场景独立基线来自 acceptance-baseline.json，本次九轮已按完整输入与原独立分母逐职复核。",
    `- Node：${suite.runtime.node.version}（${suite.runtime.platform}/${suite.runtime.architecture}）；CPU：${suite.runtime.cpu.model ?? "unknown"}，逻辑核心 ${suite.runtime.cpu.logicalCoreCount}；物理内存 ${suite.runtime.memoryBytes.total} bytes。`,
    `- 优化时限：单职业 ${suite.options.singleJobTargetMs / 1_000} 秒，联合 ${suite.options.targetMsPerJob / 1_000} 秒 × 职业数；达标 ${outcomes.optimizationTarget.met}，超时 ${outcomes.optimizationTarget.missed}，未完成 ${outcomes.optimizationTarget.incomplete}。`,
    `- 历史耗时：优化成功 ${history.optimized}；优化成功（提示）${history["optimized-with-warning"]}；耗时无影响 ${history["no-impact"]}；劣化 ${history.regression}；无法比较 ${history.unavailable}。`,
    `- 结果与证明：合法 ${outcomes.resultPassed}/${outcomes.cases}；综合通过 ${outcomes.accepted}/${outcomes.cases}。低于历史结果门槛、证明不完整或输入完整性失败均判为非法。`,
    "- 计时范围：领域搜索入口至完整结果返回前，直接读取 statistics.elapsedMs；当前 22 案均与同口径九轮基准比较。",
    "- 历史分类：不慢于历史最快为“优化成功”；高于历史最快但低于九轮均值为“优化成功（提示）”；不低于均值且不超过九轮最大值为“耗时无影响”；高于九轮最大值为“劣化”。",
    `- 环境：Node ${suite.runtime.node.version}（${suite.runtime.platform}/${suite.runtime.architecture}）；CPU ${suite.runtime.cpu.model ?? "unknown"}。中断：${suite.interrupted ? suite.interruptionSignal ?? "是" : "否"}。`,
    "",
    "| 场景 | 本轮耗时 / 时限 | 时限判定 | 历史对比 | 结果 | 最优性证明 |",
    "|---|---:|---|---|---|---|",
    ...rows,
    "",
    `总体结果：**${suite.passed ? "通过" : "未通过"}**（${outcomes.accepted}/${outcomes.cases} 案通过）。`,
    "",
    "每案 `config.json` 保存完整输入、逐职业历史 objectiveScore 下限、来源及运行前后 SHA；`result.json` 保存逐职业期望值/实际值、证明状态、按出现顺序排列的求解器 profile 阶段和各项验收判定。每案开始前和结束后会重新计算领域代码、Node 搜索工具、二进制格式源码及 generated-data.bin 的 SHA；前置检查不匹配时跳过子进程，结束检查变化时该案失败，并记录变更路径和基线/观察 SHA。`stdout.log`/`stderr.log` 保存未经截断的原始过程日志。`strategy-snapshot/` 保存 `src/domain`、`src/data` 运行时源码、`scripts/node-tests`、`docs/search-optimization/tools` 下非测试运行时代码和根目录包清单的副本，包括未跟踪源码；`data-snapshot/generated-data.bin` 保存本次使用的运行时数据。",
    `详细输入、历史数值、结果分数、profile 与各项校验见每案的 config.json/result.json。`,
    "",
  ];
  return `${lines.join("\n")}\n`;
}

function renderSinglePressureMarkdown(suite) {
  const { cases, resultPassed, accepted, optimizationTarget } = summarizeOutcomes(suite.cases);
  const variablePressure = suite.options.variablePressure;
  const rows = suite.cases.map((record) => {
    const proof = record.checks?.find(({ name }) => name === "proof-complete")?.passed === true;
    const legal = record.checks?.find(({ name }) => name === "single-pressure-loadout-recalculated")?.passed === true;
    const legality = record.measuredSearchMs === null ? "无结果" : legal ? "通过" : "未通过";
    const comparisons = record.checks?.filter(({ name }) => name.endsWith("-equals-reference")) ?? [];
    const exact = variablePressure && record.measuredSearchMs === null && record.scenario?.expected?.exactObjective
      ? "未比较"
      : comparisons.length ? (comparisons.every(({ passed }) => passed) ? "一致" : "未通过") : "无可比参考";
    return `| ${record.id} | ${formatSeconds(record.measuredSearchMs)} | ${record.optimizationTarget?.label ?? "未完成"} | ${legality} | ${proof ? "完整" : "未完成"} | ${exact} |`;
  });
  return [
    variablePressure ? "# 单职业多档或不限 GCD 压力验收" : "# 单职业固定 GCD 压力验收",
    "",
    `- 游戏数据 \`${suite.gameData.version}\`，SHA-256 \`${suite.gameData.sha256}\`。`,
    `- Node ${suite.runtime.node.version}（${suite.runtime.platform}/${suite.runtime.architecture}），CPU ${suite.runtime.cpu.model ?? "unknown"}。`,
    `- 领域耗时使用 statistics.elapsedMs。${suite.options.targetMsPerJob / 1_000} 秒目标达标 ${optimizationTarget.met}/${cases}，完整结果通过 ${resultPassed}/${cases}，综合通过 ${accepted}/${cases}。`,
    `- 每场启动独立进程。外部看门狗 ${suite.options.timeoutMs === null ? "不限时" : `${suite.options.timeoutMs} ms`}，领域搜索不限时。`,
    "",
    "| 场景 | 搜索耗时 | 时限判定 | 配装重算 | 最优性证明 | 精确目标参考 |",
    "|---|---:|---|---|---|---|",
    ...rows,
    "",
    "逐案配置、日志、精确目标、校验和阶段剖析见 cases 目录，完整运行信息和输入哈希见 suite.json。",
    ...(variablePressure ? ["每案的 inputSha256 绑定原始单职业配置与游戏数据 SHA-256。"] : []),
    "",
  ].join("\n");
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) { printUsage(); return; }
  const selected = selectCases(options);
  if (options.list) { for (const caseItem of selected) console.log(formatCase(caseItem)); return; }
  const searchStrategies = parseSearchStrategies();
  const pressure = options.singlePressure || options.variablePressure;
  const runsRoot = options.variablePressure ? VARIABLE_PRESSURE_RUNS_ROOT
    : options.singlePressure ? SINGLE_PRESSURE_RUNS_ROOT : RUNS_ROOT;
  const run = await createRunDirectory(runsRoot);
  console.log(`搜索性能验收记录：${path.relative(ROOT, run.path).split(path.sep).join("/")}`);
  console.log(`将按顺序执行 ${selected.length} 个场景；原始 stdout/stderr 仅写入本次记录目录。`);

  const startedAt = new Date().toISOString();
  const runtime = getRuntimeEnvironment();
  const repository = getGitState();
  const strategySources = await createStrategySnapshot(run.path);
  const dataSnapshot = await createDataSnapshot(run.path);
  const gameData = await readDataMetadata(dataSnapshot.sourceBytes);
  const variableBaseline = options.variablePressure
    ? JSON.parse(await readFile(path.join(run.path, "strategy-snapshot", VARIABLE_PRESSURE_BASELINE_PATH), "utf8"))
    : undefined;
  const referenceObjectives = pressure
    ? await pressureReferences(options.reference, selected, gameData.sha256, variableBaseline)
    : new Map();
  if (options.variablePressure) {
    for (const { id } of selected) assert.ok(referenceObjectives.has(id), `场景缺少同条件精确目标参考：${id}`);
  }
  delete dataSnapshot.sourceBytes;
  const inputIntegrityBaseline = makeInputIntegrityBaseline(strategySources, dataSnapshot);
  const suite = {
    schemaVersion: 7,
    timingScope: "domain-search-entry-to-result",
    runId: run.name,
    runDirectory: path.relative(ROOT, run.path).split(path.sep).join("/"),
    startedAt,
    finishedAt: null,
    options: {
      selectedCaseIds: selected.map((caseItem) => caseItem.id),
      jobCount: options.jobCount ?? null,
      strategies: options.strategies,
      searchStrategies,
      timeoutMs: options.timeoutMs,
      ...(pressure
        ? {
          ...(options.variablePressure ? { variablePressure: true }
            : { singlePressure: true, ...(options.archivePressure && { archivePressure: true }) }),
          reference: options.reference ?? null, targetMsPerJob: optimizationTargetMs(selected[0]),
        }
        : { targetMsPerJob: TARGET_MS_PER_JOB, singleJobTargetMs: SINGLE_JOB_TARGET_MS,
          historicalComparisonRule: "historical-best-vs-nine-round-average-and-range" }),
    },
    gameData,
    runtime,
    dataSnapshot,
    repository,
    strategySources,
    inputIntegrityBaseline,
    unmatchedSoloObjectiveScoreThresholds: selected.flatMap((caseItem) =>
      caseItem.jobs.filter((job) => caseItem.jobs.length > 1 && !caseItem.soloObjectiveScoreThresholds?.[job])
        .map((job) => ({ caseId: caseItem.id, job, reason: "没有相同输入条件的保存 Node 记录，不推测下限。" }))),
    cases: [],
    passed: false,
  };
  await writeFileJson(path.join(run.path, "suite.json"), suite);

  for (const [index, caseItem] of selected.entries()) {
    if (interruptedSignal !== null) break;
    console.log(`[${index + 1}/${selected.length}] ${caseItem.id} 开始`);
    const effectiveStrategies = { ...searchStrategies, ...caseItem.requiredStrategies };
    try {
      const record = await runChild(caseItem, run.path, options.timeoutMs, inputIntegrityBaseline,
        effectiveStrategies, referenceObjectives.get(caseItem.id));
      suite.cases.push(record);
      console.log(formatCaseProgress(record, index, selected.length));
    } catch (error) {
      const targetMs = optimizationTargetMs(caseItem);
      const optimizationTarget = evaluateOptimizationTarget(null, targetMs);
      const historicalComparison = compareHistoricalTiming({
        actualMs: null,
        historicalBestMs: caseItem.historyMs,
        nineRoundMinMs: caseItem.nineRound?.minMs,
        nineRoundAverageMs: caseItem.nineRound?.averageMs,
        nineRoundMaxMs: caseItem.nineRound?.maxMs,
      });
      const failed = {
        id: caseItem.id,
        title: caseItem.title,
        scenario: {
          id: caseItem.id,
          title: caseItem.title,
          jobs: caseItem.jobs,
          itemLevelRange: [caseItem.minItemLevel, caseItem.maxItemLevel],
          ...(caseItem.singleConfig && { singleConfig: caseItem.singleConfig }),
          ...(caseItem.variablePressure && {
            variablePressure: true,
            inputSha256: variablePressureInputSha256(caseItem.singleConfig, gameData.sha256),
            expected: referenceObjectives.get(caseItem.id) ?? { exactObjective: null },
          }),
          ...(caseItem.pressureFoodIds && { pressureFoodIds: caseItem.pressureFoodIds }),
          ...(caseItem.syncLevel === undefined ? {} : { syncLevel: caseItem.syncLevel }),
          objective: caseItem.objective,
          commonSlots: caseItem.commonSlots,
          foodStrategy: caseItem.foodStrategy,
          jobConstraints: caseItem.jobConstraints ?? {},
          requiredStrategies: caseItem.requiredStrategies ?? {},
          execution: { strategies: effectiveStrategies },
          searchDefaults: { maximizeTenacity: false, excludedSources: [], forcedGear: {}, foodId: 0 },
        },
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        measuredSearchMs: null,
        optimizationTarget,
        optimizationTargetMs: targetMs,
        optimizationTargetMet: false,
        optimizationTargetGapMs: null,
        historicalComparison,
        historicalFastestMs: caseItem.historyMs ?? null,
        historyLabel: caseItem.historyLabel,
        historySource: caseItem.historySource,
        resultPassed: false,
        strategy: describeStrategy(caseItem, undefined),
        checks: [{ name: "case-execution", passed: false, error: error instanceof Error ? error.stack ?? error.message : String(error) }],
        passed: false,
      };
      suite.cases.push(failed);
      const failedDir = path.join(run.path, "cases", caseItem.id);
      await mkdir(failedDir, { recursive: true });
      await writeFileJson(path.join(failedDir, "config.json"), caseItem.variablePressure
        ? failed.scenario : { ...caseItem, execution: failed.scenario.execution });
      await writeFileJson(path.join(failedDir, "result.json"), { ...failed, output: null });
      for (const logName of ["stdout.log", "stderr.log"]) {
        try { await writeFile(path.join(failedDir, logName), "", { flag: "wx" }); }
        catch (logError) { if (logError?.code !== "EEXIST") throw logError; }
      }
      console.error(`[${index + 1}/${selected.length}] ${caseItem.id} 执行失败：${failed.checks[0].error}`);
    }
    suite.outcomes = summarizeOutcomes(suite.cases);
    suite.passed = suite.cases.every((item) => item.passed) && suite.cases.length === selected.length;
    suite.finishedAt = new Date().toISOString();
    await writeFileJson(path.join(run.path, "suite.json"), suite);
    await writeFile(path.join(run.path, "suite.md"), renderMarkdown(suite), "utf8");
  }
  suite.outcomes = summarizeOutcomes(suite.cases);
  suite.passed = suite.cases.every((item) => item.passed) && suite.cases.length === selected.length;
  suite.interrupted = interruptedSignal !== null;
  suite.interruptionSignal = interruptedSignal;
  suite.finishedAt = new Date().toISOString();
  await writeFileJson(path.join(run.path, "suite.json"), suite);
  await writeFile(path.join(run.path, "suite.md"), renderMarkdown(suite), "utf8");
  const outcomes = summarizeOutcomes(suite.cases);
  const history = outcomes.historicalComparison;
  const historySummary = pressure ? ""
    : `，历史 优化${history.optimized}/提示${history["optimized-with-warning"]}/无影响${history["no-impact"]}/劣化${history.regression}/无法比较${history.unavailable}`;
  console.log(`验收${suite.passed ? "通过" : "未通过"}：完整结果通过 ${outcomes.resultPassed}/${outcomes.cases}，时限达标 ${outcomes.optimizationTarget.met}/${outcomes.cases}${historySummary}；记录 ${suite.runDirectory}`);
  if (!suite.passed) process.exitCode = 1;
}

main().catch((error) => {
  console.error(`搜索性能验收脚本失败：${error instanceof Error ? error.stack ?? error.message : String(error)}`);
  process.exitCode = 1;
});
