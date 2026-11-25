import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { VARIABLE_PRESSURE_CASES } from "./variable-pressure-cases.mjs";
import BASELINE from "./variable-pressure-baseline.json" with { type: "json" };
import FIXED_BASELINE from "./single-pressure-baseline.json" with { type: "json" };

const repository = new URL("../../../", import.meta.url);
const runner = fileURLToPath(new URL("./run-acceptance.mjs", import.meta.url));
const singleRunner = fileURLToPath(new URL("./run-single.mjs", import.meta.url));
const testRunsRoot = (process.env.FFXIV_ACCEPTANCE_TEST_ROOT ?? ".tmp/search-acceptance-tests").replaceAll("\\", "/");
const isolatedRunsPreload = `
  import path from "node:path";
  const join = path.join;
  path.join = (...parts) => {
    const joined = join(...parts);
    return joined === join(process.cwd(), ".tmp", "variable-pressure-bench", "runs")
      ? join(process.cwd(), process.env.FFXIV_ACCEPTANCE_TEST_ROOT ?? ".tmp/search-acceptance-tests", "variable-runs") : joined;
  };
`;
const bytes = await readFile(new URL("src/data/generated-data.bin", repository));
const sha256 = (input) => createHash("sha256").update(input).digest("hex");
globalThis.__FFXIV_GENERATED_DATA_BINARY__ = new Uint8Array(bytes);
const [{ checkSinglePressureResult, checkVariablePressureResult, assertPressureConfig },
  { calculateFixedGearset }, { calculationJobLevelFor, gearOptionsFor, slotsForJob }, { makeGearCandidates }] = await Promise.all([
  import("./single-pressure-result.mjs"),
  import("../../../src/domain/fixed-gearset.ts"),
  import("../../../src/domain/gear-options.ts"),
  import("../../../src/domain/optimizer/candidates/gear-candidates.ts"),
]);

const configFor = (id) => VARIABLE_PRESSURE_CASES.find((item) => item.id === id).singleConfig;

