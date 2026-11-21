import { parentPort, workerData } from "node:worker_threads";
import assert from "node:assert/strict";

if (!parentPort) throw new Error("单职业搜索 worker 缺少 parentPort");

try {
  if (!(workerData.dataBinary instanceof Uint8Array)) {
    throw new Error("单职业搜索 worker 缺少 generated-data.bin 字节");
  }
  globalThis.__FFXIV_GENERATED_DATA_BINARY__ = workerData.dataBinary;
  let pressureFoodIds;
  if (workerData.pressureFoodIds !== undefined) {
    const [{ searchFoods }, { foodsFor }] = await Promise.all([
      import("../../../src/domain/data.ts"),
      import("../../../src/domain/optimizer/candidates/foods.ts"),
    ]);
    const original = foodsFor(workerData.config);
    const selected = workerData.pressureFoodIds.map((id) => {
      const food = original.find((item) => item.id === id);
      assert.ok(food, `归档食物不在自动候选中：${id}`);
      return food;
    });
    searchFoods.splice(0, searchFoods.length, ...selected);
    pressureFoodIds = foodsFor(workerData.config).map(({ id }) => id);
    assert.deepEqual(pressureFoodIds, workerData.pressureFoodIds);
  }
  const { runOptimizationLocally } = await import("../../../src/domain/optimizer.ts");
  const solverStatuses = [];
  const startedAt = performance.now();
  const result = await runOptimizationLocally(workerData.config, {
    strategies: workerData.strategies,
    onProgress: (message) => {
      const match = /^HiGHS (\S+) 状态=([^；]+)/.exec(message);
      if (match) solverStatuses.push({ phase: match[1], status: match[2] });
      parentPort.postMessage({ type: "progress", message });
    },
    onCandidateCounts: (counts) => parentPort.postMessage({
      type: "candidateCounts",
      counts,
      ...(workerData.profilePressure ? { preparationMs: performance.now() - startedAt } : {}),
    }),
    ...(process.env.FFXIV_PROFILE_TIMING === "1" ? {
      onSolverProgress: (progress) => {
        if (progress.kind === "log") parentPort.postMessage({ type: "solverProgress", progress });
      },
    } : {}),
  });
  parentPort.postMessage({ type: "result", result, solverStatuses, pressureFoodIds });
} catch (error) {
  parentPort.postMessage({
    type: "error",
    error: {
      name: error instanceof Error ? error.name : "Error",
      message: error instanceof Error ? error.message : String(error),
      ...(error instanceof Error && error.stack ? { stack: error.stack } : {}),
    },
  });
}

parentPort.close();
