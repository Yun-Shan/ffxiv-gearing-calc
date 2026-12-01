import type { ExactRatio, JointSearchOptions } from "./joint-types.ts";
import type { createJointCandidateProofs } from "./joint-candidate-proofs.ts";
import type { createJointSharedBounds } from "./joint-shared-bounds.ts";
import type { createJointFactorCuts } from "./joint-factor-cuts.ts";
import {
  cannotBeatThreshold,
  necessaryJobRatio,
  ratioAtOrBelowThreshold,
  ratioSumAtOrBelowThreshold,
} from "./joint-arithmetic.ts";
import { addRows } from "../core/model-builder.ts";
import { strictLogThresholdLoss } from "../core/exact-arithmetic.ts";

import type { JointModel } from "./joint-model.ts";
import type { JointCandidateBounds } from "./joint-candidate-bounds.ts";
import type { LinearMipRow } from "../linear-mip.ts";
import { strategyEnabled } from "../strategies.ts";

export function buildJointIterationRows(
  options: Pick<JointSearchOptions, "jobs" | "strategies">,
  model: Pick<
    JointModel,
    | "rows"
    | "objective"
    | "jobSurrogates"
    | "baselineQ"
    | "maximumOffset"
    | "prefix"
  >,
  candidates: Pick<JointCandidateBounds, "factorClassUpperBounds">,
  proofs: ReturnType<typeof createJointCandidateProofs>,
  sharedBounds: ReturnType<typeof createJointSharedBounds>,
  factorCuts: ReturnType<typeof createJointFactorCuts>,
  groupCount: number,
  best: ExactRatio | undefined,
  excluded: readonly (readonly string[])[],
  certifiedRatioUpperBounds?: readonly ExactRatio[],
) {
  const { rows, objective, jobSurrogates, baselineQ, maximumOffset, prefix } =
    model;
  const { factorClassUpperBounds } = candidates;
  const {
    addCandidateSpecificUpperBoundProofRows,
    factorScoreUpperCannotBeatThreshold,
  } = proofs;
  const solveRows = [...rows];
  const jobLowerBounds: LinearMipRow[] = [];
  const signatureRestrictions: LinearMipRow[] = [];
  if (best !== undefined) {
    const thresholdNumerator =
      best.numerator - BigInt(options.jobs.length - 1) * best.denominator;
    if (thresholdNumerator > 0n && strategyEnabled(options.strategies, "jointFactorCuts")) {
      const loss = strictLogThresholdLoss(thresholdNumerator, best.denominator);
      const minimumQ = BigInt(baselineQ) - loss - BigInt(groupCount);
      const rhs = minimumQ - BigInt(maximumOffset);
      if (
        rhs >= BigInt(Number.MIN_SAFE_INTEGER) &&
        rhs <= BigInt(Number.MAX_SAFE_INTEGER)
      ) {
        addRows(
          solveRows,
          "joint_necessary_product",
          objective,
          ">=",
          Number(rhs),
        );
        signatureRestrictions.push(solveRows[solveRows.length - 1]!);
      }
      for (let index = 0; index < jobSurrogates.length; index++) {
        const surrogate = jobSurrogates[index]!;
        // The required contribution can rise when even the other jobs'
        // exact independent optima in this partition are below one.
        const certified = certifiedRatioUpperBounds;
        let individualLoss = loss;
        if (certified !== undefined) {
          const { numerator: needed, denominator } = necessaryJobRatio(best, certified, index);
          if (needed > 0n && needed <= denominator) individualLoss = strictLogThresholdLoss(needed, denominator);
        }
        const individualRhs =
          BigInt(surrogate.baseline - surrogate.offset - surrogate.error) -
          individualLoss;
        if (
          individualRhs >= BigInt(Number.MIN_SAFE_INTEGER) &&
          individualRhs <= BigInt(Number.MAX_SAFE_INTEGER)
        ) {
          addRows(
            solveRows,
            `joint_necessary_job_${index}`,
            surrogate.terms,
            ">=",
            Number(individualRhs),
          );
          jobLowerBounds[index] = solveRows[solveRows.length - 1]!;
        }
      }
      for (const upperBound of factorClassUpperBounds) {
        if (
          ratioAtOrBelowThreshold(
            upperBound.ratio,
            thresholdNumerator,
            best.denominator,
          )
        ) {
          addRows(
            solveRows,
            upperBound.rowName,
            [[prefix(upperBound.jobIndex, upperBound.variable), 1]],
            "=",
            0,
          );
          factorCuts.factorClassConflictRows.add(upperBound.rowName);
        }
      }
    }
    if (thresholdNumerator > 0n) {
      addCandidateSpecificUpperBoundProofRows(
        solveRows,
        best.numerator,
        best.denominator,
      );
    }
    for (const upperBound of [
      ...sharedBounds.sharedEquipmentUpperBounds,
      ...sharedBounds.sharedFoodUpperBounds,
    ]) {
      if (
        (thresholdNumerator > 0n &&
          cannotBeatThreshold(
            upperBound.jobRatios,
            thresholdNumerator,
            best.denominator,
          )) ||
        ratioSumAtOrBelowThreshold(
          upperBound.jobRatios,
          best.numerator,
          best.denominator,
        )
      ) {
        addRows(
          solveRows,
          upperBound.rowName,
          [[upperBound.selector, 1]],
          "=",
          0,
        );
      }
    }
    for (const upperBound of sharedBounds.sharedPairUpperBounds ?? []) {
      if (
        (thresholdNumerator > 0n &&
          cannotBeatThreshold(
            upperBound.jobRatios,
            thresholdNumerator,
            best.denominator,
          )) ||
        ratioSumAtOrBelowThreshold(
          upperBound.jobRatios,
          best.numerator,
          best.denominator,
        )
      ) {
        addRows(
          solveRows,
          upperBound.rowName,
          [
            [upperBound.selectorA, 1],
            [upperBound.selectorB, 1],
          ],
          "<=",
          1,
        );
        sharedBounds.sharedPairConflictRows.add(upperBound.rowName);
      }
    }
    factorCuts.addTwoJobWithinJobFactorPairCuts(
      solveRows,
      best.numerator,
      best.denominator,
    );
    factorCuts.addTwoJobWithinJobFactorTripleCuts(
      solveRows,
      best.numerator,
      best.denominator,
    );
    factorCuts.addCrossJobFactorClassGroupPairCuts(
      solveRows,
      best.numerator,
      best.denominator,
    );
    factorCuts.addCrossJobFactorClassGroupTripleCuts(
      solveRows,
      best.numerator,
      best.denominator,
    );
    factorCuts.addRatioUpperNecessaryCuts(
      solveRows,
      best.numerator,
      best.denominator,
    );
    for (const upperBound of sharedBounds.sharedAssignmentUpperBounds ?? []) {
      const resourceScoreCut =
        upperBound.jobScoreUppers !== undefined &&
        factorScoreUpperCannotBeatThreshold(
          upperBound.jobScoreUppers,
          thresholdNumerator,
          best.denominator,
        );
      if (
        resourceScoreCut ||
        ratioSumAtOrBelowThreshold(
          upperBound.jobRatios,
          best.numerator,
          best.denominator,
        )
      ) {
        addRows(
          solveRows,
          upperBound.rowName,
          upperBound.selectors.map((selector) => [selector, 1] as const),
          "<=",
          upperBound.selectors.length - 1,
        );
        sharedBounds.sharedAssignmentConflictRows.add(upperBound.rowName);
        if (resourceScoreCut)
          sharedBounds.sharedAssignmentResourceScoreConflictRows.add(
            upperBound.rowName,
          );
      }
    }
  }
  excluded.forEach((signature, index) => {
    addRows(
      solveRows,
      `joint_nogood_${index}`,
      signature.map((name) => [name, 1] as const),
      "<=",
      signature.length - 1,
    );
    signatureRestrictions.push(solveRows[solveRows.length - 1]!);
  });
  return { solveRows, jobLowerBounds, signatureRestrictions };
}