test("the variable matrix lists 40 real configurations at a 60-second target", () => {
  const list = (...args) => execFileSync(process.execPath, [runner, "--variable-pressure", "--list", ...args], {
    encoding: "utf8",
  }).trim().split(/\r?\n/);
  const lines = list();
  const ids = lines.map((line) => line.split(" | ")[0]);
  assert.equal(ids.length, 40);
  assert.equal(new Set(ids).size, ids.length);
  assert.deepEqual(ids, VARIABLE_PRESSURE_CASES.map(({ id }) => id));
  assert.ok(lines.every((line) => line.endsWith(" | target=60000ms")));
  for (const { singleConfig, jobs } of VARIABLE_PRESSURE_CASES) {
    assert.deepEqual(jobs, [singleConfig.jobId]);
    assertPressureConfig(singleConfig, true);
    assert.ok(slotsForJob(singleConfig.jobId).every((slot) => gearOptionsFor(singleConfig, slot).length > 0));
    assert.throws(() => assertPressureConfig(singleConfig), /需要一个 GCD 档位/);
  }
  assert.match(list("--case", "pld-pair-dps")[0], /GCD=2\.47,2\.50/);
  assert.match(list("--case", "war-free-max")[0], /GCD=不限.*最高坚韧/);
  assert.match(list("--case", "blm80-relic")[0], /jobLevel80.*33471/);
  assert.match(list("--case", "pld595-disjoint-ten")[0], /515-795 sync595.*GCD=2\.43,2\.48 \| 坚韧≥1580/);
  assert.match(list("--case", "pld585-disjoint-ten-control")[0], /505-795 sync585.*GCD=2\.42,2\.48 \| 坚韧≥1490/);
  assert.match(list("--case", "pld645-disjoint-ten")[0], /570-775 sync645.*damage \| GCD=2\.40,2\.47 \| 坚韧≥1780/);
  assert.match(list("--case", "drk555-disjoint-ten-control")[0], /480-795 sync555.*dps \| GCD=2\.43,2\.49 \| 坚韧≥1320/);
  assert.match(list("--case", "gnb710-raw-speed-window")[0], /595-795 sync710.*damage \| GCD=不限 \| 速度=790–1150 \| 坚韧≥2020/);
  assert.match(lines[ids.indexOf("war-i765-speed-ten2750")], /715-795 sync765.*dps \| GCD=不限 \| 速度=528–1049 \| 坚韧≥2750/);
  assert.match(lines[ids.indexOf("pld-i345-multi-p15")], /320-795 sync345.*dps \| GCD=2\.42,2\.44,2\.46,2\.48 \| 减伤≥15%/);
  assert.match(lines[ids.indexOf("drk-i790-any-ten2900")], /760-790 sync790.*dps \| GCD=不限 \| 坚韧≥2900/);
  assert.match(lines[ids.indexOf("brd-i795-speed")], /765-795 sync795.*dps \| GCD=不限 \| 速度=1982–2067/);
  assert.match(lines[ids.indexOf("gnb705-window")], /590-795 sync705.*damage \| GCD=不限 \| 速度=820–1120 \| 坚韧≥1940/);
  assert.match(lines[ids.indexOf("drk-615-window-ten1590")], /535-785 sync615.*dps \| GCD=不限 \| 速度=640–1070 \| 坚韧≥1590/);
  assert.match(lines[ids.indexOf("pld-i345-speed550-980-ten715")], /90-795 sync345.*dps \| GCD=不限 \| 速度=550–980 \| 坚韧≥715/);
  assert.match(lines[ids.indexOf("pld-i535-any-ten1480-relics")], /90-535 sync535.*dps \| GCD=不限.*坚韧≥1480/);
  assert.deepEqual(configFor("pld-i535-any-ten1480-relics").forcedGear, { weapon: 33462, offhand: 33479 });
  assert.match(lines[ids.indexOf("drk-i795-speed3265-3274-ten2550")], /90-795 sync795.*damage \| GCD=不限 \| 速度=3265–3274 \| 坚韧≥2550/);
  assert.match(lines[ids.indexOf("gnb-i795-speed3349-3368-ten2850")], /90-795 sync795.*dps \| GCD=不限 \| 速度=3349–3368 \| 坚韧≥2850/);
  assert.equal(configFor("gnb-i795-speed3349-3368-ten2850").clanIndex, 11);
  assert.match(lines[ids.indexOf("drk-i790-speed3171-3187-ten2510")], /90-795 sync790.*dps \| GCD=不限 \| 速度=3171–3187 \| 坚韧≥2510/);
  assert.match(lines[ids.indexOf("war-i785-speed2916-2928-ten2580")], /100-795 sync785.*dps \| GCD=不限 \| 速度=2916–2928 \| 坚韧≥2580/);
  assert.match(lines[ids.indexOf("war-unsynced-speed1848-1902-max-tenacity")], /90-795.*damage \| GCD=不限 \| 速度=1848–1902 \| 最高坚韧/);
  assert.match(lines[ids.indexOf("gnb-lv90-gcd236-241-246-max-tenacity")], /320-795 jobLevel90.*dps \| GCD=2\.36,2\.41,2\.46 \| 最高坚韧/);
  assert.match(lines[ids.indexOf("drk-i795-gcd216-218-ten2550")], /90-795 sync795.*dps \| GCD=2\.16,2\.18 \| 坚韧≥2550/);
  assert.match(lines[ids.indexOf("pld-i535-speed1950-1980-max-tenacity-relics")], /90-535 sync535.*damage \| GCD=不限 \| 速度=1950–1980 \| 最高坚韧/);
  assert.deepEqual(configFor("pld-i535-speed1950-1980-max-tenacity-relics").forcedGear, { weapon: 33462, offhand: 33479 });
  assert.match(lines[ids.indexOf("gnb-i795-speed3265-3349-max-tenacity")], /90-795 sync795.*damage \| GCD=不限 \| 速度=3265–3349 \| 最高坚韧/);
  assert.match(lines[ids.indexOf("blu-lv80-sps1633-1641")], /90-795 jobLevel80.*damage \| GCD=不限 \| 速度=1633–1641/);
  assert.match(lines[ids.indexOf("war-i375-six-gcd-ten860-no-pewter")],
    /WAR \| 90-795 sync375.*dps \| GCD=2\.27,2\.32,2\.38,2\.42,2\.48,2\.50 \| 坚韧≥860 \| 排除装备=34300/);
  assert.match(lines[ids.indexOf("gnb-i480-speed550-980-ten1270")],
    /GNB \| 90-795 sync480.*dps \| GCD=不限 \| 速度=550–980 \| 坚韧≥1270/);
  assert.match(lines[ids.indexOf("pld-i535-speed550-980-ten1480")],
    /PLD \| 90-795 sync535.*dps \| GCD=不限 \| 速度=550–980 \| 坚韧≥1480/);
  assert.deepEqual(list("--job-count", "1", "--strategy", "speed-constrained").map((line) => line.split(" | ")[0]),
    ["rdm665-speed-window", "pld550-ten-speed", "gnb710-raw-speed-window", "war-i765-speed-ten2750", "brd-i795-speed",
      "gnb705-window", "drk-615-window-ten1590", "pld-i345-speed550-980-ten715", "drk-i795-speed3265-3274-ten2550",
      "gnb-i795-speed3349-3368-ten2850", "drk-i790-speed3171-3187-ten2510", "war-i785-speed2916-2928-ten2580",
      "war-unsynced-speed1848-1902-max-tenacity", "pld-i535-speed1950-1980-max-tenacity-relics", "gnb-i795-speed3265-3349-max-tenacity",
      "blu-lv80-sps1633-1641", "gnb-i480-speed550-980-ten1270", "pld-i535-speed550-980-ten1480"]);
  for (const flag of ["--single-pressure", "--archive-pressure"]) {
    const child = spawnSync(process.execPath, [runner, "--variable-pressure", flag, "--list"], { encoding: "utf8" });
    assert.equal(child.status, 1);
    assert.match(child.stderr, /请单独选择/);
  }
});

