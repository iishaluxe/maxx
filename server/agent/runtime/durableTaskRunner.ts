import type { CapabilityBroker } from "../execution";
import { classifyRisk } from "../policy";
import {
  appendExecutionEvent,
  claimTaskForExecution,
  createCheckpoint,
  createTaskApproval,
  getAgentTaskDetail,
  replaceAgentPlan,
  updatePlanStepStatus,
  updateTaskStatus,
  updateTaskUsage,
} from "../../db";
import { alertOwner } from "../ownerAlerts";
import { taskIntelligenceGateway } from "../intelligenceRouting";
import { DurableAgentRuntime } from "./durableRuntime";
import { RuntimeExecutor } from "./executor";
import { AgentLoop } from "./agentLoop";
import { createTaskPlanner } from "./taskPlanner";
import { isToolLoopState, runToolLoop, type ToolLoopState } from "./toolLoop";

export type DurableTaskRunResult = {
  outcome: "completed" | "blocked" | "failed" | "waiting_approval" | "cancelled" | "no_op";
  cycles: number;
  message: string;
};

// Not yet part of the persisted task config (agentTasks has no
// recovery-attempt column). Fixed for now; a real per-task value belongs
// in a future schema change, not invented here.
const DEFAULT_MAX_RECOVERY_ATTEMPTS = 3;

export type DurableTaskRunOptions = {
  skipClaim?: boolean;
  abortSignal?: AbortSignal;
  loopMode?: "tool" | "legacy";
};

function restoreLatestToolLoopState(checkpoints: { stateJson: string }[]): ToolLoopState | null {
  for (const checkpoint of checkpoints) {
    try {
      const parsed = JSON.parse(checkpoint.stateJson) as unknown;
      if (isToolLoopState(parsed)) return parsed;
    } catch {
      continue;
    }
  }
  return null;
}

