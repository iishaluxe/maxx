import { describe, expect, it } from "vitest";
import type { Message } from "../../_core/llm";
import { compactMessages, truncateToolOutput } from "./contextCompactor";

describe("contextCompactor", () => {
  it("preserves head and tail when truncating oversized tool output", () => {
    const raw = `HEAD_MARKER_${"x".repeat(200)}_TAIL_MARKER`;
    const result = truncateToolOutput(raw, 80);
    expect(result).toContain("HEAD_MARKER_");
    expect(result).toContain("_TAIL_MARKER");
    expect(result).toContain("omitted");
  });

  it("compacts older middle turns while keeping system prompt, initial goal, and recent messages", () => {
    const messages: Message[] = [
      { role: "system", content: "You are Aegis." },
      { role: "user", content: "Goal: ship feature." },
      ...Array.from({ length: 16 }, (_, i): Message =>
        i % 2 === 0
          ? { role: "assistant", content: `step ${i} ${"a".repeat(200)}` }
          : { role: "tool", name: "shell_exec", tool_call_id: `tc-${i}`, content: `output ${i} ${"b".repeat(200)}` },
      ),
    ];

    const compacted = compactMessages(messages, { maxContextTokens: 400, keepRecentMessages: 4 });
    expect(compacted.length).toBeLessThan(messages.length);
    expect(compacted[0]).toEqual(messages[0]);
    expect(compacted[1]).toEqual(messages[1]);
    expect(String(compacted[2]?.content)).toContain("Earlier transcript compacted");
    expect(compacted[compacted.length - 1]).toEqual(messages[messages.length - 1]);
  });
});