test("the six-tier Warrior case excludes the Pewter Ring of Fending from both candidate slots", () => {
  const config = configFor("war-i375-six-gcd-ten860-no-pewter");
  const [excludedId] = config.excludedGearIds;
  const unrestricted = { ...config, excludedGearIds: [] };
  for (const slot of ["ring", "ring2"]) {
    const candidates = gearOptionsFor(unrestricted, slot);
    assert.equal(candidates.find(({ id }) => id === excludedId)?.name, "白镴御敌指环");
    assert.deepEqual(gearOptionsFor(config, slot), candidates.filter(({ id }) => id !== excludedId));
  }
});

test("raw speed windows use the UI objective for their exact reachable GCD tiers", async () => {
  const [{ findFeasibleGcdsLocally }, { deriveJobObjective }] = await Promise.all([
    import("../../../src/domain/optimizer/gcd-search.ts"), import("../../../src/ui/features/job-condition/compiler.ts"),
  ]);
  assert.equal(configFor("drk-i795-speed3265-3274-ten2550").clanIndex, 9);
  const speedWindowTiers = [2.45, 2.44, 2.43, 2.42, 2.41, 2.40, 2.39, 2.38, 2.37, 2.36, 2.35];
  for (const [id, tiers, objective] of [
    ["drk-i795-speed3265-3274-ten2550", [2.16], "damage"],
    ["blu-lv80-sps1633-1641", [2.18], "damage"],
    ["gnb-i480-speed550-980-ten1270", speedWindowTiers, "dps"],
    ["pld-i535-speed550-980-ten1480", speedWindowTiers, "dps"],
  ]) {
    const config = configFor(id);
    assert.equal(config.gcdChoices, undefined);
    const feasibleGcds = findFeasibleGcdsLocally(config);
    assert.deepEqual(feasibleGcds, tiers);
    assert.equal(config.objective, deriveJobObjective({ mode: "speed", min: config.speedMin, max: config.speedMax }, feasibleGcds));
    assert.equal(config.objective, objective);
    assertPressureConfig(config, true);
  }
});

test("the variable child rejects a fixed tier, the archived food pool and invalid domain constraints before search", () => {
  const config = configFor("pld-pair-dps");
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("DATA_TEST_")));
  for (const [input, otherEnv, message] of [
    [{ ...config, gcdChoices: [2.47] }, {}, /至少两个 GCD 档位或省略档位列表/],
    [{ ...config, speedMin: 900 }, {}, /GCD 档位与战斗速度范围只能选择一种/],
    [config, { DATA_TEST_SINGLE_PRESSURE_FOOD_IDS: "[49240]" }, /归档食物候选/],
    [config, { DATA_TEST_SINGLE_PRESSURE_CONFIG: JSON.stringify(config) }, /只可提供一种/],
  ]) {
    const child = spawnSync(process.execPath, [singleRunner], {
      encoding: "utf8", timeout: 15_000,
      env: { ...env, FFXIV_SEARCH_STRATEGIES: "{}", DATA_TEST_VARIABLE_PRESSURE_CONFIG: JSON.stringify(input), ...otherEnv },
    });
    assert.equal(child.status, 1);
    assert.match(child.stderr, message);
    assert.equal(child.stdout, "");
  }
});

