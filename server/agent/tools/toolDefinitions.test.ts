import { describe, expect, it } from "vitest";
import { getAgentTools, parseAgentToolCall } from "./toolDefinitions";

describe("toolDefinitions", () => {
  it("exposes capability tools plus update_plan and finish_task", () => {
    const names = getAgentTools().map(t => t.function.name);
    expect(names).toContain("shell_exec");
    expect(names).toContain("filesystem_read");
    expect(names).toContain("filesystem_write");
    expect(names).toContain("browser_navigate");
    expect(names).toContain("update_plan");
    expect(names).toContain("finish_task");
  });

  it("validates capability tool arguments and maps tool names to capability names", () => {
    const ok = parseAgentToolCall("shell_exec", JSON.stringify({ command: "ls -la" }));
    expect(ok).toEqual({
      kind: "capability",
      toolName: "shell_exec",
      capability: "shell.exec",
      args: { command: "ls -la" },
    });

    const bad = parseAgentToolCall("browser_navigate", JSON.stringify({ url: "not-a-url" }));
    expect(bad.kind).toBe("invalid");
  });

  it("parses update_plan and finish_task meta-tools and rejects malformed JSON or unknown tools", () => {
    const plan = parseAgentToolCall("update_plan", JSON.stringify({ steps: [{ title: "Inspect", status: "active" }] }));
    expect(plan.kind).toBe("update_plan");

    const finish = parseAgentToolCall("finish_task", JSON.stringify({ status: "completed", summary: "All verified." }));
    expect(finish.kind).toBe("finish_task");

    expect(parseAgentToolCall("shell_exec", "{not-json").kind).toBe("invalid");
    expect(parseAgentToolCall("does_not_exist", "{}").kind).toBe("invalid");
  });
});
