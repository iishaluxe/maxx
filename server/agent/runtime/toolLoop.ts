import { invokeLLM, type InvokeParams, type InvokeResult, type Message } from "../../_core/llm";
import { formatEvidenceItem, type CapabilityBroker, type EvidenceItem } from "../execution";
import { actionFingerprint, isStuck } from "../orchestrator";
import { assessBudget, classifyRisk, type CapabilityName } from "../policy";
import { getAgentTools, parseAgentToolCall, type UpdatePlanInput } from "../tools/toolDefinitions";
import { compactMessages, truncateToolOutput } from "./contextCompactor";

const TOOL_LOOP_SYSTEM_PROMPT = `You are Aegis Computer, an autonomous execution agent operating inside an isolated cloud sandbox.

Rules:
- Accomplish the user's goal using the provided tools. Inspect files/output directly and adapt immediately when something fails.
- Update your mutable checklist with \`update_plan\` when starting or adjusting multi-step work.
- Never include raw secret values; reference secrets only as \`secret://name\`.
- Only claim an action succeeded when tool output actually proves it.
- When the goal is satisfied with concrete evidence (or genuinely cannot proceed), call \`finish_task\`.`;

export type ToolLoopState = {
  version: 2;
  kind: "tool_loop_state";
  messages: Message[];
  actionFingerprints: string[];
  evidence: string[];
  usedSteps: number;
  usedTokens: number;
  repeatWarnings: number;
};

export type ToolLoopDeps = {
  broker: CapabilityBroker;
  llm?: (params: InvokeParams) => Promise<InvokeResult>;
  replacePlan: (steps: UpdatePlanInput["steps"]) => Promise<void>;
  persistEvent: (input: {
    kind: string;
    level: "info" | "success" | "warning" | "error" | "policy";
    title: string;
    content: string;
    metadata?: unknown;
  }) => Promise<void>;
  persistCheckpoint: (sequence: number, summary: string, state: ToolLoopState) => Promise<void>;
  persistUsage: (usage: { usedSteps: number; usedTokens: number }) => Promise<void>;
  createApproval: (input: {
    action: string;
    rationale: string;
    risk: "medium" | "high" | "critical";
    context: unknown;
  }) => Promise<string>;
  alertOwner: (input: { kind: "approval" | "budget" | "failure" | "completion"; detail: string }) => Promise<unknown>;
};

export type ToolLoopInput = {
  taskId: string;
  goal: string;
  executionTarget: "auto" | "cloud_sandbox" | "persistent_workspace" | "local_bridge";
  modelId?: string | null;
  maxSteps: number;
  maxTokens: number;
  maxBudgetCents: number;
  usedSteps: number;
  usedTokens: number;
  usedBudgetCents: number;
  initialPlanSummary?: string;
  restoredState?: ToolLoopState | null;
  abortSignal?: AbortSignal;
  maxToolOutputChars?: number;
};

export type ToolLoopResult = {
  outcome: "completed" | "blocked" | "failed" | "waiting_approval" | "cancelled";
  cycles: number;
  usedTokens: number;
  message: string;
  evidence: string[];
};

function messageText(content: InvokeResult["choices"][number]["message"]["content"] | undefined): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((part): part is { type: "text"; text: string } => part.type === "text")
      .map(part => part.text)
      .join("\n");
  }
  return "";
}

export function isToolLoopState(value: unknown): value is ToolLoopState {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return candidate.kind === "tool_loop_state" && Array.isArray(candidate.messages);
}

