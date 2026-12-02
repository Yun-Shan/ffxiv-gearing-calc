import assert from "node:assert/strict";
import { test } from "node:test";
import { coefficientTimingLimit } from "./damage-coefficient-timing.mjs";

test("single job gets the larger of ten seconds and fifty percent", () => {
  assert.equal(coefficientTimingLimit(1_000, 1), 11_000);
  assert.equal(coefficientTimingLimit(20_000, 1), 30_000);
  assert.equal(coefficientTimingLimit(60_000, 1), 90_000);
  assert.equal(coefficientTimingLimit(200_000, 1), 300_000);
});

test("joint allowance accumulates per job and has a 180-second total cap", () => {
  assert.equal(coefficientTimingLimit(1_200, 3), 31_200);
  assert.equal(coefficientTimingLimit(9_000, 2), 29_000);
  assert.equal(coefficientTimingLimit(30_000, 3), 75_000);
  assert.equal(coefficientTimingLimit(70_000, 2), 140_000);
  assert.equal(coefficientTimingLimit(80_000, 4), 180_000);
  assert.equal(coefficientTimingLimit(200_000, 2), 180_000);
});
