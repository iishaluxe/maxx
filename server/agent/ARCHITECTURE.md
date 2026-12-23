# Agent Module Map

Single-glance map of what is actually wired into the running app.

## Live Control Plane & Execution Path

```text
client/src/pages/Home.tsx + TaskInspector.tsx (live polling + interactive controls)
  └─ server/routers/agent.ts (Control Plane API)
       ├─ generatePlan → taskIntelligenceGateway.generatePlan (server/agent/intelligenceRouting.ts)
       ├─ enqueueTask / runTask (AGENT_EXECUTION_MODE=worker queues; default runs inline)
       └─ cancel / killAll → E2BCloudSandboxAdapter (remote Sandbox.kill via workspaceRef)

server/worker/index.ts (Core VM Worker Daemon — `pnpm worker` / `pnpm worker:start`)
  └─ server/worker/taskWorker.ts
       ├─ claimNextRunnableTask / renewTaskLease / releaseTaskLease (server/db.ts)
       ├─ isTaskCancellationRequested (heartbeat kill-switch abort)
       └─ runDurableTask(..., { skipClaim: true, abortSignal })
            ├─ default (`loopMode="tool"`): runToolLoop (server/agent/runtime/toolLoop.ts)
            │    ├─ typed Zod tools (server/agent/tools/toolDefinitions.ts — incl. secret_inject, artifact_pack, process_stop)
            │    ├─ mutable plan updates (`update_plan`) & `finish_task`
            │    ├─ contextCompactor (head/tail truncation + middle-turn digest)
            │    ├─ stuck-loop guards (server/agent/orchestrator.ts)
            │    └─ CapabilityBroker → ExecutionRouter → E2BCloudSandboxAdapter
            └─ fallback (`AGENT_LOOP_MODE=legacy`): AgentLoop + taskPlanner
```

- `e2b/template.ts`, `e2b/build.ts` — pre-baked E2B sandbox template (`pnpm e2b:build`) with Node 22, Python 3, git, curl, jq, ripgrep, Playwright + Chromium (`AEGIS_PREBAKED_PLAYWRIGHT=1`)
- `server/worker/taskWorker.ts` — lease-based queue poller with heartbeats, cancellation polling, configurable concurrency, and graceful shutdown
- `server/worker/index.ts` — standalone worker process entrypoint
- `server/agent/tools/toolDefinitions.ts` — typed Zod schemas & OpenAI-compatible tool definitions (14 capability tools + `update_plan` + `finish_task`)
- `server/agent/runtime/toolLoop.ts` — unified multi-turn tool-calling agent loop with checkpoint resume, Zod error feedback, budget enforcement, approval gating, stuck guards, and real token tracking
- `server/agent/runtime/contextCompactor.ts` — deterministic transcript compactor and tool-output truncator
- `server/agent/evals/` — repeatable benchmark runner (`evalHarness.ts`), 10-task suite (`evalTasks.ts`), offline CI test (`evalHarness.test.ts`), and live CLI (`pnpm eval:live`)
- `server/agent/orchestrator.ts` — loop-guard helpers (`actionFingerprint`, `isStuck`, `nextLoopDirective`)
- `server/agent/execution.ts` — `CapabilityBroker`, `ExecutionRouter`, `containsRawSecret`, `EvidenceItem`
- `server/agent/e2bAdapter.ts` — E2B cloud-sandbox execution adapter (reconnect via `workspaceRef`, `E2B_TEMPLATE` + pre-baked fast-path, `process.stop`, `artifact.pack`, `secret.inject` with `AEGIS_SECRET_*` resolution & output redaction, remote `Sandbox.kill`)
- `server/agent/modelGateway.ts` — provider-neutral structured LLM calls
- `server/agent/intelligence/` — `ModelRegistry`, `AdaptiveModelRouter`, `AdaptiveIntelligenceGateway`
- `server/agent/intelligenceRouting.ts` — process-wide `taskIntelligenceGateway` singleton; honors explicit `modelId` overrides and routes automatically when `modelId` is omitted
- `server/agent/policy.ts` — single trust boundary (`classifyRisk`, `maxRiskTier`, `evaluateCapabilityPolicy`, lifecycle transitions, budget check)
- `server/agent/registry.ts` — capability definitions (with static `riskTier`) and execution target metadata
- `server/agent/ownerAlerts.ts` — owner-only alert helper

## External Configuration Remaining

- Run `drizzle/0002_worker_leases.sql` against MySQL (`DATABASE_URL`).
- Set `E2B_API_KEY`, run `pnpm e2b:build`, and set `E2B_TEMPLATE=aegis-computer:v1`.
- Set `AEGIS_SECRET_<NAME>` for any `secret://<name>` references used via `secret.inject`.
- Replace placeholder pricing/latency/reliability profiles in `server/agent/intelligenceRouting.ts` with verified figures.