function recalculate(config, equipment, oneSkillSpeedMeld = false) {
  const gears = Object.entries(equipment).map(([slot, id]) => {
    const forced = config.forcedGear?.[slot];
    if (forced?.customStats) return { id, materias: [], customStats: forced.customStats };
    const item = gearOptionsFor(config, slot).find((candidate) => candidate.id === id);
    assert.ok(item, `${config.jobId}/${slot}/${id}`);
    const selected = makeGearCandidates(item, slot, config, new Map()).find(({ gear }) =>
      gear.melds.filter(({ stat }) => stat === "SKS").length === Number(oneSkillSpeedMeld && slot === "weapon"));
    assert.ok(selected, `${config.jobId}/${slot}/${id}`);
    return { id, materias: [...selected.gear.melds].sort((left, right) => right.grade - left.grade)
      .map(({ stat, grade }) => [stat, grade]) };
  });
  const fixed = calculateFixedGearset({
    jobId: config.jobId, jobLevel: calculationJobLevelFor(config), sync: config.sync, gears, foodId: config.foodId,
  });
  return { ...fixed, gcdTier: fixed.effects.gcd, score: config.objective === "dps" ? fixed.damagePerSecond : fixed.damagePerPotency };
}

test("a physical loadout must belong to the exact tier set, respect effective skill speed and attain maximum tenacity", () => {
  const { gcdChoices, ...unrestricted } = configFor("pld-pair-dps");
  const config = { ...unrestricted, foodId: 49240 };
  const result = recalculate(config, {
    weapon: 52299, offhand: 49679, head: 49680, body: 49604, hands: 49682, legs: 49683, feet: 49607,
    earrings: 49715, necklace: 49643, bracelet: 49648, ring: 49653, ring2: 49730,
  }, true);
  assert.ok(gcdChoices[0] < result.gcdTier && result.gcdTier < gcdChoices[1]);
  assert.throws(() => checkVariablePressureResult({ ...config, gcdChoices }, result), /GCD 不满足指定档位/);
  const exact = checkVariablePressureResult({ ...config, gcdChoices: [2.47, result.gcdTier] }, result);
  assert.equal(exact.exactObjective.denominator, String(Math.round(result.gcdTier * 100)));
  assert.deepEqual(checkVariablePressureResult(config, result), exact);
  assert.throws(() => checkSinglePressureResult(config, result), /需要一个 GCD 档位/);

  const tenacity = result.stats.TEN;
  const speed = result.stats.SKS;
  const constrained = { ...config, maximizeTenacity: true, speedMin: speed, speedMax: speed };
  assert.throws(() => checkVariablePressureResult(constrained, result), /最高坚韧结果缺少原始整数值/);
  const proven = { ...result, maximumTenacity: tenacity };
  assert.equal(checkVariablePressureResult(constrained, proven).maximumTenacity, tenacity);
  assert.throws(() => checkVariablePressureResult(constrained, { ...proven, maximumTenacity: tenacity + 1 }), /坚韧未达到/);
  assert.throws(() => checkVariablePressureResult({ ...constrained, speedMin: 0, speedMax: speed - 1 }, proven), /SKS.*速度上限/);
});

test("a caster speed window uses the spell-speed panel value from its actual loadout", () => {
  const config = { ...configFor("rdm665-speed-window"), foodId: 49240,
    forcedGear: { weapon: { id: 40946, customStats: { CRT: 306, DET: 306, SPS: 72 } } } };
  const result = recalculate(config, {
    weapon: 40946, head: 40140, body: 40141, hands: 40217, legs: 40218, feet: 40144,
    earrings: 40224, necklace: 40154, bracelet: 40234, ring: 40164, ring2: 40239,
  });
  const speed = result.stats.SPS;
  assert.ok(Number.isSafeInteger(speed) && speed > 0);
  checkVariablePressureResult({ ...config, speedMin: speed, speedMax: speed }, result);
  assert.throws(() => checkVariablePressureResult({ ...config, speedMin: speed + 1, speedMax: speed + 1 }, result), /SPS.*速度下限/);
  assert.throws(() => checkVariablePressureResult({ ...config, speedMin: 0, speedMax: speed - 1 }, result), /SPS.*速度上限/);
});

