import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { SINGLE_PRESSURE_CASES } from "./single-pressure-cases.mjs";
import BASELINE from "./single-pressure-baseline.json" with { type: "json" };

const configFor = (id) => {
  const item = SINGLE_PRESSURE_CASES.find((entry) => entry.id === id);
  assert.ok(item, id);
  return item.singleConfig;
};

test("the controlled synchronization and equipment-range pairs change one input only", () => {
  const pairs = [
    ["war-sync345-melded-tenacity15", "war-sync345-wide-tenacity", "minItemLevel", 320, 350],
    ["archive-product-w15", "war-sync375-medium-tenacity", "maxItemLevel", 795, 415],
    ["war-sync375-medium-tenacity", "pld-sync375-medium-tenacity", "jobId", "WAR", "PLD"],
    ["pld-sync375-medium-tenacity", "pld-sync375-medium-tenacity-fixed-food", "foodId", 0, 49240],
    ["war-sync475-wide-integer-tenacity", "war-sync530-wide-integer-tenacity", "sync", 475, 530],
    ["archive-product-p15", "pld-sync635-wide-tenacity", "sync", 605, 635],
    ["archive-product-p15", "pld-sync660-wide-tenacity", "sync", 605, 660],
    ["war-sync765-wide-max-tenacity", "war-sync785-wide-max-tenacity", "sync", 765, 785],
  ];
  for (const [left, right, key, leftValue, rightValue] of pairs) {
    const { [key]: leftSetting, ...leftConfig } = configFor(left);
    const { [key]: rightSetting, ...rightConfig } = configFor(right);
    assert.deepEqual(leftConfig, rightConfig);
    const expected = (value) => key === "sync" ? { kind: "itemLevel", value } : value;
    assert.deepEqual(leftSetting, expected(leftValue));
    assert.deepEqual(rightSetting, expected(rightValue));
  }
});

test("the frozen automatic-food optimum is attained by the fixed-food counterpart", () => {
  const automatic = BASELINE.cases["pld-sync375-medium-tenacity"];
  const fixed = BASELINE.cases["pld-sync375-medium-tenacity-fixed-food"];
  assert.equal(fixed.config.foodId, 49240);
  assert.equal(BigInt(automatic.exactObjective.numerator) * BigInt(fixed.exactObjective.denominator),
    BigInt(fixed.exactObjective.numerator) * BigInt(automatic.exactObjective.denominator));
});

test("explicit item-level cases exercise each current formula tier and the paired tenacity targets agree", async () => {
  globalThis.__FFXIV_GENERATED_DATA_BINARY__ = new Uint8Array(await readFile(
    new URL("../../../src/data/generated-data.bin", import.meta.url),
  ));
  const [{ syncTargetJobLevel }, { calculateBaseStats }, { jobSchemas }, { equippedToughnessForMitigationPercent }] =
    await Promise.all([
      import("../../../src/domain/job-level.ts"),
      import("../../../src/domain/rules.ts"),
      import("../../../src/domain/jobs.ts"),
      import("../../../src/domain/search/equipped-effects.ts"),
    ]);
  const levels = new Set(SINGLE_PRESSURE_CASES.flatMap(({ singleConfig: { sync } }) =>
    sync?.kind === "itemLevel" ? [syncTargetJobLevel(sync)] : [],
  ));
  assert.deepEqual([...levels].sort((a, b) => a - b), [50, 60, 70, 80, 90, 100]);

  const percent = configFor("archive-product-p15");
  const raw = configFor("pld-sync605-fixed-food-integer-tenacity");
  const level = syncTargetJobLevel(percent.sync);
  const baseTenacity = calculateBaseStats(jobSchemas[percent.jobId], level, percent.clanIndex).TEN;
  const additional = equippedToughnessForMitigationPercent(percent.jobId, level, percent.toughnessMinPercent, percent.clanIndex);
  assert.equal(raw.minTenacity, baseTenacity + additional);
  assert.deepEqual(raw.gcdChoices, percent.gcdChoices);
  const damage = BASELINE.cases["archive-product-p15"].exactObjective;
  const dps = BASELINE.cases["pld-sync605-fixed-food-integer-tenacity"].exactObjective;
  assert.equal(dps.numerator, damage.numerator);
  assert.equal(Number(dps.denominator), Math.round(raw.gcdChoices[0] * 100));
});
