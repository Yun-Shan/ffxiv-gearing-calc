import { attachEquivalentGear } from "./equivalent-gear.ts";
import { findBestLoadoutExactMip } from "../search/loadout-finder-exact-mip.ts";
import type {
  OptimizationConfig,
  OptimizationResult,
  SearchOptions,
} from "../types.ts";
import { privateParetoSlots, prepareSearch } from "./search-preparation.ts";
import { assembleResult } from "./result-assembly.ts";
import { throwIfAborted } from "./context.ts";
import { normalizeOptimizationConfig } from "../config-validation.ts";
import { normalizeSearchStrategies } from "../search/strategies.ts";
import { inheritCanonicalEvaluatorCandidateUpperBound } from "../search/exact-mip-candidate-upper-bound.ts";

export async function runOptimizationLocally(
  input: OptimizationConfig,
  options: SearchOptions = {},
): Promise<OptimizationResult | undefined> {
  const startedAt = performance.now();
  options = { ...options, strategies: normalizeSearchStrategies(options.strategies) };
  const config = normalizeOptimizationConfig(input);
  const remainingTime = (now?: number) => {
    throwIfAborted(options.signal);
    if (config.maxSearchMs === undefined) return;
    const remaining = config.maxSearchMs - ((now ?? performance.now()) - startedAt);
    if (remaining <= 0) throw new Error("精确 MIP 搜索达到时限，未完成最优性证明");
    return remaining;
  };
  const prepared = prepareSearch(
    config,
    options,
    false,
    true,
    privateParetoSlots(config),
    true,
  );
  options.onProgress?.(
    `候选准备完成；装备方案=${prepared.searchedCandidates}；食物候选=${prepared.foods.length}；正在求解配装`,
  );
  const remaining = remainingTime();
  if (
    prepared.slots.some((slot) => slot.candidates.length === 0) ||
    !prepared.foods.length
  ) {
    return undefined;
  }
  const solverOptions = remaining === undefined ? prepared.options : inheritCanonicalEvaluatorCandidateUpperBound(
    prepared.options, { ...prepared.options, maxSearchMs: remaining },
  );
  const result = solverOptions.damageCoefficientGroups?.length
    ? await findBestLoadoutExactMip(solverOptions, true, true)
    : await findBestLoadoutExactMip(solverOptions, true);
  remainingTime();
  options.onProgress?.("求解完成，正在还原并复核结果");
  remainingTime();
  if (result === undefined) return undefined;
  const completed = attachEquivalentGear(assembleResult(result, config, prepared), config, options);
  const finishedAt = performance.now();
  remainingTime(finishedAt);
  completed.statistics.elapsedMs = finishedAt - startedAt;
  return completed;
}
