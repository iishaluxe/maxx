import type { Message } from "../../_core/llm";

export type CompactionOptions = {
  maxContextTokens?: number;
  keepRecentMessages?: number;
  maxToolOutputChars?: number;
};

const DEFAULT_MAX_CONTEXT_TOKENS = 24_000;
const DEFAULT_KEEP_RECENT = 12;
const DEFAULT_MAX_TOOL_OUTPUT_CHARS = 6_000;

function contentToString(content: Message["content"]): string {
  if (typeof content === "string") return content;
  return JSON.stringify(content);
}

export function estimateMessageTokens(messages: Message[]): number {
  let chars = 0;
  for (const msg of messages) {
    chars += contentToString(msg.content).length + 16;
  }
  return Math.max(1, Math.ceil(chars / 4));
}

export function truncateToolOutput(text: string, maxChars = DEFAULT_MAX_TOOL_OUTPUT_CHARS): string {
  if (text.length <= maxChars) return text;
  const headSize = Math.floor(maxChars * 0.6);
  const tailSize = maxChars - headSize;
  const omitted = text.length - maxChars;
  return `${text.slice(0, headSize)}\n\n[... ${omitted} characters omitted ...]\n\n${text.slice(-tailSize)}`;
}

/**
 * Deterministically bounds message history size while preserving the system
 * prompt, initial task goal, and the most recent turns. Older middle turns
 * are replaced with a compact factual digest so long runs stay inside the
 * model's context window without dropping recent errors or tool outputs.
 */
export function compactMessages(messages: Message[], options: CompactionOptions = {}): Message[] {
  const maxContextTokens = options.maxContextTokens ?? DEFAULT_MAX_CONTEXT_TOKENS;
  const keepRecent = options.keepRecentMessages ?? DEFAULT_KEEP_RECENT;
  const maxToolOutputChars = options.maxToolOutputChars ?? DEFAULT_MAX_TOOL_OUTPUT_CHARS;

  const truncated = messages.map(msg => {
    if (msg.role !== "tool") return msg;
    const text = contentToString(msg.content);
    const bounded = truncateToolOutput(text, maxToolOutputChars);
    return bounded === text ? msg : { ...msg, content: bounded };
  });

  if (estimateMessageTokens(truncated) <= maxContextTokens) {
    return truncated;
  }

  // Always retain the leading system prompt(s) and initial user goal message.
  let headEnd = 0;
  while (headEnd < truncated.length && truncated[headEnd]?.role === "system") {
    headEnd += 1;
  }
  if (headEnd < truncated.length && truncated[headEnd]?.role === "user") {
    headEnd += 1;
  }

  const tailStart = Math.max(headEnd, truncated.length - keepRecent);
  if (tailStart <= headEnd) {
    return truncated;
  }

  // Ensure we don't split a tool response from its preceding turn boundary.
  let adjustedTailStart = tailStart;
  while (adjustedTailStart < truncated.length && truncated[adjustedTailStart]?.role === "tool") {
    adjustedTailStart += 1;
  }
  if (adjustedTailStart <= headEnd) {
    return truncated;
  }

  const middle = truncated.slice(headEnd, adjustedTailStart);
  const toolCounts = new Map<string, number>();
  const recentHints: string[] = [];

  for (const msg of middle) {
    if (msg.role === "tool") {
      const label = msg.name || "tool";
      toolCounts.set(label, (toolCounts.get(label) ?? 0) + 1);
      const snippet = contentToString(msg.content).replace(/\s+/g, " ").trim().slice(0, 120);
      if (snippet) recentHints.push(`- ${label}: ${snippet}`);
    }
  }

  const countSummary = Array.from(toolCounts.entries())
    .map(([name, count]) => `${name}×${count}`)
    .join(", ");
  const digestLines = [
    `[Earlier transcript compacted: ${middle.length} messages${countSummary ? ` (${countSummary})` : ""}]`,
    ...recentHints.slice(-6),
  ];

  const digest: Message = {
    role: "system",
    content: digestLines.join("\n"),
  };

  return [
    ...truncated.slice(0, headEnd),
    digest,
    ...truncated.slice(adjustedTailStart),
  ];
}
