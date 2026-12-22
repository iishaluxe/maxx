# Agent Module Map

Single-glance map of what is actually wired into the running app.

## Live Control Plane & Execution Path

```text
client/src/pages/Home.tsx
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
            │    ├─ typed Zod tools (server/agent/tools/toolDefinitions.ts)
            │    ├─ mutable plan updates (`update_plan`) & `finish_task`
            │    ├─ contextCompactor (head/tail truncation + middle-turn digest)
            │    ├─ stuck-loop guards (server/agent/orchestrator.ts)
            │    └─ CapabilityBroker → ExecutionRouter → E2BCloudSandboxAdapter
            └─ fallback (`AGENT_LOOP_MODE=legacy`): AgentLoop + taskPlanner
```

- `server/worker/taskWorker.ts` — lease-based queue poller with heartbeats, cancellation polling, configurable concurrency, and graceful shutdown
- `server/worker/index.ts` — standalone worker process entrypoint
- `server/agent/tools/toolDefinitions.ts` — typed Zod schemas & OpenAI-compatible tool definitions (11 capability tools + `update_plan` + `finish_task`)
- `server/agent/runtime/toolLoop.ts` — unified multi-turn tool-calling agent loop with checkpoint resume, Zod error feedback, budget enforcement, approval gating, stuck guards, and real token tracking
- `server/agent/runtime/contextCompactor.ts` — deterministic transcript compactor and tool-output truncator
- `server/agent/orchestrator.ts` — loop-guard helpers (`actionFingerprint`, `isStuck`, `nextLoopDirective`), wired into `toolLoop.ts`
- `server/agent/execution.ts` — `CapabilityBroker`, `ExecutionRouter`, `containsRawSecret`, `EvidenceItem`
- `server/agent/e2bAdapter.ts` — E2B cloud-sandbox execution adapter (persists/reconnects `sandboxId` via `workspaceRef`, supports `E2B_TEMPLATE`, reuses live browser server on reconnect, kills remote sandboxes on cancel)
- `server/agent/modelGateway.ts` — provider-neutral structured LLM calls
- `server/agent/intelligence/` — `ModelRegistry`, `AdaptiveModelRouter`, `AdaptiveIntelligenceGateway`
- `server/agent/intelligenceRouting.ts` — process-wide `taskIntelligenceGateway` singleton; honors explicit `modelId` overrides and routes automatically when `modelId` is omitted
- `server/agent/policy.ts` — single trust boundary (`classifyRisk`, `maxRiskTier`, `evaluateCapabilityPolicy`, lifecycle transitions, budget check)
- `server/agent/registry.ts` — capability definitions (with static `riskTier`) and execution target metadata
- `server/agent/ownerAlerts.ts` — owner-only alert helper

## Known Remaining Work (Phase 4+)

- Interactive `TaskInspector.tsx` controls (Run/Pause/Resume/Approve/Reject/Cancel) + live event stream (SSE/polling) + artifact download links.
- Pre-bake an E2B sandbox template with Playwright/Chromium installed (`E2B_TEMPLATE`) and implement `process.stop`, `artifact.pack`, and `secret.inject`.
- Replace placeholder pricing/latency/reliability profiles in `server/agent/intelligenceRouting.ts` with verified figures.
- Add an end-to-end eval harness against real sandboxes.
