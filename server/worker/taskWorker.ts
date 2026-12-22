import { hostname } from "node:os";
import { nanoid } from "nanoid";

export type ClaimedTask = {
  taskId: string;
  ownerId: number;
};

export type TaskWorkerDeps = {
  claimNext: (input: { workerId: string; leaseMs: number; maxAttempts: number }) => Promise<ClaimedTask | null>;
  renewLease: (input: { taskId: string; workerId: string; leaseMs: number }) => Promise<boolean>;
  releaseLease: (input: { taskId: string; workerId: string }) => Promise<void>;
  isCancelled: (taskId: string) => Promise<boolean>;
  cancelSandbox: (taskId: string) => Promise<void>;
  runTask: (input: { taskId: string; ownerId: number; signal: AbortSignal }) => Promise<unknown>;
  onError?: (error: unknown, taskId?: string) => void;
};

export type TaskWorkerConfig = {
  workerId?: string;
  pollIntervalMs?: number;
  leaseMs?: number;
  heartbeatIntervalMs?: number;
  maxAttempts?: number;
  concurrency?: number;
  shutdownTimeoutMs?: number;
};

export class TaskWorker {
  readonly workerId: string;
  private readonly pollIntervalMs: number;
  private readonly leaseMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly maxAttempts: number;
  private readonly concurrency: number;
  private readonly shutdownTimeoutMs: number;
  private readonly inFlight = new Map<string, { promise: Promise<void>; controller: AbortController }>();
  private stopped = false;
  private loopPromise: Promise<void> | null = null;
  private wakeResolver: (() => void) | null = null;

  constructor(
    private readonly deps: TaskWorkerDeps,
    config: TaskWorkerConfig = {},
  ) {
    this.workerId = config.workerId ?? `${hostname()}-${process.pid}-${nanoid(6)}`;
    this.pollIntervalMs = config.pollIntervalMs ?? 2_000;
    this.leaseMs = config.leaseMs ?? 60_000;
    this.heartbeatIntervalMs = config.heartbeatIntervalMs ?? 15_000;
    this.maxAttempts = config.maxAttempts ?? 3;
    this.concurrency = Math.max(1, config.concurrency ?? 1);
    this.shutdownTimeoutMs = config.shutdownTimeoutMs ?? 30_000;
  }

  get activeCount(): number {
    return this.inFlight.size;
  }

  async claimAndStartAvailable(): Promise<number> {
    let started = 0;
    while (!this.stopped && this.inFlight.size < this.concurrency) {
      let claimed: ClaimedTask | null;
      try {
        claimed = await this.deps.claimNext({
          workerId: this.workerId,
          leaseMs: this.leaseMs,
          maxAttempts: this.maxAttempts,
        });
      } catch (error) {
        this.deps.onError?.(error);
        break;
      }
      if (!claimed) break;
      this.launch(claimed);
      started += 1;
    }
    return started;
  }

  private launch(claimed: ClaimedTask): void {
    const controller = new AbortController();
    const heartbeat = setInterval(async () => {
      if (controller.signal.aborted) return;
      try {
        const [cancelled, renewed] = await Promise.all([
          this.deps.isCancelled(claimed.taskId),
          this.deps.renewLease({ taskId: claimed.taskId, workerId: this.workerId, leaseMs: this.leaseMs }),
        ]);
        if (cancelled) {
          controller.abort("cancelled");
          await this.deps.cancelSandbox(claimed.taskId).catch(err => this.deps.onError?.(err, claimed.taskId));
        } else if (!renewed) {
          controller.abort("lease_lost");
        }
      } catch (error) {
        this.deps.onError?.(error, claimed.taskId);
      }
    }, this.heartbeatIntervalMs);
    heartbeat.unref?.();

    const promise = (async () => {
      try {
        await this.deps.runTask({
          taskId: claimed.taskId,
          ownerId: claimed.ownerId,
          signal: controller.signal,
        });
      } catch (error) {
        this.deps.onError?.(error, claimed.taskId);
      } finally {
        clearInterval(heartbeat);
        await this.deps.releaseLease({ taskId: claimed.taskId, workerId: this.workerId }).catch(err => {
          this.deps.onError?.(err, claimed.taskId);
        });
        this.inFlight.delete(claimed.taskId);
        this.wake();
      }
    })();

    this.inFlight.set(claimed.taskId, { promise, controller });
  }

  start(): void {
    if (this.loopPromise) return;
    this.stopped = false;
    this.loopPromise = (async () => {
      while (!this.stopped) {
        await this.claimAndStartAvailable();
        if (this.stopped) break;
        await this.sleepUntilNextPoll();
      }
    })();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.wake();
    if (this.loopPromise) {
      await this.loopPromise;
      this.loopPromise = null;
    }
    if (this.inFlight.size === 0) return;

    const pending = Array.from(this.inFlight.values()).map(entry => entry.promise);
    const timeout = new Promise<void>(resolve => {
      const timer = setTimeout(() => {
        Array.from(this.inFlight.values()).forEach(entry => {
          entry.controller.abort("worker_shutdown");
        });
        resolve();
      }, this.shutdownTimeoutMs);
      timer.unref?.();
    });
    await Promise.race([Promise.allSettled(pending), timeout]);
  }

  async drain(): Promise<void> {
    while (this.inFlight.size > 0) {
      await Promise.allSettled(Array.from(this.inFlight.values()).map(entry => entry.promise));
    }
  }

  private wake(): void {
    if (this.wakeResolver) {
      const resolve = this.wakeResolver;
      this.wakeResolver = null;
      resolve();
    }
  }

  private sleepUntilNextPoll(): Promise<void> {
    return new Promise<void>(resolve => {
      const timer = setTimeout(() => {
        this.wakeResolver = null;
        resolve();
      }, this.pollIntervalMs);
      timer.unref?.();
      this.wakeResolver = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }
}
