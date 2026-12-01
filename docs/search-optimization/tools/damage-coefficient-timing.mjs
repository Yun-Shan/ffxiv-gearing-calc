export const coefficientTimingRule = Object.freeze({
  version: 2,
  extraMsPerJob: 10_000,
  relativeExtraPerJob: 0.5,
  jointTotalLimitMs: 180_000,
});

export function coefficientTimingLimit(baselineMs, jobCount) {
  const { extraMsPerJob, relativeExtraPerJob, jointTotalLimitMs } = coefficientTimingRule;
  const limit = baselineMs + jobCount * Math.max(extraMsPerJob, baselineMs * relativeExtraPerJob);
  return jobCount === 1 ? limit : Math.min(jointTotalLimitMs, limit);
}
