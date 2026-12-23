import type { InvokeParams, InvokeResult } from "../../_core/llm";
import type { CapabilityBroker } from "../execution";
import { runToolLoop, type ToolLoopResult } from "../runtime/toolLoop";

export type EvalTask = {
  id: string;
  name: string;
  goal: string;
  maxSteps: number;
  maxTokens?: number;
  expectedOutcome: ToolLoopResult["outcome"];
  check?: (result: ToolLoopResult) => boolean;
};

export type EvalTaskResult = {
  id: string;
  name: string;
  passed: boolean;
  expectedOutcome: ToolLoopResult["outcome"];
  actualOutcome: ToolLoopResult["outcome"];
  cycles: number;
  usedTokens: number;
  durationMs: number;
  message: string;
};

export type EvalSuiteReport = {
  total: number;
  passed: number;
  failed: number;
  passRate: number;
  totalTokens: number;
  totalDurationMs: number;
  results: EvalTaskResult[];
};

export async function runEvalSuite(input: {
  tasks: EvalTask[];
  broker: CapabilityBroker;
  llm?: (params: InvokeParams) => Promise<InvokeResult>;
  executionTarget?: "auto" | "cloud_sandbox" | "persistent_workspace" | "local_bridge";
}): Promise<EvalSuiteReport> {
  const results: EvalTaskResult[] = [];
  const startedSuite = Date.now();

  for (const task of input.tasks) {
    const startedAt = Date.now();
    const loopResult = await runToolLoop(
      {
        taskId: `eval-${task.id}`,
        goal: task.goal,
        executionTarget: input.executionTarget ?? "cloud_sandbox",
        maxSteps: task.maxSteps,
        maxTokens: task.maxTokens ?? 100_000,
        maxBudgetCents: 500,
        usedSteps: 0,
        usedTokens: 0,
        usedBudgetCents: 0,
      },
      {
        broker: input.broker,
        llm: input.llm,
        replacePlan: async () => undefined,
        persistEvent: async () => undefined,
        persistCheckpoint: async () => undefined,
        persistUsage: async () => undefined,
        createApproval: async () => `eval-approval-${task.id}`,
        alertOwner: async () => undefined,
      },
    );

    const outcomeMatches = loopResult.outcome === task.expectedOutcome;
    const checkPassed = task.check ? task.check(loopResult) : true;
    const passed = outcomeMatches && checkPassed;

    results.push({
      id: task.id,
      name: task.name,
      passed,
      expectedOutcome: task.expectedOutcome,
      actualOutcome: loopResult.outcome,
      cycles: loopResult.cycles,
      usedTokens: loopResult.usedTokens,
      durationMs: Date.now() - startedAt,
      message: loopResult.message,
    });
  }

  const passed = results.filter(r => r.passed).length;
  const totalTokens = results.reduce((sum, r) => sum + r.usedTokens, 0);

  return {
    total: results.length,
    passed,
    failed: results.length - passed,
    passRate: results.length ? Math.round((passed / results.length) * 1000) / 10 : 0,
    totalTokens,
    totalDurationMs: Date.now() - startedSuite,
    results,
  };
}
