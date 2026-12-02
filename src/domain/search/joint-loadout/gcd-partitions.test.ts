import { expect, test } from "vitest";
import { equippedSpeedRangeForGcd } from "../equipped-effects.ts";
import { hasCanonicalEvaluatorCandidateUpperBound, markCanonicalEvaluatorCandidateUpperBound } from "../exact-mip-candidate-upper-bound.ts";
import { contextFor, optionsFor } from "./fixtures.helper.test.ts";
import { fixedJointGcdDomains, shouldPartitionJointGcds } from "./gcd-partitions.ts";

function fixture() {
  const contexts = ["left", "right"].map((id) => {
    const context = contextFor(undefined, ["weapon", "body"], id);
    context.job.options = markCanonicalEvaluatorCandidateUpperBound({
      ...context.job.options, constraints: { gcdChoices: [2.12, 2.11, 2.11], speedMin: 7 },
      gcdToSpeedRange: (gcd) => equippedSpeedRangeForGcd("SAM", 100, gcd),
    });
    return context;
  });
  return { ...optionsFor(contexts), objective: "dps", foodStrategy: "shared" } as const;
}

test("ordinary joint GCD partitions preserve all other constraints and evaluator identity", () => {
  const options = fixture();
  expect(shouldPartitionJointGcds(options, 2)).toBe(true);
  const original = options.jobs[0]!.options;
  const domains = fixedJointGcdDomains(original);
  expect(domains.map((domain) => domain.constraints)).toEqual([
    { gcdChoices: [2.12], speedMin: 7 }, { gcdChoices: [2.11], speedMin: 7 },
  ]);
  expect(domains.every((domain) => domain.evaluationFunction === original.evaluationFunction &&
    hasCanonicalEvaluatorCandidateUpperBound(domain))).toBe(true);
});

test("forced GCD partitioning skips only automatic routing thresholds", () => {
  const options = fixture();
  expect(shouldPartitionJointGcds({ ...options, strategies: { jointGcdPartitions: "off" } }, 2)).toBe(false);
  expect(shouldPartitionJointGcds(options, 1)).toBe(false);
  const forced = { ...options, strategies: { jointGcdPartitions: "on" as const } };
  expect(shouldPartitionJointGcds(forced, 1)).toBe(true);
  const job = options.jobs[0]!.options;
  job.gcdToSpeedRange = () => ({ min: 0, max: 100 });
  expect(shouldPartitionJointGcds(forced, 1)).toBe(false);
  job.gcdToSpeedRange = (gcd) => equippedSpeedRangeForGcd("SAM", 100, gcd);
  job.constraints = { gcd: 2.11, gcdChoices: [2.12, 2.11] };
  expect(shouldPartitionJointGcds(forced, 1)).toBe(false);
  job.constraints = { gcdChoices: Array.from({ length: 33 }, (_, i) => (200 - i) / 100) };
  expect(shouldPartitionJointGcds(forced, 1)).toBe(false);
  job.constraints = { gcdChoices: [2.12, 2.11] };
  job.speedAttributeId = 7;
  expect(shouldPartitionJointGcds(forced, 1)).toBe(false);
});
