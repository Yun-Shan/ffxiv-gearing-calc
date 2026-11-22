import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { SINGLE_PRESSURE_CASES } from "./single-pressure-cases.mjs";
import SINGLE_PRESSURE_BASELINE from "./single-pressure-baseline.json" with { type: "json" };
import ACCEPTANCE_BASELINE from "./acceptance-baseline.json" with { type: "json" };

const runner = fileURLToPath(new URL("./run-acceptance.mjs", import.meta.url));
const testRunsRoot = (process.env.FFXIV_ACCEPTANCE_TEST_ROOT ?? ".tmp/search-acceptance-tests").replaceAll("\\", "/");

test("the pressure matrix lists exactly the fixed-GCD single-job inputs at a 60-second target", () => {
  const lines = execFileSync(process.execPath, [runner, "--single-pressure", "--list"], { encoding: "utf8" })
    .trim().split(/\r?\n/);
  const ids = lines.map((line) => line.split(" | ")[0]);
  assert.equal(new Set(ids).size, ids.length);
  assert.deepEqual(ids, SINGLE_PRESSURE_CASES.map(({ id }) => id));
  assert.ok(ids.includes("pld-585-505-795-242-ten1490"), "the i585 fixed-GCD regression must be present");
  assert.ok(ids.includes("drk-555-480-795-243-ten1320"), "the i555 fixed-GCD regression must be present");
  assert.ok(ids.includes("pld-645-570-775-247-ten1780"), "the i645 fixed-GCD regression must be present");
  assert.match(lines[ids.indexOf("pld-i795-fixed-ten2800")], /90-795 sync795.*damage \| GCD=2\.43/);
  assert.match(lines[ids.indexOf("pld-i535-auto-relic-fixed-p15")], /90-795 sync535.*damage \| GCD=2\.47/);
  for (const [id, sync, gcd, minTenacity, clanIndex] of [
    ["drk-i795-gcd217-ten2550-hellsguard", 795, 2.17, 2550, 9],
    ["drk-i785-gcd219-ten2450", 785, 2.19, 2450, 3],
    ["gnb-i795-gcd223-ten2550", 795, 2.23, 2550, 11],
  ]) {
    const index = ids.indexOf(id);
    assert.ok(index >= 0, id);
    assert.ok(lines[index].includes(` | 90-795 sync${sync} |`), lines[index]);
    assert.ok(lines[index].includes(` | damage | GCD=${gcd.toFixed(2)} |`), lines[index]);
    assert.equal(SINGLE_PRESSURE_CASES[index].singleConfig.minTenacity, minTenacity);
    assert.equal(SINGLE_PRESSURE_CASES[index].singleConfig.clanIndex, clanIndex);
  }
  const tenacity = SINGLE_PRESSURE_CASES[ids.indexOf("pld-i795-fixed-ten2800")].singleConfig;
  const relic = SINGLE_PRESSURE_CASES[ids.indexOf("pld-i535-auto-relic-fixed-p15")].singleConfig;
  assert.equal(tenacity.minTenacity, 2800);
  assert.equal(relic.toughnessMinPercent, 15);
  assert.deepEqual(relic.forcedGear, { weapon: 33462 });
  for (const [index, { singleConfig, jobs }] of SINGLE_PRESSURE_CASES.entries()) {
    assert.deepEqual(jobs, [singleConfig.jobId]);
    assert.equal(singleConfig.gcdChoices.length, 1);
    assert.ok(singleConfig.gcdChoices[0] > 0);
    assert.equal(singleConfig.speedMin, undefined);
    assert.equal(singleConfig.speedMax, undefined);
    assert.ok(lines[index].includes(` | GCD=${singleConfig.gcdChoices[0].toFixed(2)} |`));
    assert.ok(lines[index].endsWith(" | target=60000ms"));
  }
});

test("ordinary single-job cases keep their IDs and use the 60-second target", () => {
  const lines = execFileSync(process.execPath, [runner, "--job-count", "1", "--list"], { encoding: "utf8" })
    .trim().split(/\r?\n/);
  assert.deepEqual(lines.map((line) => line.split(" | ")[0]), [
    "single-blm-sync735-730-795-damage", "single-brd-unsynced-770-795-dps", "custom-b",
  ]);
  assert.ok(lines.every((line) => line.endsWith(" | target=60000ms")));
});

