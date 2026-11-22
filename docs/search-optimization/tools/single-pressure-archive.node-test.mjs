import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ARCHIVED_SINGLE_PRESSURE_CASES } from "./single-pressure-archive.mjs";

const acceptance = fileURLToPath(new URL("./run-acceptance.mjs", import.meta.url));
const single = fileURLToPath(new URL("./run-single.mjs", import.meta.url));

test("the archive matrix has its own cases and binds each exact target to archival inputs", () => {
  const lines = execFileSync(process.execPath, [acceptance, "--archive-pressure", "--list"], { encoding: "utf8" })
    .trim().split(/\r?\n/);
  assert.deepEqual(lines.map((line) => line.split(" | ")[0]), ARCHIVED_SINGLE_PRESSURE_CASES.map(({ id }) => id));
  assert.ok(lines.every((line) => line.endsWith(" | target=60000ms")));
  for (const item of ARCHIVED_SINGLE_PRESSURE_CASES) {
    assert.equal(item.singleConfig.gcdChoices.length, 1);
    assert.equal(item.singleConfig.foodId, 0);
    assert.ok(item.pressureFoodIds.length > 1);
    assert.equal(new Set(item.pressureFoodIds).size, item.pressureFoodIds.length);
    assert.match(item.archiveExpectedObjective.numerator, /^[1-9][0-9]*$/);
    assert.match(item.archiveExpectedObjective.denominator, /^[1-9][0-9]*$/);
    for (const name of ["archiveSha256", "fixtureSha256", "dataSha256"])
      assert.match(item.baselineEvidence[name], /^[a-f0-9]{64}$/);
  }
});

function runWithFoodSubset(foodIds) {
  // An archived BRD loadout pins the equipment IDs and keeps this worker/proof test small.
  const config = {
    jobId: "BRD", minItemLevel: 500, maxItemLevel: 525, sync: { kind: "itemLevel", value: 525 },
    clanIndex: 0, gcdChoices: [2.50], maximizeTenacity: false, objective: "damage", foodId: 0,
    forcedGear: { weapon: 33486, head: 32738, body: 32878, hands: 32740, legs: 32741, feet: 32742,
      earrings: 34137, necklace: 34142, bracelet: 31885, ring: 34152, ring2: 34152 },
  };
  return spawnSync(process.execPath, [single], { encoding: "utf8", env: {
    ...process.env,
    DATA_TEST_SINGLE_PRESSURE_CONFIG: JSON.stringify(config),
    DATA_TEST_SINGLE_PRESSURE_FOOD_IDS: JSON.stringify(foodIds),
    DATA_TEST_SINGLE_TIMEOUT_MS: "5000",
  } });
}

test("the worker searches the restricted food pool and returns its exact IDs for result audit", () => {
  const foodIds = [49240];
  const { status, stdout, stderr } = runWithFoodSubset(foodIds);
  assert.equal(status, 0, stderr);
  const result = JSON.parse(stdout.match(/^搜索完成[^\r\n]*\r?\n({[\s\S]+})\s*$/m)?.[1]);
  assert.deepEqual(result.pressure.foodIds, foodIds);
  assert.equal(result.result.food.id, 49240);
  assert.equal(result.pressure.legal, true);
  assert.equal(result.proof.complete, true);
});

test("invalid or duplicate food restrictions fail before searching", () => {
  const missing = runWithFoodSubset([1]);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /归档食物不在自动候选中/);
  const repeated = runWithFoodSubset([49240, 49240]);
  assert.equal(repeated.status, 1);
  assert.match(repeated.stderr, /互不重复/);
});
