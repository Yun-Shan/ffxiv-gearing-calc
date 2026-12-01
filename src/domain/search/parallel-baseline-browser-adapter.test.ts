import { expect, test, vi } from "vitest";
import type { Stat } from "../types.ts";
import { createDamageGcdVectorEvaluator, equippedSpeedRangeForGcd } from "./equipped-effects.ts";
import { markCanonicalEvaluatorCandidateUpperBound } from "./exact-mip-candidate-upper-bound.ts";
import { equip } from "./joint-loadout/fixtures.helper.test.ts";
import { findBestLoadoutExactMip } from "./loadout-finder-exact-mip.ts";
import { BaselineWorkerStartupError, createBrowserBaselineWorker } from "./parallel-baseline-browser-adapter.ts";
import type { BaselineWorkerRequest } from "./parallel-baseline-executor.ts";

const createWorker = vi.hoisted(() => vi.fn());
vi.mock("../compute-worker-factory.ts", () => ({ createComputeWorker: createWorker }));

function nativeWorkerStub() {
  return Object.assign(new EventTarget(), {
    postMessage: vi.fn(),
    terminate: vi.fn(),
  });
}

function mockWorker() {
  const worker = nativeWorkerStub();
  createWorker.mockReturnValue(worker);
  return worker;
}

test("classifies a browser Worker module error before ready as a recoverable startup failure", () => {
  const worker = mockWorker();
  const handle = createBrowserBaselineWorker();
  const onError = vi.fn();
  handle.onError(onError);
  const event = Object.assign(new Event("error", { cancelable: true }), { message: "module initialization failed" });
  worker.dispatchEvent(event);
  expect(event.defaultPrevented).toBe(true);
  const error = onError.mock.calls[0]?.[0];
  expect(error).toBeInstanceOf(BaselineWorkerStartupError);
  expect(error.message).toBe("module initialization failed");
});

test("reports a queued request's serialization failure through the Worker startup handler", () => {
  const worker = mockWorker();
  const handle = createBrowserBaselineWorker();
  const onError = vi.fn();
  handle.onError(onError);
  const cloneError = new DOMException("request could not be cloned", "DataCloneError");
  worker.postMessage.mockImplementation(() => { throw cloneError; });
  handle.postMessage({
    options: {} as BaselineWorkerRequest["options"],
    callbacks: { progress: false, solverProgress: false, solverCallback: false },
  });
  expect(worker.postMessage).not.toHaveBeenCalled();

  worker.dispatchEvent(new MessageEvent("message", { data: { kind: "ready" } }));
  expect(worker.postMessage).toHaveBeenCalledTimes(1);
  const error = onError.mock.calls[0]?.[0];
  expect(error).toBeInstanceOf(BaselineWorkerStartupError);
  expect(error.cause).toBe(cloneError);
});

test("does not classify a browser Worker failure after ready as a startup failure", () => {
  const worker = mockWorker();
  const handle = createBrowserBaselineWorker();
  const onError = vi.fn();
  handle.onError(onError);
  worker.dispatchEvent(new MessageEvent("message", { data: { kind: "ready" } }));
  worker.dispatchEvent(Object.assign(new Event("error"), { message: "the active worker failed" }));
  const error = onError.mock.calls[0]?.[0];
  expect(error).toBeInstanceOf(Error);
  expect(error).not.toBeInstanceOf(BaselineWorkerStartupError);
  expect(error.message).toBe("the active worker failed");
});

test("standalone coefficient search completes locally after an asynchronous browser Worker startup failure", async () => {
  const slow = [160, 2600, 600, 420, 360, equippedSpeedRangeForGcd("RDM", 100, 2.50)!.min];
  const fast = [160, 2600, 580, 420, 360, equippedSpeedRangeForGcd("RDM", 100, 2.49)!.min];
  const statIndexes = new Map<Stat, number>([["MDMG", 0], ["INT", 1], ["CRT", 2], ["DET", 3], ["DHT", 4], ["SPS", 5]]);
  const damageCoefficientGroups = [
    { gcdChoices: [2.50], critical: 1.15, directHit: 0.8 },
    { gcdChoices: [2.49], critical: 1.05, directHit: 0.95 },
  ];
  const evaluationFunction = createDamageGcdVectorEvaluator("RDM", 100, statIndexes, undefined, 0, undefined, damageCoefficientGroups);
  const options = markCanonicalEvaluatorCandidateUpperBound({
    job: "RDM" as const, jobLevel: 100 as const, clanIndex: 0,
    objective: "damage" as const,
    attributeIds: [1, 2, 3, 4, 5, 6], statIndexes,
    slots: [[equip(1, slow), equip(2, fast), ...Array.from({ length: 510 }, (_, index) => equip(index + 3, slow))]],
    foods: [], constraints: { gcdChoices: [2.49, 2.50] }, speedAttributeId: 6,
    damageCoefficientGroups, evaluationFunction, maxSearchMs: 5_000,
  });
  const workers: ReturnType<typeof nativeWorkerStub>[] = [];
  createWorker.mockImplementation(() => {
    const worker = nativeWorkerStub();
    workers.push(worker);
    queueMicrotask(() => worker.dispatchEvent(new Event("error")));
    return worker;
  });
  vi.stubGlobal("process", { versions: {} });
  vi.stubGlobal("Worker", class {});
  vi.stubGlobal("navigator", { hardwareConcurrency: 4 });
  const pending = findBestLoadoutExactMip(options, true, true);
  vi.unstubAllGlobals();

  const result = await pending;
  expect(workers.length).toBeGreaterThan(0);
  expect(workers.every((worker) => worker.terminate.mock.calls.length === 1)).toBe(true);
  expect(result?.statistics.signatureBandProof).toBe(true);
  expect(result?.damage).toEqual(Math.max(evaluationFunction(slow)!.damage, evaluationFunction(fast)!.damage));
});
