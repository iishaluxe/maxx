import "dotenv/config";
import { E2BCloudSandboxAdapter } from "../agent/e2bAdapter";
import { CapabilityBroker, ExecutionRouter } from "../agent/execution";
import { runDurableTask } from "../agent/runtime/durableTaskRunner";
import {
  claimNextRunnableTask,
  clearTaskWorkspaceRef,
  getTaskWorkspaceRef,
  isTaskCancellationRequested,
  releaseTaskLease,
  renewTaskLease,
  setTaskWorkspaceRef,
} from "../db";
import { TaskWorker } from "./taskWorker";

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(raw ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

const e2bAdapter = new E2BCloudSandboxAdapter({
  getWorkspaceRef: getTaskWorkspaceRef,
  setWorkspaceRef: setTaskWorkspaceRef,
  clearWorkspaceRef: clearTaskWorkspaceRef,
});
const capabilityBroker = new CapabilityBroker(new ExecutionRouter([e2bAdapter]));

const worker = new TaskWorker(
  {
    claimNext: claimNextRunnableTask,
    renewLease: renewTaskLease,
    releaseLease: releaseTaskLease,
    isCancelled: isTaskCancellationRequested,
    cancelSandbox: taskId => e2bAdapter.cancel(taskId),
    runTask: ({ taskId, ownerId, signal }) =>
      runDurableTask(taskId, ownerId, capabilityBroker, {
        skipClaim: true,
        abortSignal: signal,
      }),
    onError: (error, taskId) => {
      console.error(`[Worker ${worker.workerId}]${taskId ? ` [task ${taskId}]` : ""}`, error);
    },
  },
  {
    pollIntervalMs: parsePositiveInt(process.env.WORKER_POLL_INTERVAL_MS, 2_000),
    leaseMs: parsePositiveInt(process.env.WORKER_LEASE_MS, 60_000),
    heartbeatIntervalMs: parsePositiveInt(process.env.WORKER_HEARTBEAT_MS, 15_000),
    maxAttempts: parsePositiveInt(process.env.WORKER_MAX_ATTEMPTS, 3),
    concurrency: parsePositiveInt(process.env.WORKER_CONCURRENCY, 1),
    shutdownTimeoutMs: parsePositiveInt(process.env.WORKER_SHUTDOWN_TIMEOUT_MS, 30_000),
  },
);

async function shutdown(signal: string) {
  console.log(`[Worker ${worker.workerId}] received ${signal}, draining in-flight tasks...`);
  await worker.stop();
  console.log(`[Worker ${worker.workerId}] shutdown complete.`);
  process.exit(0);
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));

if (!process.env.DATABASE_URL) {
  console.error("[Worker] DATABASE_URL is required to start the durable VM worker.");
  process.exit(1);
}

console.log(`[Worker ${worker.workerId}] started polling durable task queue.`);
worker.start();