test("usage and ordinary case listings distinguish single-job and joint targets", () => {
  const help = execFileSync(process.execPath, [runner, "--help"], { encoding: "utf8" });
  assert.match(help, /--variable-pressure[^\r\n]*目标 60 秒/);
  assert.match(help, /单职业 60 秒，联合搜索 30 秒 × 职业数/);
  assert.match(help, /--timeout-ms[^\r\n]*默认 300000/);
  const lines = execFileSync(process.execPath, [runner, "--list"], { encoding: "utf8" }).trim().split(/\r?\n/);
  const counts = new Set();
  for (const line of lines) {
    const [, jobNames] = line.split(" | ");
    const jobCount = jobNames.split("+").length;
    counts.add(jobCount);
    const target = jobCount === 1 ? 60_000 : jobCount * 30_000;
    assert.ok(line.endsWith(` | target=${target}ms`), line);
  }
  assert.deepEqual([...counts].sort(), [1, 2, 3, 4, 5]);
});

test("synthetic child results exercise target boundaries and independent historical checks", async () => {
  const preload = `
    import childProcess from "node:child_process";
    import { writeSync } from "node:fs";
    import { EventEmitter } from "node:events";
    import path from "node:path";
    import { syncBuiltinESMExports } from "node:module";
    const join = path.join;
    path.join = (...parts) => {
      const joined = join(...parts);
      return joined === join(process.cwd(), "docs", "search-optimization", "acceptance-runs")
        ? join(process.cwd(), process.env.FFXIV_ACCEPTANCE_TEST_ROOT ?? ".tmp/search-acceptance-tests", "synthetic-runs") : joined;
    };
    childProcess.spawn = (_command, _args, options) => {
      const elapsed = { BLM: 60000, BRD: 60001, "RDM,BLM": 60000, "WAR,DRK,GNB": 90001 }
        [options.env.DATA_TEST_SINGLE_JOB ?? options.env.DATA_TEST_JOBS];
      const jobs = Object.fromEntries(["RDM", "BLM", "WAR", "DRK", "GNB"].map((job) => [job, {
        soloOptimum: { objectiveScore: 1000000 }, joint: { objectiveScore: 1000000 },
      }]));
      const result = { proof: { complete: true }, scenario: {}, result: {
        damagePerPotency: 1000000, damagePerSecond: 1000000,
      }, statistics: { elapsedMs: elapsed }, jobs, normalizedJointValue: { numerator: "1000000", denominator: "1" } };
      writeSync(options.stdio[1], JSON.stringify(result) + "\\n");
      const child = new EventEmitter();
      child.kill = () => true;
      process.nextTick(() => child.emit("close", 0, null));
      return child;
    };
    syncBuiltinESMExports();
  `;
  const selected = ["single-blm-sync735-730-795-damage", "single-brd-unsynced-770-795-dps",
    "rdm-blm-780-795-shared-all-damage", "custom-c"];
  const child = spawnSync(process.execPath, [
    `--import=data:text/javascript,${encodeURIComponent(preload)}`, runner, "--case", selected.join(","),
  ], { encoding: "utf8", timeout: 30_000 });
  assert.equal(child.status, 1, child.stderr);
  const location = child.stdout.match(/搜索性能验收记录：([^\r\n]+)/)?.[1];
  assert.ok(location.startsWith(`${testRunsRoot}/synthetic-runs/`), location);
  const readReport = (name) => readFile(new URL(`../../../${location}/${name}`, import.meta.url), "utf8");
  const suite = JSON.parse(await readReport("suite.json"));
  assert.equal(suite.options.targetMsPerJob, 30_000);
  assert.equal(suite.options.singleJobTargetMs, 60_000);
  assert.equal(suite.options.timeoutMs, 300_000);
  assert.deepEqual(suite.outcomes.optimizationTarget, { met: 2, missed: 2, incomplete: 0 });
  const expected = [
    [60_000, 60_000, "met", 0], [60_001, 60_000, "missed", 1],
    [60_000, 60_000, "met", 0], [90_001, 90_000, "missed", 1],
  ];
  for (const [index, record] of suite.cases.entries()) {
    const [actual, target, status, gap] = expected[index];
    assert.equal(record.id, selected[index]);
    assert.equal(record.measuredSearchMs, actual);
    assert.equal(record.scenario.optimizationTargetMs, target);
    assert.equal(record.optimizationTargetMs, target);
    assert.equal(record.optimizationTarget.status, status);
    assert.equal(record.optimizationTargetMet, status === "met");
    assert.equal(record.optimizationTargetGapMs, gap);
    assert.equal(record.execution.parentWatchdogTimeoutMs, 300_000);
    assert.equal(record.resultPassed, true);
  }
  assert.equal(suite.cases[0].historicalComparison.status, "regression");
  assert.equal(suite.cases[0].optimizationTargetMet, true);
  assert.equal(suite.cases[0].passed, false);
  const report = await readReport("suite.md");
  assert.match(report, /单职业 60 秒，联合 30 秒 × 职业数；达标 2，超时 2，未完成 0/);
  assert.ok(report.includes(`| ${selected[0]} | 60.00s / 60.00s | 达标 | 劣化 | 合法 | 完整 |`));
  assert.ok(report.includes(`| ${selected[3]} | 90.00s / 90.00s | 超时 |`));
});