export async function runToolLoop(input: ToolLoopInput, deps: ToolLoopDeps): Promise<ToolLoopResult> {
  const llm = deps.llm ?? invokeLLM;
  const tools = getAgentTools();
  const maxToolOutputChars = input.maxToolOutputChars ?? 6_000;

  const state: ToolLoopState = input.restoredState
    ? structuredClone(input.restoredState)
    : {
        version: 2,
        kind: "tool_loop_state",
        messages: [
          { role: "system", content: TOOL_LOOP_SYSTEM_PROMPT },
          {
            role: "user",
            content: [
              `Goal:\n${input.goal}`,
              input.initialPlanSummary ? `\nInitial plan:\n${input.initialPlanSummary}` : "",
            ]
              .filter(Boolean)
              .join("\n"),
          },
        ],
        actionFingerprints: [],
        evidence: [],
        usedSteps: input.usedSteps,
        usedTokens: input.usedTokens,
        repeatWarnings: 0,
      };

  const checkpoint = async (summary: string) => {
    await deps.persistUsage({ usedSteps: state.usedSteps, usedTokens: state.usedTokens });
    await deps.persistCheckpoint(state.usedSteps + 1, summary, state);
  };

  let textOnlyNudges = 0;

  while (state.usedSteps < input.maxSteps) {
    if (input.abortSignal?.aborted) {
      await checkpoint("Execution aborted by worker signal.");
      return {
        outcome: "cancelled",
        cycles: state.usedSteps,
        usedTokens: state.usedTokens,
        message: "Execution aborted by worker signal.",
        evidence: state.evidence,
      };
    }

    const budget = assessBudget({
      usedSteps: state.usedSteps,
      maxSteps: input.maxSteps,
      usedTokens: state.usedTokens,
      maxTokens: input.maxTokens,
      usedBudgetCents: input.usedBudgetCents,
      maxBudgetCents: input.maxBudgetCents,
    });
    if (budget.exceeded) {
      await checkpoint("Budget limit reached.");
      await deps.alertOwner({ kind: "budget", detail: "Task reached its step, token, or monetary budget." });
      return {
        outcome: "blocked",
        cycles: state.usedSteps,
        usedTokens: state.usedTokens,
        message: "Budget limit reached.",
        evidence: state.evidence,
      };
    }

    const compacted = compactMessages(state.messages, { maxToolOutputChars });
    state.messages = compacted;

    let response: InvokeResult;
    try {
      response = await llm({
        model: input.modelId || undefined,
        messages: state.messages,
        tools,
        toolChoice: "auto",
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      await deps.persistEvent({
        kind: "llm.failed",
        level: "error",
        title: "Model invocation failed",
        content: msg,
      });
      await checkpoint(`Model invocation failed: ${msg}`);
      return {
        outcome: "blocked",
        cycles: state.usedSteps,
        usedTokens: state.usedTokens,
        message: `Model invocation failed: ${msg}`,
        evidence: state.evidence,
      };
    }

    state.usedTokens += response.usage?.total_tokens ?? 0;
    const choice = response.choices[0];
    const assistantMsg = choice?.message;
    const assistantText = messageText(assistantMsg?.content);
    const toolCalls = assistantMsg?.tool_calls ?? [];

    if (toolCalls.length === 0) {
      state.messages.push({ role: "assistant", content: assistantText });
      if (textOnlyNudges < 1) {
        textOnlyNudges += 1;
        state.messages.push({
          role: "user",
          content: "Call a tool to make progress or call `finish_task` with concrete evidence to finish.",
        });
        await checkpoint("Nudged model to invoke a tool or finish_task.");
        continue;
      }
      await checkpoint("Stopped after model returned no tool calls.");
      return {
        outcome: "blocked",
        cycles: state.usedSteps,
        usedTokens: state.usedTokens,
        message: assistantText || "Model stopped without calling finish_task.",
        evidence: state.evidence,
      };
    }

    textOnlyNudges = 0;
    state.messages.push({
      role: "assistant",
      content: assistantText || "",
      tool_calls: toolCalls,
    });

    for (const call of toolCalls) {
      if (input.abortSignal?.aborted) {
        await checkpoint("Execution aborted mid-turn.");
        return {
          outcome: "cancelled",
          cycles: state.usedSteps,
          usedTokens: state.usedTokens,
          message: "Execution aborted by worker signal.",
          evidence: state.evidence,
        };
      }

      const parsed = parseAgentToolCall(call.function.name, call.function.arguments);

      if (parsed.kind === "invalid") {
        state.messages.push({
          role: "tool",
          name: call.function.name,
          tool_call_id: call.id,
          content: `Tool argument error: ${parsed.error}. Fix the arguments and try again.`,
        });
        continue;
      }

      if (parsed.kind === "update_plan") {
        await deps.replacePlan(parsed.input.steps);
        await deps.persistEvent({
          kind: "plan.updated",
          level: "info",
          title: "Plan updated",
          content: `Updated checklist (${parsed.input.steps.length} steps).`,
          metadata: { steps: parsed.input.steps },
        });
        state.messages.push({
          role: "tool",
          name: "update_plan",
          tool_call_id: call.id,
          content: `Plan updated with ${parsed.input.steps.length} steps.`,
        });
        continue;
      }

      if (parsed.kind === "finish_task") {
        const { status, summary } = parsed.input;
        await deps.persistEvent({
          kind: status === "completed" ? "task.finished" : "task.blocked",
          level: status === "completed" ? "success" : "warning",
          title: status === "completed" ? "Task finished" : "Task blocked",
          content: summary,
        });
        await checkpoint(`Agent called finish_task (${status}).`);
        if (status === "completed") {
          await deps.alertOwner({ kind: "completion", detail: summary });
        }
        return {
          outcome: status,
          cycles: state.usedSteps,
          usedTokens: state.usedTokens,
          message: summary,
          evidence: state.evidence,
        };
      }

      const fingerprint = actionFingerprint({
        capability: parsed.capability,
        action: parsed.toolName,
        arguments: parsed.args,
      });
      state.actionFingerprints.push(fingerprint);

      if (isStuck(state.actionFingerprints, 3)) {
        state.repeatWarnings += 1;
        if (state.repeatWarnings >= 2) {
          await checkpoint("Blocked due to repeated identical tool call loop.");
          return {
            outcome: "blocked",
            cycles: state.usedSteps,
            usedTokens: state.usedTokens,
            message: `Blocked: repeated identical call "${parsed.toolName}" without progress.`,
            evidence: state.evidence,
          };
        }
        state.messages.push({
          role: "tool",
          name: call.function.name,
          tool_call_id: call.id,
          content: `Loop guard: you already ran "${parsed.toolName}" with the exact same arguments 3 times. Change strategy, inspect the failure, or call finish_task(status="blocked").`,
        });
        continue;
      }

      state.usedSteps += 1;
      const target = input.executionTarget === "local_bridge" ? "local_bridge" : "cloud_sandbox";
      const dispatch = await deps.broker.dispatch({
        taskId: input.taskId,
        target,
        capability: parsed.capability as CapabilityName,
        action: parsed.toolName,
        arguments: parsed.args,
      });

      if (dispatch.kind === "denied") {
        await deps.persistEvent({
          kind: "policy.denied",
          level: "policy",
          title: `Policy denied ${parsed.capability}`,
          content: dispatch.reason,
        });
        state.messages.push({
          role: "tool",
          name: call.function.name,
          tool_call_id: call.id,
          content: `DENIED by policy: ${dispatch.reason}`,
        });
        continue;
      }

      if (dispatch.kind === "approval_required") {
        const risk = classifyRisk({ capability: parsed.capability, target }) as "medium" | "high" | "critical";
        const approvalId = await deps.createApproval({
          action: parsed.toolName,
          rationale: dispatch.reason,
          risk,
          context: { capability: parsed.capability, arguments: parsed.args },
        });
        await deps.persistEvent({
          kind: "approval.requested",
          level: "policy",
          title: `Approval required for ${parsed.capability}`,
          content: dispatch.reason,
          metadata: { approvalId, capability: parsed.capability, risk },
        });
        await deps.alertOwner({
          kind: "approval",
          detail: `"${parsed.toolName}" (${parsed.capability}) requires ${risk}-risk approval.`,
        });
        state.messages.push({
          role: "tool",
          name: call.function.name,
          tool_call_id: call.id,
          content: `Paused: awaiting owner approval (${approvalId}) before executing ${parsed.capability}.`,
        });
        await checkpoint(`Waiting for approval on ${parsed.capability}.`);
        return {
          outcome: "waiting_approval",
          cycles: state.usedSteps,
          usedTokens: state.usedTokens,
          message: dispatch.reason,
          evidence: state.evidence,
        };
      }

      const obs = dispatch.observation;
      const evidenceItems: EvidenceItem[] = obs.evidence ?? [];
      state.evidence.push(...evidenceItems.map(formatEvidenceItem));

      const level = obs.outcome === "completed" ? "success" : obs.outcome === "connection_required" ? "warning" : "error";
      await deps.persistEvent({
        kind: `capability.${parsed.capability}`,
        level,
        title: parsed.toolName,
        content: truncateToolOutput(obs.output, maxToolOutputChars),
        metadata: { outcome: obs.outcome, adapterId: obs.adapterId, evidence: evidenceItems },
      });

      if (obs.outcome === "connection_required") {
        await checkpoint("Execution adapter connection required.");
        return {
          outcome: "blocked",
          cycles: state.usedSteps,
          usedTokens: state.usedTokens,
          message: obs.output,
          evidence: state.evidence,
        };
      }

      if (obs.outcome === "cancelled") {
        await checkpoint("Capability execution cancelled.");
        return {
          outcome: "cancelled",
          cycles: state.usedSteps,
          usedTokens: state.usedTokens,
          message: obs.output || "Cancelled during execution.",
          evidence: state.evidence,
        };
      }

      const evidenceSummary = evidenceItems.length
        ? `\nEvidence: ${evidenceItems.map(formatEvidenceItem).join(", ")}`
        : "";
      state.messages.push({
        role: "tool",
        name: call.function.name,
        tool_call_id: call.id,
        content: truncateToolOutput(
          `Outcome: ${obs.outcome}\n${obs.output}${evidenceSummary}`,
          maxToolOutputChars,
        ),
      });
    }

    await checkpoint(`Completed tool-loop step ${state.usedSteps}.`);
  }

  await checkpoint("Step budget exhausted.");
  return {
    outcome: "blocked",
    cycles: state.usedSteps,
    usedTokens: state.usedTokens,
    message: `Reached step limit (${input.maxSteps}) without completing.`,
    evidence: state.evidence,
  };
}
