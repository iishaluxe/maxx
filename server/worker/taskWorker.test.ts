import { describe, expect, it, vi } from "vitest";
import { TaskWorker, type TaskWorkerDeps } from "./taskWorker";

function makeDeps(overrides: Partial<TaskWorkerDeps> = {}): TaskWorkerDeps {
  return {
    claimNext: vi.fn(async () => null),
    renewLease: vi.fn(async () => true),
    releaseLease: vi.fn(async () => undefined),
    isCancelled: vi.fn(async () => false),
    cancelSandbox: vi.fn(async () => undefined),
    runTask: vi.fn(async () => undefined),
    onError: vi.fn(),
    ...overrides,
  };
}

describe("TaskWorker", () => {
  it("claims up to concurrency limit and releases leases after completion", async () => {
    const queue = [
      { taskId: "t1", ownerId: 1 },
      { taskId: "t2", ownerId: 1 },
      { taskId: "t3", ownerId: 1 },
    ];
    let releaseRuns!: () => void;
    const gate = new Promise<void>(resolve => {
      releaseRuns = resolve;
    });
    const started: string[] = [];

    const deps = makeDeps({
      claimNext: vi.fn(async () => queue.shift() ?? null),
      runTask: vi.fn(async ({ taskId }) => {
        started.push(taskId);
        await gate;
      }),
    });

    const worker = new TaskWorker(deps, { workerId: "w1", concurrency: 2, heartbeatIntervalMs: 500 });
    const count = await worker.claimAndStartAvailable();
    expect(count).toBe(2);
    expect(worker.activeCount).toBe(2);
    expect(started).toEqual(["t1", "t2"]);

    releaseRuns();
    await worker.drain();

    expect(worker.activeCount).toBe(0);
    expect(deps.releaseLease).toHaveBeenCalledTimes(2);
    expect(deps.releaseLease).toHaveBeenCalledWith({ taskId: "t1", workerId: "w1" });
    expect(deps.releaseLease).toHaveBeenCalledWith({ taskId: "t2", workerId: "w1" });
  });

  it("aborts execution and kills the sandbox when heartbeat detects cancellation", async () => {
    let sawAbort = false;
    let finishTask!: () => void;
    const taskPromise = new Promise<void>(resolve => {
      finishTask = resolve;
    });

    const deps = makeDeps({
      claimNext: vi.fn().mockResolvedValueOnce({ taskId: "t-cancel", ownerId: 1 }).mockResolvedValue(null),
      isCancelled: vi.fn(async () => true),
      runTask: vi.fn(async ({ signal }) => {
        signal.addEventListener("abort", () => {
          sawAbort = true;
          finishTask();
        });
        await taskPromise;
      }),
    });

    const worker = new TaskWorker(deps, { workerId: "w1", heartbeatIntervalMs: 15 });
    await worker.claimAndStartAvailable();
    await worker.drain();

    expect(sawAbort).toBe(true);
    expect(deps.cancelSandbox).toHaveBeenCalledWith("t-cancel");
    expect(deps.releaseLease).toHaveBeenCalledWith({ taskId: "t-cancel", workerId: "w1" });
  });

  it("aborts execution without killing another worker's sandbox when lease renewal fails", async () => {
    let abortReason: unknown;
    let finishTask!: () => void;
    const taskPromise = new Promise<void>(resolve => {
      finishTask = resolve;
    });

    const deps = makeDeps({
      claimNext: vi.fn().mockResolvedValueOnce({ taskId: "t-lost", ownerId: 1 }).mockResolvedValue(null),
      renewLease: vi.fn(async () => false),
      runTask: vi.fn(async ({ signal }) => {
        signal.addEventListener("abort", () => {
          abortReason = signal.reason;
          finishTask();
        });
        await taskPromise;
      }),
    });

    const worker = new TaskWorker(deps, { workerId: "w1", heartbeatIntervalMs: 15 });
    await worker.claimAndStartAvailable();
    await worker.drain();

    expect(abortReason).toBe("lease_lost");
    expect(deps.cancelSandbox).not.toHaveBeenCalled();
    expect(deps.releaseLease).toHaveBeenCalledWith({ taskId: "t-lost", workerId: "w1" });
  });

  it("stops polling cleanly on stop() after draining active work", async () => {
    const deps = makeDeps({
      claimNext: vi.fn().mockResolvedValueOnce({ taskId: "t-stop", ownerId: 1 }).mockResolvedValue(null),
      runTask: vi.fn(async () => {
        await new Promise(resolve => setTimeout(resolve, 20));
      }),
    });

    const worker = new TaskWorker(deps, { workerId: "w1", pollIntervalMs: 50, heartbeatIntervalMs: 500 });
    worker.start();
    await new Promise(resolve => setTimeout(resolve, 10));
    await worker.stop();

    expect(worker.activeCount).toBe(0);
    expect(deps.releaseLease).toHaveBeenCalledWith({ taskId: "t-stop", workerId: "w1" });
  });
});