export async function runDurableTask(
  taskId: string,
  ownerId: number,
  broker: CapabilityBroker,
  options: DurableTaskRunOptions = {},
): Promise<DurableTaskRunResult> {
  const detail = await getAgentTaskDetail(taskId, ownerId);
  if (!detail) return { outcome: "no_op", cycles: 0, message: "Task was not found." };

  const { task } = detail;
  if (task.cancellationRequested) {
    return { outcome: "no_op", cycles: 0, message: "Task was cancelled before it could run." };
  }
  if (task.executionTarget !== "cloud_sandbox" && task.executionTarget !== "auto") {
    return { outcome: "no_op", cycles: 0, message: "The selected execution target is not yet connected to a production adapter." };
  }
  if (!options.skipClaim) {
    const claimed = await claimTaskForExecution({ taskId, ownerId, eligibleStatuses: ["queued", "recovering"] });
    if (!claimed) {
      return {
        outcome: "no_op",
        cycles: 0,
        message: task.status === "executing"
          ? "Task is already executing (possibly in another session) or is stuck from a crashed run -- pause and resume it to reclaim, rather than running it again directly."
          : `Task is in status "${task.status}" and is not eligible to run.`,
      };
    }
  }

  const loopMode = options.loopMode ?? (process.env.AGENT_LOOP_MODE === "legacy" ? "legacy" : "tool");
  if (loopMode === "tool") {
    const restoredState = restoreLatestToolLoopState(detail.checkpoints);
    await updateTaskStatus({
      taskId: task.id,
      ownerId,
      status: "executing",
      currentPhase: restoredState ? "Resuming tool loop from checkpoint" : "Running autonomous tool loop",
    });

    const initialPlanSummary = detail.plan.length
      ? detail.plan.map(step => `${step.sequence}. [${step.status}] ${step.title} (${step.capability})`).join("\n")
      : undefined;

    const result = await runToolLoop(
      {
        taskId: task.id,
        goal: task.goal,
        executionTarget: task.executionTarget,
        modelId: task.modelId,
        maxSteps: task.maxSteps,
        maxTokens: task.maxTokens,
        maxBudgetCents: task.maxBudgetCents,
        usedSteps: task.usedSteps,
        usedTokens: task.usedTokens,
        usedBudgetCents: task.usedBudgetCents,
        initialPlanSummary,
        restoredState,
        abortSignal: options.abortSignal,
      },
      {
        broker,
        replacePlan: steps =>
          replaceAgentPlan(
            task.id,
            steps.map((step, index) => ({
              sequence: index + 1,
              title: step.title,
              description: step.description,
              capability: step.capability,
              expectedEvidence: step.expectedEvidence,
              risk: step.risk,
              status: step.status,
            })),
          ),
        persistEvent: event => appendExecutionEvent({ taskId: task.id, ...event }),
        persistCheckpoint: (sequence, summary, state) =>
          createCheckpoint({ taskId: task.id, sequence, summary, state }),
        persistUsage: async ({ usedSteps, usedTokens }) => {
          await updateTaskUsage({
            taskId: task.id,
            ownerId,
            usedSteps,
            usedTokens,
            usedBudgetCents: task.usedBudgetCents,
          });
        },
        createApproval: approval => createTaskApproval({ taskId: task.id, ...approval }),
        alertOwner: alert =>
          alertOwner({ kind: alert.kind, taskId: task.id, taskTitle: task.title, detail: alert.detail }),
      },
    );

    const statusByOutcome = {
      completed: "completed",
      blocked: "blocked",
      failed: "failed",
      waiting_approval: "waiting_approval",
      cancelled: "cancelled",
    } as const;
    await updateTaskStatus({
      taskId: task.id,
      ownerId,
      status: statusByOutcome[result.outcome],
      currentPhase: result.message.slice(0, 120),
    });
    return { outcome: result.outcome, cycles: result.cycles, message: result.message };
  }

  const runtime = new DurableAgentRuntime(
    { taskId: task.id, ownerId },
    { runId: task.id, maxSteps: task.maxSteps, maxRecoveryAttempts: DEFAULT_MAX_RECOVERY_ATTEMPTS },
  );
  const resumed = await runtime.restoreLatestCheckpoint();

  // claimTaskForExecution above already moved agentTasks.status to
  // "executing" atomically -- that's the DB-level signal that an
  // approval was granted (or this is a fresh/retried run) and this
  // caller specifically won the race to run it. The runtime's own
  // persisted checkpoint has no way to know that on its own: it only
  // sees its last checkpointed status, which for a previously-paused
  // task is still "waiting". Without this bridge, AgentLoop.run() would
  // see "waiting" and return immediately every time, and an approved
  // task would never actually resume.
  if (resumed && runtime.getState().status === "waiting") {
    runtime.resume();
    await runtime.persistLatestEvent();
  }

  await updateTaskStatus({
    taskId: task.id,
    ownerId,
    status: "executing",
    currentPhase: resumed ? "Resuming from last checkpoint" : "Executing plan steps",
  });

  const executor = new RuntimeExecutor(broker, runtime);
  const { planner, recovery, getActiveStep, getUsedTokens } = createTaskPlanner({
    taskId: task.id,
    ownerId,
    goal: task.goal,
    modelId: task.modelId,
  });

  const result = await new AgentLoop(runtime, executor, {
    planner,
    recovery,
    maxCycles: task.maxSteps,
    abortSignal: options.abortSignal,
  }).run();

  let runTokens = getUsedTokens();
  const persistUsage = () =>
    updateTaskUsage({
      taskId: task.id,
      ownerId,
      usedSteps: runtime.getState().currentStep,
      usedTokens: task.usedTokens + runTokens,
      usedBudgetCents: task.usedBudgetCents,
    });

  await persistUsage();

  if (result.status === "waiting") {
    const pending = getActiveStep();
    const approvalId = await createTaskApproval({
      taskId: task.id,
      action: pending?.title ?? "Pending capability",
      rationale: result.reason ?? "Execution paused for approval.",
      risk: pending
        ? (classifyRisk({
            capability: pending.capability as Parameters<typeof classifyRisk>[0]["capability"],
            target: task.executionTarget,
            destructive: pending.risk === "high",
          }) as "medium" | "high" | "critical")
        : "medium",
      context: pending ? { capability: pending.capability, stepId: pending.id } : {},
    });
    await updateTaskStatus({ taskId: task.id, ownerId, status: "waiting_approval", currentPhase: "Waiting for an execution approval" });
    await alertOwner({ kind: "approval", taskId: task.id, taskTitle: task.title, detail: result.reason ?? `"${pending?.title ?? "A step"}" requires approval.` });
    return { outcome: "waiting_approval", cycles: result.cycles, message: result.reason ?? "Paused for approval." };
  }

  if (result.status === "cancelled") {
    await updateTaskStatus({ taskId: task.id, ownerId, status: "cancelled", currentPhase: "Cancelled during execution" });
    return { outcome: "cancelled", cycles: result.cycles, message: "Task was cancelled during execution." };
  }

  if (result.status === "blocked" || result.status === "failed") {
    // AgentLoop can terminate straight from a recovery decision without
    // ever calling the planner again — which means taskPlanner's
    // reconcile() never ran for whichever step was active when it gave
    // up. Left alone, that step would stay "active" in the DB forever,
    // even though the task itself is now terminal. Close that out here,
    // the one place that knows about both the runtime and the DB plan.
    const dangling = getActiveStep();
    if (dangling) {
      await updatePlanStepStatus({ id: dangling.id, taskId: task.id, status: "failed" });
    }
    await updateTaskStatus({ taskId: task.id, ownerId, status: result.status, currentPhase: result.reason ?? "Execution stopped" });
    if (result.status === "failed") {
      await alertOwner({ kind: "failure", taskId: task.id, taskTitle: task.title, detail: result.reason ?? "The task failed and is now blocked for review." });
    }
    return { outcome: result.status, cycles: result.cycles, message: result.reason ?? `Stopped: ${result.status}.` };
  }

  // result.status === "completed" — the per-step verifyObservation calls
  // inside AgentLoop only checked each capability's own evidence
  // requirements. A holistic pass against the task's actual goal still
  // needs to happen once, same as before.
  await updateTaskStatus({ taskId: task.id, ownerId, status: "verifying", currentPhase: "Verifying evidence against the goal" });

  const finalState = runtime.getState();
  try {
    const verification = await taskIntelligenceGateway.verifyTaskResult({ modelId: task.modelId, goal: task.goal, evidence: finalState.evidence });
    runTokens += verification.usedTokens ?? 0;

    if (!verification.value.passed) {
      await persistUsage();
      await updateTaskStatus({ taskId: task.id, ownerId, status: "blocked", currentPhase: "Verification found unmet evidence" });
      await alertOwner({ kind: "failure", taskId: task.id, taskTitle: task.title, detail: "All plan steps ran, but verification found the evidence did not satisfy the goal." });
      return { outcome: "blocked", cycles: result.cycles, message: "Stopped: verification did not pass." };
    }

    const summary = await taskIntelligenceGateway.summarizeTask({ modelId: task.modelId, goal: task.goal, events: finalState.evidence });
    runTokens += summary.usedTokens ?? 0;
    await persistUsage();
    await updateTaskStatus({ taskId: task.id, ownerId, status: "completed", currentPhase: "Completed and verified" });
    await alertOwner({ kind: "completion", taskId: task.id, taskTitle: task.title, detail: summary.value.summary });
    return { outcome: "completed", cycles: result.cycles, message: summary.value.summary };
  } catch (error) {
    await persistUsage();
    await updateTaskStatus({ taskId: task.id, ownerId, status: "blocked", currentPhase: "Verification requires attention" });
    return { outcome: "blocked", cycles: result.cycles, message: error instanceof Error ? error.message : "Verification could not run." };
  }
}