test("the single pressure entry rejects a request with more than one GCD tier", () => {
  const singleRunner = fileURLToPath(new URL("./run-single.mjs", import.meta.url));
  const config = { ...SINGLE_PRESSURE_CASES[0].singleConfig, gcdChoices: [2.47, 2.50] };
  const child = spawnSync(process.execPath, [singleRunner], {
    encoding: "utf8",
    env: { ...process.env, DATA_TEST_SINGLE_PRESSURE_CONFIG: JSON.stringify(config), FFXIV_SEARCH_STRATEGIES: "{}" },
  });
  assert.equal(child.status, 1);
  assert.match(child.stderr, /需要一个 GCD 档位/);
});

test("the checked-in reference binds complete objectives and raw tenacity to the selected inputs", () => {
  assert.match(SINGLE_PRESSURE_BASELINE.dataSha256, /^[a-f0-9]{64}$/);
  for (const { id, singleConfig } of SINGLE_PRESSURE_CASES) {
    const baseline = SINGLE_PRESSURE_BASELINE.cases[id];
    const exact = baseline?.exactObjective ?? ACCEPTANCE_BASELINE.cases[id]?.exact.single;
    assert.match(exact?.numerator, /^[1-9][0-9]*$/);
    assert.equal(Number(exact.denominator),
      singleConfig.objective === "dps" ? Math.round(singleConfig.gcdChoices[0] * 100) : 1);
    if (baseline) assert.deepEqual(baseline.config, singleConfig);
    if (singleConfig.maximizeTenacity) assert.ok(Number.isSafeInteger(baseline?.maximumTenacity));
  }
});

test("a food outside the automatic pool and a mismatched food variant fail auditing", async () => {
  globalThis.__FFXIV_GENERATED_DATA_BINARY__ = new Uint8Array(await readFile(
    new URL("../../../src/data/generated-data.bin", import.meta.url),
  ));
  const [{ foods }, { foodsFor }, { checkSinglePressureFood }] = await Promise.all([
    import("../../../src/domain/data.ts"),
    import("../../../src/domain/optimizer/candidates/foods.ts"),
    import("./single-pressure-result.mjs"),
  ]);
  const { singleConfig } = SINGLE_PRESSURE_CASES[0];
  const selectable = foodsFor(singleConfig);
  const excluded = foods.find(({ id }) => !selectable.some((candidate) => candidate.id === id));
  assert.ok(excluded);
  assert.throws(() => checkSinglePressureFood(singleConfig, excluded), /食物不在搜索候选中/);
  checkSinglePressureFood({ ...singleConfig, foodId: excluded.id }, excluded);
  const [food] = selectable;
  assert.ok(food);
  checkSinglePressureFood(singleConfig, food);
  assert.throws(() => checkSinglePressureFood(singleConfig, {
    ...food, stats: { ...food.stats, VIT: (food.stats.VIT ?? 0) + 1 },
  }), /食物不在搜索候选中/);
});

