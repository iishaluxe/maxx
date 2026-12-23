import { z } from "zod";
import type { Tool } from "../../_core/llm";
import type { CapabilityName } from "../policy";

const capabilityToolSchemas = {
  shell_exec: {
    capability: "shell.exec" as CapabilityName,
    description: "Run a bounded shell command inside the isolated sandbox and capture stdout, stderr, and exit code.",
    schema: z.object({ command: z.string().min(1) }),
    jsonSchema: {
      type: "object",
      properties: { command: { type: "string", description: "Shell command to run inside the sandbox." } },
      required: ["command"],
      additionalProperties: false,
    },
  },
  filesystem_read: {
    capability: "filesystem.read" as CapabilityName,
    description: "Read a UTF-8 text file inside the sandbox.",
    schema: z.object({ path: z.string().min(1) }),
    jsonSchema: {
      type: "object",
      properties: { path: { type: "string", description: "Absolute or workspace path to read." } },
      required: ["path"],
      additionalProperties: false,
    },
  },
  filesystem_write: {
    capability: "filesystem.write" as CapabilityName,
    description: "Write or overwrite a file inside the sandbox.",
    schema: z.object({ path: z.string().min(1), content: z.string() }),
    jsonSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Destination path inside the sandbox." },
        content: { type: "string", description: "Full file contents to write." },
      },
      required: ["path", "content"],
      additionalProperties: false,
    },
  },
  filesystem_list: {
    capability: "filesystem.list" as CapabilityName,
    description: "List entries in a directory inside the sandbox.",
    schema: z.object({ path: z.string().min(1).default("/") }),
    jsonSchema: {
      type: "object",
      properties: { path: { type: "string", description: "Directory path (defaults to /)." } },
      additionalProperties: false,
    },
  },
  process_start: {
    capability: "process.start" as CapabilityName,
    description: "Start a managed command/process inside the sandbox.",
    schema: z.object({ command: z.string().min(1) }),
    jsonSchema: {
      type: "object",
      properties: { command: { type: "string" } },
      required: ["command"],
      additionalProperties: false,
    },
  },
  process_stop: {
    capability: "process.stop" as CapabilityName,
    description: "Stop a running process by numeric PID inside the sandbox (approval-gated).",
    schema: z.object({ pid: z.number().int().positive() }),
    jsonSchema: {
      type: "object",
      properties: { pid: { type: "integer", minimum: 1, description: "Process ID to terminate." } },
      required: ["pid"],
      additionalProperties: false,
    },
  },
  artifact_pack: {
    capability: "artifact.pack" as CapabilityName,
    description: "Archive a file or directory from the sandbox as a tar.gz artifact with SHA-256 checksum.",
    schema: z.object({
      path: z.string().min(1),
      name: z.string().min(1).max(160).optional(),
    }),
    jsonSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Absolute file or directory path inside the sandbox." },
        name: { type: "string", description: "Optional archive filename (without path separators)." },
      },
      required: ["path"],
      additionalProperties: false,
    },
  },
  package_install: {
    capability: "package.install" as CapabilityName,
    description: "Install dependencies/packages inside the sandbox (approval-gated).",
    schema: z.object({ command: z.string().min(1) }),
    jsonSchema: {
      type: "object",
      properties: { command: { type: "string" } },
      required: ["command"],
      additionalProperties: false,
    },
  },
  git_operation: {
    capability: "git.operation" as CapabilityName,
    description: "Run a git command inside the sandbox (approval-gated).",
    schema: z.object({ command: z.string().min(1) }),
    jsonSchema: {
      type: "object",
      properties: { command: { type: "string" } },
      required: ["command"],
      additionalProperties: false,
    },
  },
  secret_inject: {
    capability: "secret.inject" as CapabilityName,
    description: "Inject an approved secret:// reference into a single sandbox command's environment without ever exposing the raw value (critical risk, approval-gated).",
    schema: z.object({
      secretRef: z.string().regex(/^secret:\/\/[A-Za-z0-9._-]+$/, "Must be a valid secret://<name> reference."),
      envVar: z.string().regex(/^[A-Z_][A-Z0-9_]*$/, "Must be a valid uppercase POSIX env var name."),
      command: z.string().min(1),
    }),
    jsonSchema: {
      type: "object",
      properties: {
        secretRef: { type: "string", description: "Secret reference in secret://<name> format." },
        envVar: { type: "string", description: "Target environment variable name inside the sandbox command." },
        command: { type: "string", description: "Single command to run with the injected env var." },
      },
      required: ["secretRef", "envVar", "command"],
      additionalProperties: false,
    },
  },
  browser_navigate: {
    capability: "browser.navigate" as CapabilityName,
    description: "Navigate the persistent per-task browser to an http/https URL and capture excerpt + screenshot evidence.",
    schema: z.object({ url: z.string().url() }),
    jsonSchema: {
      type: "object",
      properties: { url: { type: "string", description: "http:// or https:// URL to open." } },
      required: ["url"],
      additionalProperties: false,
    },
  },
  browser_interact: {
    capability: "browser.interact" as CapabilityName,
    description: "Interact with the currently open page in the persistent per-task browser.",
    schema: z.object({
      selector: z.string().min(1),
      interaction: z.enum(["click", "type", "select", "check", "uncheck", "hover"]),
      value: z.string().optional(),
    }),
    jsonSchema: {
      type: "object",
      properties: {
        selector: { type: "string" },
        interaction: { type: "string", enum: ["click", "type", "select", "check", "uncheck", "hover"] },
        value: { type: "string" },
      },
      required: ["selector", "interaction"],
      additionalProperties: false,
    },
  },
  http_request: {
    capability: "http.request" as CapabilityName,
    description: "Make an unauthenticated outbound HTTP request from inside the sandbox.",
    schema: z.object({
      url: z.string().url(),
      method: z.enum(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]).optional(),
      body: z.string().optional(),
    }),
    jsonSchema: {
      type: "object",
      properties: {
        url: { type: "string" },
        method: { type: "string", enum: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"] },
        body: { type: "string" },
      },
      required: ["url"],
      additionalProperties: false,
    },
  },
  search_query: {
    capability: "search.query" as CapabilityName,
    description: "Search the web via the configured server-side search API.",
    schema: z.object({ query: z.string().min(1) }),
    jsonSchema: {
      type: "object",
      properties: { query: { type: "string" } },
      required: ["query"],
      additionalProperties: false,
    },
  },
} as const;

