import { createComputeWorker } from "../compute-worker-factory.ts";
import type { ComputeWorkerResponse } from "../compute-worker-protocol.ts";
import type {
  BaselineWorkerHandle,
  BaselineWorkerRequest,
} from "./parallel-baseline-executor.ts";

export class BaselineWorkerStartupError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "BaselineWorkerStartupError";
  }
}

export function createBrowserBaselineWorker(): BaselineWorkerHandle {
  let worker: Worker;
  try {
    worker = createComputeWorker();
  } catch (error) {
    throw new BaselineWorkerStartupError(error);
  }
  const send = (request: BaselineWorkerRequest) => worker.postMessage({ kind: "baseline", ...request });
  let ready = false;
  const pending: BaselineWorkerRequest[] = [];
  const errorListeners = new Set<(error: Error) => void>();
  const reportError = (error: Error) => {
    const failure = ready ? error : new BaselineWorkerStartupError(error);
    for (const listener of errorListeners) listener(failure);
  };
  worker.addEventListener("error", (event) => {
    event.preventDefault();
    reportError(new Error(event.message || "基线工作线程失败"));
  });
  worker.addEventListener("messageerror", () => {
    reportError(new Error("无法反序列化基线工作线程消息"));
  });
  worker.addEventListener("message", (event: MessageEvent<ComputeWorkerResponse>) => {
    if (event.data.kind !== "ready") return;
    try {
      for (const request of pending.splice(0)) send(request);
      ready = true;
    } catch (error) {
      reportError(error instanceof Error ? error : new Error(String(error)));
    }
  });
  return {
    postMessage: (request) => {
      if (ready) send(request);
      else pending.push(request);
    },
    onMessage: (listener) => {
      const wrapped = (event: MessageEvent<ComputeWorkerResponse>) => {
        if (event.data.kind === "baseline") listener(event.data.message);
      };
      worker.addEventListener("message", wrapped);
      return () => worker.removeEventListener("message", wrapped);
    },
    onError: (listener) => {
      errorListeners.add(listener);
      return () => errorListeners.delete(listener);
    },
    terminate: () => worker.terminate(),
  };
}