test("packing fewer melds cannot be hidden by changing returned equipment metadata", async () => {
  globalThis.__FFXIV_GENERATED_DATA_BINARY__ = new Uint8Array(await readFile(
    new URL("../../../src/data/generated-data.bin", import.meta.url),
  ));
  const [{ calculateFixedGearset }, { gearOptionsFor }, { makeGearCandidates }, { checkSinglePressureResult }] =
    await Promise.all([
      import("../../../src/domain/fixed-gearset.ts"),
      import("../../../src/domain/gear-options.ts"),
      import("../../../src/domain/optimizer/candidates/gear-candidates.ts"),
      import("./single-pressure-result.mjs"),
    ]);
  const config = {
    jobId: "BRD", minItemLevel: 500, maxItemLevel: 525, sync: { kind: "itemLevel", value: 525 },
    clanIndex: 0, gcdChoices: [2.50], maximizeTenacity: false, objective: "damage", foodId: 49240,
  };
  const equipment = { weapon: 33486, head: 32738, body: 32878, hands: 32740, legs: 32741, feet: 32742,
    earrings: 34137, necklace: 34142, bracelet: 31885, ring: 34152, ring2: 34152 };
  const gears = Object.entries(equipment).map(([slot, id]) => {
    const item = gearOptionsFor(config, slot).find((candidate) => candidate.id === id);
    assert.ok(item);
    const variant = makeGearCandidates(item, slot, config, new Map()).find(({ gear }) =>
      gear.melds.every(({ stat }) => stat !== "SKS"));
    assert.ok(variant);
    const materias = [...variant.gear.melds].sort((left, right) => right.grade - left.grade)
      .map(({ stat, grade }) => [stat, grade]);
    return { id, materias };
  });
  function calculate(gears) {
    const fixed = calculateFixedGearset({ jobId: config.jobId, jobLevel: 80, sync: config.sync,
      gears, foodId: config.foodId });
    return { ...fixed, score: fixed.damagePerPotency, gcdTier: fixed.effects.gcd };
  }
  const valid = calculate(gears);
  checkSinglePressureResult(config, valid);

  const ringIndex = Object.keys(equipment).indexOf("ring");
  assert.equal(gears[ringIndex].materias.length, 5);
  const forged = calculate(gears.with(ringIndex, { id: equipment.ring, materias: [] }));
  forged.gear = forged.gear.map((item) => item.slot === "ring"
    ? { ...item, materiaSlots: 0, materiaAdvanced: false }
    : item);
  assert.equal(forged.gcdTier, valid.gcdTier);
  assert.throws(() => checkSinglePressureResult(config, forged), /34152.*镶嵌/);

  const incorrectAttributes = { ...valid, gear: valid.gear.map((item) => item.slot === "ring"
    ? { ...item, finalStats: { ...item.finalStats, DET: (item.finalStats.DET ?? 0) + 1 } }
    : item) };
  assert.throws(() => checkSinglePressureResult(config, incorrectAttributes), /34152.*属性/);
});

test("a preflight data mismatch produces a failed JSON and Markdown report", async () => {
  const preload = `
    import fs from "node:fs/promises";
    import { syncBuiltinESMExports } from "node:module";
    const readFile = fs.readFile;
    let dataReads = 0;
    fs.readFile = async (source, ...options) => {
      const contents = await readFile(source, ...options);
      return typeof source === "string" && source.endsWith("generated-data.bin") && ++dataReads > 1
        ? Buffer.concat([contents, Buffer.from([0])])
        : contents;
    };
    syncBuiltinESMExports();
  `;
  const { id } = SINGLE_PRESSURE_CASES[0];
  const child = spawnSync(process.execPath, [
    `--import=data:text/javascript,${encodeURIComponent(preload)}`,
    runner, "--single-pressure", "--case", id,
  ], { encoding: "utf8", timeout: 20_000 });
  assert.equal(child.status, 1, child.stderr);
  const location = child.stdout.match(/搜索性能验收记录：([^\r\n]+)/)?.[1];
  assert.ok(location, child.stderr);
  const repository = new URL("../../../", import.meta.url);
  const suite = JSON.parse(await readFile(new URL(`${location}/suite.json`, repository), "utf8"));
  assert.equal(suite.passed, false);
  assert.equal(suite.cases[0].childStarted, false);
  assert.equal(suite.cases[0].runtimeInputIntegrity.status, "skipped-preflight-mismatch");
  const markdown = await readFile(new URL(`${location}/suite.md`, repository), "utf8");
  assert.ok(markdown.includes(`| ${id} | 未完成 | 未完成 | 无结果 | 未完成 | 无可比参考 |`));
});
