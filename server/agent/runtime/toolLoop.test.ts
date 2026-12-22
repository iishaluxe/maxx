import { describe, expect, it, vi } from "vitest";
import type { InvokeResult } from "../../_core/llm";
import type { CapabilityBroker } from "../execution";
import { runToolLoop, type ToolLoopDeps, type ToolLoopInput } from "./toolLoop";

function makeInput(overrides: Partial<ToolLoopInput> = {}): ToolLoopInput {
  return {
    taskId: "task-1",
    goal: "Check workspace files and report completion.",
    executionTarget: "cloud_sandbox",
    maxSteps: 10,
    maxTokens: 100_000,
    maxBudgetCents: 500,
    usedSteps: 0,
    usedTokens: 0,
    usedBudgetCents: 0,
    ...overrides,
  };
}

function llmResponse(
  toolCalls: InvokeResult["choices"][number]["message"]["tool_calls"],
  totalTokens = 50,
  content = "",
): InvokeResult {
  return {
    id: "resp-1",
    created: Date.now(),
    model: "test-model",
    choices: [{ index: 0, message: { role: "assistant", content, tool_calls: toolCalls }, finish_reason: "tool_calls" }],
    usage: { prompt_tokens: 30, completion_tokens: totalTokens - 30, total_tokens: totalTokens },
  };
}

function makeDeps(overrides: Partial<ToolLoopDeps> = {}): ToolLoopDeps {
  const broker = {
    dispatch: vi.fn(async () => ({
      kind: "observation" as const,
      observation: {
        outcome: "completed" as const,
        output: "file.txt",
        evidence: [{ kind: "directory_listed", value: "/" }],
        adapterId: "test-adapter",
        startedAt: new Date(),
        completedAt: new Date(),
      },
    })),
  } as unknown as CapabilityBroker;

  return {
    broker,
    replacePlan: vi.fn(async () => undefined),
    persistEvent: vi.fn(async () => undefined),
    persistCheckpoint: vi.fn(async () => undefined),
    persistUsage: vi.fn(async () => undefined),
    createApproval: vi.fn(async () => "approval-1"),
    alertOwner: vi.fn(async () => undefined),
    ...overrides,
  };
}

describe("runToolLoop", () => {
  it("runs update_plan -> capability tool -> finish_task and tracks real tokens", async () => {
    const llm = vi
      .fn()
      .mockResolvedValueOnce(
        llmResponse(
          [
            {
              id: "c1",
              type: "function",
              function: {
                name: "update_plan",
                arguments: JSON.stringify({ steps: [{ title: "List root", status: "active" }] }),
              },
            },
            {
              id: "c2",
              type: "function",
              function: { name: "filesystem_list", arguments: JSON.stringify({ path: "/" }) },
            },
          ],
          100,
        ),
      )
      .mockResolvedValueOnce(
        llmResponse(
          [
            {
              id: "c3",
              type: "function",
              function: {
                name: "finish_task",
                arguments: JSON.stringify({ status: "completed", summary: "Found file.txt in /." }),
              },
            },
          ],
          80,
        ),
      );

    const deps = makeDeps({ llm });
    const result = await runToolLoop(makeInput(), deps);

    expect(result.outcome).toBe("completed");
    expect(result.cycles).toBe(1);
    expect(result.usedTokens).toBe(180);
    expect(deps.replacePlan).toHaveBeenCalledTimes(1);
    expect(deps.alertOwner).toHaveBeenCalledWith({ kind: "completion", detail: "Found file.txt in /." });
    expect(deps.persistCheckpoint).toHaveBeenCalled();
  });

  it("feeds Zod validation errors back to the model so it can self-correct", async () => {
    const llm = vi
      .fn()
      .mockResolvedValueOnce(
        llmResponse([{ id: "bad-1", type: "function", function: { name: "browser_navigate", arguments: '{"url":"nope"}' } }], 40),
      )
      .mockResolvedValueOnce(
        llmResponse([{ id: "ok-1", type: "function", function: { name: "finish_task", arguments: '{"status":"blocked","summary":"Bad URL"}' } }], 40),
      );

    const deps = makeDeps({ llm });
    const result = await runToolLoop(makeInput(), deps);
    expect(result.outcome).toBe("blocked");
    expect(deps.broker.dispatch).not.toHaveBeenCalled();
    const secondCallMessages = llm.mock.calls[1]?.[0].messages;
    expect(secondCallMessages?.some((m: { role: string; content: unknown }) => m.role === "tool" && String(m.content).includes("Tool argument error"))).toBe(true);
  });

  it("pauses cleanly and creates an approval record when a capability requires approval", async () => {
    const broker = {
      dispatch: vi.fn(async () => ({ kind: "approval_required" as const, reason: "Needs owner approval." })),
    } as unknown as CapabilityBroker;
    const llm = vi
      .fn()
      .mockResolvedValueOnce(
        llmResponse([{ id: "a1", type: "function", function: { name: "package_install", arguments: '{"command":"pnpm add foo"}' } }], 60),
      );

    const deps = makeDeps({ llm, broker });
    const result = await runToolLoop(makeInput(), deps);
    expect(result.outcome).toBe("waiting_approval");
    expect(deps.createApproval).toHaveBeenCalledTimes(1);
    expect(deps.alertOwner).toHaveBeenCalledWith(expect.objectContaining({ kind: "approval" }));
  });

  it("blocks on repeated identical tool calls via stuck-loop guard", async () => {
    const call = { id: "r1", type: "function" as const, function: { name: "shell_exec", arguments: '{"command":"false"}' } };
    const llm = vi
      .fn()
      .mockResolvedValueOnce(llmResponse([{ ...call, id: "r1" }], 40))
      .mockResolvedValueOnce(llmResponse([{ ...call, id: "r2" }], 40))
      .mockResolvedValueOnce(llmResponse([{ ...call, id: "r3" }], 40))
      .mockResolvedValueOnce(llmResponse([{ ...call, id: "r4" }], 40));

    const deps = makeDeps({ llm });
    const result = await runToolLoop(makeInput({ maxSteps: 10 }), deps);
    expect(result.outcome).toBe("blocked");
    expect(result.message).toContain("repeated identical call");
  });

  it("stops immediately when abortSignal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort("cancelled");
    const llm = vi.fn();
    const deps = makeDeps({ llm });
    const result = await runToolLoop(makeInput({ abortSignal: controller.signal }), deps);
    expect(result.outcome).toBe("cancelled");
    expect(llm).not.toHaveBeenCalled();
  });
});
