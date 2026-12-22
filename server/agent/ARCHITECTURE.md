# Agent Module Map

Single-glance map of what is actually wired into the running app.

## Live Control Plane & Execution Path

```text
client/src/pages/Home.tsx
  └─ server/routers/agent.ts
       ├─ generatePlan → taskIntelligenceGateway.generatePlan (server/agent/intelligenceRouting.ts)
       └─ runTask → runDurableTask (server/agent/runtime/durableTaskRunner.ts)
            ├─ claimTaskForExecution (server/db.ts)
            ├─ DurableAgentRuntime + RuntimeExecutor + AgentLoop
            ├─ createTaskPlanner (server/agent/runtime/taskPlanner.ts)
            ├─ CapabilityBroker → ExecutionRouter → E2BCloudSandboxAdapter
            └─ taskIntelligenceGateway.verifyTaskResult / summarizeTask + alertOwner
```

- `server/agent/execution.ts` — `CapabilityBroker`, `ExecutionRouter`, `containsRawSecret`, `EvidenceItem`
- `server/agent/e2bAdapter.ts` — E2B cloud-sandbox execution adapter (only production adapter today)
- `server/agent/modelGateway.ts` — provider-neutral structured LLM calls (`generatePlan`, `selectCapabilityArguments`, `interpretObservation`, `verifyTaskResult`, `decideRecovery`, `summarizeTask`)
- `server/agent/intelligence/` — `ModelRegistry`, `AdaptiveModelRouter`, `AdaptiveIntelligenceGateway` (promoted out of `_archive/`)
- `server/agent/intelligenceRouting.ts` — process-wide `taskIntelligenceGateway` singleton; honors explicit `modelId` overrides and routes automatically when `modelId` is omitted
- `server/agent/policy.ts` — single trust boundary (`classifyRisk`, `maxRiskTier`, `evaluateCapabilityPolicy`, lifecycle transitions, budget check)
- `server/agent/registry.ts` — capability definitions (with static `riskTier`) and execution target metadata
- `server/agent/ownerAlerts.ts` — owner-only alert helper
- `server/agent/runtime/` — `durableTaskRunner.ts`, `taskPlanner.ts`, `agentLoop.ts`, `durableRuntime.ts`, `runtime.ts`, `executor.ts`, `persistence.ts`, `stateMachine.ts`, `checkpoint.ts`, `eventLog.ts`, `verification.ts`, `types.ts`

## Retained Utility Module (Not Yet Wired Into Runner)

- `server/agent/orchestrator.ts` — pure loop-guard helpers (`actionFingerprint`, `isStuck`, `nextLoopDirective`), unit-tested by `server/agent/agent.test.ts` and kept for reuse in the unified tool-calling loop.

## Removed Legacy Clusters

- `server/agent/execution/` — unwired parallel execution engine/controller wrappers (removed in Phase 1).
- `server/agent/autonomousAgent.ts` & `server/agent/planner.ts` — unwired parallel planner/agent wrappers (removed in Phase 1).
- `server/agent/taskRunner.ts`, `session/`, `context/`, `planning/`, `loop/`, `orchestration/` — removed in prior cleanup commits.

## Known Remaining Work (Phase 2+)

- Move `runDurableTask` out of the tRPC HTTP request into a standalone lease-based worker process and persist E2B `sandboxId` in `agent_tasks.workspaceRef`.
- Replace the rigid per-step `taskPlanner` translation with a unified tool-calling loop and mutable checklist.
- Pre-bake an E2B sandbox template with Playwright/Chromium installed and implement `process.stop`, `artifact.pack`, and `secret.inject`.
- Replace placeholder pricing/latency/reliability profiles in `server/agent/intelligenceRouting.ts` with verified figures.
- Add live streaming and interactive Pause/Resume/Approve/Cancel controls to `client/src/components/TaskInspector.tsx`.