function assertFixedTierMaximum(record, candidates) {
  const { exactObjective, config: { gcdChoices }, source: { winningGcd } } = record;
  assert.deepEqual(candidates.map(({ gcd }) => gcd), gcdChoices);
  const gap = ({ numerator, denominator }) => BigInt(exactObjective.numerator) * BigInt(denominator) -
    BigInt(numerator) * BigInt(exactObjective.denominator);
  assert.ok(candidates.every(({ exactObjective: fixed }) => gap(fixed) >= 0n));
  assert.equal(gap(candidates.find(({ gcd }) => gcd === winningGcd).exactObjective), 0n);
}

test("frozen baselines bind exact inputs and two-tier objectives are the exact maxima across their fixed tiers", () => {
  assert.equal(BASELINE.dataSha256, sha256(bytes));
  assert.equal(BASELINE.dataSha256, FIXED_BASELINE.dataSha256);
  assert.deepEqual(Object.keys(BASELINE.cases).sort(), VARIABLE_PRESSURE_CASES.map(({ id }) => id).sort());
  for (const [id, record] of Object.entries(BASELINE.cases)) {
    assert.deepEqual(record.config, configFor(id));
    assert.match(record.exactObjective.numerator, /^[1-9][0-9]*$/);
    assert.match(record.exactObjective.denominator, /^[1-9][0-9]*$/);
    if (record.config.maximizeTenacity) assert.ok(Number.isSafeInteger(record.maximumTenacity) && record.maximumTenacity > 0);
  }
  for (const id of ["pld-pair-dps", "pld-pair-damage"]) {
    const record = BASELINE.cases[id];
    const { config: { gcdChoices, objective, ...shared }, source } = record;
    const candidates = source.caseIds.map((fixedId) => {
      const { config: { gcdChoices: [gcd], objective: fixedObjective, ...fixedShared }, exactObjective: fixedExact } =
        FIXED_BASELINE.cases[fixedId];
      assert.deepEqual(fixedShared, shared);
      assert.equal(fixedExact.denominator, fixedObjective === "dps" ? String(Math.round(gcd * 100)) : "1");
      return { gcd, exactObjective: {
        numerator: fixedExact.numerator, denominator: objective === "dps" ? String(Math.round(gcd * 100)) : "1",
      } };
    });
    assertFixedTierMaximum(record, candidates);
  }

  for (const id of ["pld595-disjoint-ten", "pld585-disjoint-ten-control", "pld645-disjoint-ten", "drk555-disjoint-ten-control"]) {
    const record = BASELINE.cases[id];
    const { source } = record;
    assert.equal(source.method, "exact-max-over-fixed-gcd-optima");
    for (const tier of source.fixedGcdOptima) {
      const { gcd, exactObjective } = tier;
      assert.match(tier.record ?? source.record, /^\.tmp\//);
      assert.match(tier.recordSha256 ?? source.recordSha256, /^[a-f0-9]{64}$/);
      assert.match(tier.resultSha256 ?? tier.witnessLogSha256, /^[a-f0-9]{64}$/);
      assert.match(exactObjective.numerator, /^[1-9][0-9]*$/);
      assert.equal(exactObjective.denominator, record.config.objective === "dps" ? String(Math.round(gcd * 100)) : "1");
    }
    assertFixedTierMaximum(record, source.fixedGcdOptima);
  }
});

test("variable reports bind the same-input suite reference and preserve a preflight failure", async () => {
  const preload = `
    ${isolatedRunsPreload}
    import fs from "node:fs/promises";
    import { syncBuiltinESMExports } from "node:module";
    const readFile = fs.readFile;
    let dataReads = 0;
    fs.readFile = async (source, ...options) => {
      const contents = await readFile(source, ...options);
      return typeof source === "string" && source.endsWith("generated-data.bin") && ++dataReads > 1
        ? Buffer.concat([contents, Buffer.from([0])]) : contents;
    };
    syncBuiltinESMExports();
  `;
  const id = "pld-pair-dps";
  const { config, exactObjective } = BASELINE.cases[id];
  const sortedConfig = Object.fromEntries(Object.keys(config).sort().map((key) => [key, config[key]]));
  const inputSha256 = sha256(JSON.stringify({ config: sortedConfig, dataSha256: BASELINE.dataSha256 }));
  const reference = {
    options: { variablePressure: true }, gameData: { sha256: BASELINE.dataSha256 },
    cases: [{ id, scenario: { singleConfig: config, inputSha256 }, exactObjective, resultPassed: true }],
  };
  await mkdir(new URL(`${testRunsRoot}/`, repository), { recursive: true });
  const dir = await mkdtemp(fileURLToPath(new URL(`${testRunsRoot}/test-reference-`, repository)));
  const referencePath = `${dir}/suite.json`;
  const run = () => spawnSync(process.execPath, [
    `--import=data:text/javascript,${encodeURIComponent(preload)}`,
    runner, "--variable-pressure", "--case", id, "--reference", referencePath, "--timeout-ms", "210000",
  ], { encoding: "utf8", timeout: 20_000 });
  const json = JSON.stringify(reference);
  await writeFile(referencePath, json);
  const child = run();
  assert.equal(child.status, 1, child.stderr);
  const location = child.stdout.match(/搜索性能验收记录：([^\r\n]+)/)?.[1];
  assert.ok(location.startsWith(`${testRunsRoot}/variable-runs/`), location);
  const readReport = (name) => readFile(new URL(`${location}/${name}`, repository), "utf8");
  const suite = JSON.parse(await readReport("suite.json"));
  const [record] = suite.cases;
  assert.equal(suite.options.variablePressure, true);
  assert.equal(suite.options.targetMsPerJob, 60_000);
  assert.equal(suite.passed, false);
  assert.equal(record.childStarted, false);
  assert.equal(record.resultPassed, false);
  assert.equal(record.scenario.optimizationTargetMs, 60_000);
  assert.deepEqual(record.optimizationTarget, {
    status: "incomplete", label: "未完成", met: false, actualMs: null, targetMs: 60_000, gapMs: null,
  });
  assert.equal(record.scenario.inputSha256, inputSha256);
  assert.deepEqual(record.scenario.expected, { exactObjective, source: { record: referencePath, sha256: sha256(json) } });
  assert.equal(record.execution.parentWatchdogTimeoutMs, 210_000);
  assert.equal(record.execution.runnerSearchTimeoutMs, null);
  assert.equal(record.runtimeInputIntegrity.status, "skipped-preflight-mismatch");
  for (const name of ["variable-pressure-baseline.json", "variable-pressure-cases.mjs"]) {
    const source = suite.strategySources.find(({ path }) => path.endsWith(`/${name}`));
    assert.equal(source.sha256, sha256(await readReport(source.snapshot)));
  }
  assert.match(await readReport("suite.md"), /60 秒目标达标 0\/1/);
  assert.ok((await readReport("suite.md")).includes(`| ${id} | 未完成 | 未完成 | 无结果 | 未完成 | 未比较 |`));

  reference.cases[0].scenario.inputSha256 = "0".repeat(64);
  await writeFile(referencePath, JSON.stringify(reference));
  assert.match(run().stderr, /参考场景输入指纹不同/);
});

test("a missing exact reference prevents variable acceptance before search", () => {
  const preload = `
    ${isolatedRunsPreload}
    import fs from "node:fs/promises";
    import { syncBuiltinESMExports } from "node:module";
    const readFile = fs.readFile;
    fs.readFile = async (source, ...options) => {
      const contents = await readFile(source, ...options);
      if (typeof source === "string" && source.includes("strategy-snapshot") && source.endsWith("variable-pressure-baseline.json")) {
        return JSON.stringify({ ...JSON.parse(contents), cases: {} });
      }
      return contents;
    };
    syncBuiltinESMExports();
  `;
  const child = spawnSync(process.execPath, [
    `--import=data:text/javascript,${encodeURIComponent(preload)}`, runner, "--variable-pressure", "--case", "pld-pair-dps",
  ], { encoding: "utf8", timeout: 20_000 });
  assert.equal(child.status, 1, child.stderr);
  assert.match(child.stderr, /场景缺少同条件精确目标参考：pld-pair-dps/);
});
