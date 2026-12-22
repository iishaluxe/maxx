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
            ├─ DurableAgentRuntime + RuntimeExecutor + AgentLoop
            ├─ createTaskPlanner (server/agent/runtime/taskPlanner.ts)
            ├─ CapabilityBroker → ExecutionRouter → E2BCloudSandboxAdapter (reconnects via workspaceRef)
            └─ taskIntelligenceGateway.verifyTaskResult / summarizeTask + alertOwner
```

- `server/worker/taskWorker.ts` — lease-based queue poller with heartbeats, cancellation polling, configurable concurrency, and graceful shutdown
- `server/worker/index.ts` — standalone worker process entrypoint
- `server/agent/execution.ts` — `CapabilityBroker`, `ExecutionRouter`, `containsRawSecret`, `EvidenceItem`
- `server/agent/e2bAdapter.ts` — E2B cloud-sandbox execution adapter (persists/reconnects `sandboxId` via `workspaceRef`, supports `E2B_TEMPLATE`, reuses live browser server on reconnect, kills remote sandboxes on cancel)
- `server/agent/modelGateway.ts` — provider-neutral structured LLM calls
- `server/agent/intelligence/` — `ModelRegistry`, `AdaptiveModelRouter`, `AdaptiveIntelligenceGateway`
- `server/agent/intelligenceRouting.ts` — process-wide `taskIntelligenceGateway` singleton; honors explicit `modelId` overrides and routes automatically when `modelId` is omitted
- `server/agent/policy.ts` — single trust boundary (`classifyRisk`, `maxRiskTier`, `evaluateCapabilityPolicy`, lifecycle transitions, budget check)
- `server/agent/registry.ts` — capability definitions (with static `riskTier`) and execution target metadata
- `server/agent/ownerAlerts.ts` — owner-only alert helper
- `server/agent/runtime/` — `durableTaskRunner.ts`, `taskPlanner.ts`, `agentLoop.ts`, `durableRuntime.ts`, `runtime.ts`, `executor.ts`, `persistence.ts`, `stateMachine.ts`, `checkpoint.ts`, `eventLog.ts`, `verification.ts`, `types.ts`

## Retained Utility Module

- `server/agent/orchestrator.ts` — pure loop-guard helpers (`actionFingerprint`, `isStuck`, `nextLoopDirective`), unit-tested by `server/agent/agent.test.ts` and kept for reuse in the unified tool-calling loop.

## Known Remaining Work (Phase 3+)

- Replace the rigid per-step `taskPlanner` translation with a unified tool-calling loop, typed Zod tool schemas, mutable checklist, and context compaction.
- Pre-bake an E2B sandbox template with Playwright/Chromium installed (`E2B_TEMPLATE`) and implement `process.stop`, `artifact.pack`, and `secret.inject`.
- Replace placeholder pricing/latency/reliability profiles in `server/agent/intelligenceRouting.ts` with verified figures.
- Add live event streaming and interactive Pause/Resume/Approve/Cancel controls to `client/src/components/TaskInspector.tsx`.
- Add an end-to-end eval harness against real sandboxes.