export const updatePlanSchema = z.object({
  steps: z
    .array(
      z.object({
        title: z.string().min(1).max(240),
        status: z.enum(["pending", "active", "complete", "skipped", "failed"]),
        capability: z.string().min(1).max(120).default("shell.exec"),
        description: z.string().max(1000).default(""),
        expectedEvidence: z.string().max(1000).default("Observed tool output."),
        risk: z.enum(["low", "medium", "high"]).default("low"),
      }),
    )
    .min(1)
    .max(20),
});

export const finishTaskSchema = z.object({
  status: z.enum(["completed", "blocked"]),
  summary: z.string().min(1).max(10_000),
});

export type UpdatePlanInput = z.infer<typeof updatePlanSchema>;
export type FinishTaskInput = z.infer<typeof finishTaskSchema>;

export type ParsedToolCall =
  | { kind: "capability"; toolName: string; capability: CapabilityName; args: Record<string, unknown> }
  | { kind: "update_plan"; input: UpdatePlanInput }
  | { kind: "finish_task"; input: FinishTaskInput }
  | { kind: "invalid"; error: string };

export function getAgentTools(): Tool[] {
  const capabilityTools: Tool[] = Object.entries(capabilityToolSchemas).map(([name, def]) => ({
    type: "function",
    function: {
      name,
      description: def.description,
      parameters: def.jsonSchema,
    },
  }));

  const metaTools: Tool[] = [
    {
      type: "function",
      function: {
        name: "update_plan",
        description: "Update the mutable task checklist as you learn new information or complete steps.",
        parameters: {
          type: "object",
          properties: {
            steps: {
              type: "array",
              minItems: 1,
              maxItems: 20,
              items: {
                type: "object",
                properties: {
                  title: { type: "string" },
                  status: { type: "string", enum: ["pending", "active", "complete", "skipped", "failed"] },
                  capability: { type: "string" },
                  description: { type: "string" },
                  expectedEvidence: { type: "string" },
                  risk: { type: "string", enum: ["low", "medium", "high"] },
                },
                required: ["title", "status"],
                additionalProperties: false,
              },
            },
          },
          required: ["steps"],
          additionalProperties: false,
        },
      },
    },
    {
      type: "function",
      function: {
        name: "finish_task",
        description: "Finish the task once evidence satisfies the goal, or stop as blocked if it cannot proceed.",
        parameters: {
          type: "object",
          properties: {
            status: { type: "string", enum: ["completed", "blocked"] },
            summary: { type: "string", description: "Concrete summary grounded strictly in observed evidence." },
          },
          required: ["status", "summary"],
          additionalProperties: false,
        },
      },
    },
  ];

  return [...capabilityTools, ...metaTools];
}

export function parseAgentToolCall(name: string, rawArguments: string): ParsedToolCall {
  let json: unknown;
  try {
    json = rawArguments.trim() ? JSON.parse(rawArguments) : {};
  } catch (error) {
    return {
      kind: "invalid",
      error: `Invalid JSON arguments for tool "${name}": ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  if (name === "update_plan") {
    const parsed = updatePlanSchema.safeParse(json);
    if (!parsed.success) {
      return { kind: "invalid", error: `Invalid arguments for update_plan: ${parsed.error.message}` };
    }
    return { kind: "update_plan", input: parsed.data };
  }

  if (name === "finish_task") {
    const parsed = finishTaskSchema.safeParse(json);
    if (!parsed.success) {
      return { kind: "invalid", error: `Invalid arguments for finish_task: ${parsed.error.message}` };
    }
    return { kind: "finish_task", input: parsed.data };
  }

  if (name in capabilityToolSchemas) {
    const def = capabilityToolSchemas[name as keyof typeof capabilityToolSchemas];
    const parsed = def.schema.safeParse(json);
    if (!parsed.success) {
      return { kind: "invalid", error: `Invalid arguments for ${name}: ${parsed.error.message}` };
    }
    return {
      kind: "capability",
      toolName: name,
      capability: def.capability,
      args: parsed.data as Record<string, unknown>,
    };
  }

  return { kind: "invalid", error: `Unknown tool "${name}".` };
}
