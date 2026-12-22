import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { trpc } from "@/lib/trpc";
import {
  CheckCheck,
  CheckCircle2,
  CircleAlert,
  Download,
  FileArchive,
  FileCheck2,
  Loader2,
  Pause,
  Play,
  ScrollText,
  ShieldCheck,
  Sparkles,
  Square,
  X,
  XCircle,
} from "lucide-react";
import { toast } from "sonner";

const ACTIVE_STATUSES = new Set([
  "planning",
  "queued",
  "executing",
  "waiting_approval",
  "verifying",
  "recovering",
]);

const PAUSABLE_STATUSES = new Set([
  "planning",
  "queued",
  "executing",
  "verifying",
  "recovering",
]);

const eventIcon = {
  info: ScrollText,
  success: CheckCheck,
  warning: CircleAlert,
  error: CircleAlert,
  policy: ShieldCheck,
} as const;

export function TaskInspector({ taskId, onClose }: { taskId: string; onClose: () => void }) {
  const utils = trpc.useUtils();
  const detail = trpc.agent.detail.useQuery(
    { taskId },
    {
      refetchInterval: query => {
        const status = query.state.data?.task.status;
        return status && ACTIVE_STATUSES.has(status) ? 2500 : false;
      },
    },
  );

  const invalidate = async () => {
    await Promise.all([
      utils.agent.detail.invalidate({ taskId }),
      utils.agent.overview.invalidate(),
    ]);
  };

  const generatePlan = trpc.agent.generatePlan.useMutation({ onSuccess: invalidate });
  const runTask = trpc.agent.runTask.useMutation({ onSuccess: invalidate });
  const pauseTask = trpc.agent.pause.useMutation({ onSuccess: invalidate });
  const resumeTask = trpc.agent.resume.useMutation({ onSuccess: invalidate });
  const cancelTask = trpc.agent.cancel.useMutation({ onSuccess: invalidate });
  const decideApproval = trpc.agent.decideApproval.useMutation({ onSuccess: invalidate });

  if (detail.isLoading) {
    return (
      <section className="inspector-panel loading-inspector">
        <Loader2 size={18} className="animate-spin" /> Opening durable task record…
      </section>
    );
  }

  if (!detail.data) return null;
  const { task, plan, events, approvals, artifacts, checkpoints } = detail.data;
  const pendingApprovals = approvals.filter(approval => approval.status === "pending");
  const isActive = ACTIVE_STATUSES.has(task.status);
  const canPlan = task.status === "draft";
  const canRun = task.status === "queued" || task.status === "recovering";
  const canPause = PAUSABLE_STATUSES.has(task.status);
  const canResume = task.status === "waiting_approval" && pendingApprovals.length === 0;
  const busy =
    generatePlan.isPending ||
    runTask.isPending ||
    pauseTask.isPending ||
    resumeTask.isPending ||
    cancelTask.isPending ||
    decideApproval.isPending;

  const runAction = async (label: string, fn: () => Promise<{ message?: string; outcome?: string } | unknown>) => {
    try {
      const result = (await fn()) as { message?: string; outcome?: string } | undefined;
      toast.success(result?.message || label);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : `${label} failed.`);
    }
  };

  return (
    <section className="inspector-panel" aria-label={`Task workspace for ${task.title}`}>
      <header className="inspector-header">
        <div>
          <p className="eyebrow">TASK WORKSPACE</p>
          <div className="inspector-title">
            <h2>{task.title}</h2>
            <Badge className="workspace-status">{task.status.replaceAll("_", " ")}</Badge>
          </div>
          <p>{task.currentPhase}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {canPlan ? (
            <Button
              size="sm"
              variant="secondary"
              disabled={busy}
              onClick={() => runAction("Plan generated.", () => generatePlan.mutateAsync({ taskId }))}
            >
              {generatePlan.isPending ? <Loader2 size={14} className="animate-spin" /> : <Sparkles size={14} />}
              Plan
            </Button>
          ) : null}
          {canRun ? (
            <Button
              size="sm"
              disabled={busy}
              onClick={() => runAction("Execution started.", () => runTask.mutateAsync({ taskId }))}
            >
              {runTask.isPending ? <Loader2 size={14} className="animate-spin" /> : <Play size={14} />}
              Run
            </Button>
          ) : null}
          {canPause ? (
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => runAction("Task paused.", () => pauseTask.mutateAsync({ taskId }))}
            >
              <Pause size={14} /> Pause
            </Button>
          ) : null}
          {canResume ? (
            <Button
              size="sm"
              disabled={busy}
              onClick={() => runAction("Task resumed.", () => resumeTask.mutateAsync({ taskId }))}
            >
              <Play size={14} /> Resume
            </Button>
          ) : null}
          {isActive ? (
            <Button
              size="sm"
              variant="destructive"
              disabled={busy}
              onClick={() => runAction("Cancellation requested.", () => cancelTask.mutateAsync({ taskId }))}
            >
              <Square size={13} /> Cancel
            </Button>
          ) : null}
          <Button variant="ghost" size="icon" onClick={onClose} aria-label="Close task workspace">
            <X size={18} />
          </Button>
        </div>
      </header>

      <div className="inspector-summary">
        <div>
          <span>Target</span>
          <strong>{task.executionTarget.replaceAll("_", " ")}</strong>
        </div>
        <div>
          <span>Budget</span>
          <strong>
            {task.usedBudgetCents} / {task.maxBudgetCents}¢
          </strong>
        </div>
        <div>
          <span>Tokens</span>
          <strong>
            {task.usedTokens.toLocaleString()} / {task.maxTokens.toLocaleString()}
          </strong>
        </div>
        <div>
          <span>Checkpoints</span>
          <strong>{checkpoints.length}</strong>
        </div>
      </div>

      {task.lockedBy || task.workspaceRef || task.attemptCount > 0 ? (
        <div className="flex flex-wrap gap-4 border-b border-white/10 px-5 py-2 text-[10px] font-mono text-zinc-400">
          {task.lockedBy ? <span>Worker: {task.lockedBy}</span> : null}
          {task.workspaceRef ? <span>Sandbox: {task.workspaceRef}</span> : null}
          <span>Attempts: {task.attemptCount}</span>
          <span>
            Steps: {task.usedSteps}/{task.maxSteps}
          </span>
        </div>
      ) : null}

      {pendingApprovals.length > 0 ? (
        <div className="border-b border-amber-400/20 bg-amber-500/5 px-5 py-4 space-y-3">
          <p className="eyebrow text-amber-300">PENDING OWNER APPROVALS ({pendingApprovals.length})</p>
          {pendingApprovals.map(approval => (
            <div
              key={approval.id}
              className="flex flex-col gap-2 rounded-lg border border-amber-400/20 bg-black/25 p-3 sm:flex-row sm:items-center sm:justify-between"
            >
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <strong className="text-xs text-zinc-100">{approval.action}</strong>
                  <Badge variant="outline" className={`risk-${approval.risk === "critical" ? "high" : approval.risk}`}>
                    {approval.risk}
                  </Badge>
                </div>
                <p className="mt-1 text-[11px] text-zinc-400">{approval.rationale}</p>
              </div>
              <div className="flex shrink-0 gap-2">
                <Button
                  size="sm"
                  disabled={busy}
                  onClick={() =>
                    runAction("Approval granted.", () =>
                      decideApproval.mutateAsync({ taskId, approvalId: approval.id, approved: true }),
                    )
                  }
                >
                  <CheckCircle2 size={14} /> Approve
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={() =>
                    runAction("Approval rejected.", () =>
                      decideApproval.mutateAsync({ taskId, approvalId: approval.id, approved: false }),
                    )
                  }
                >
                  <XCircle size={14} /> Reject
                </Button>
              </div>
            </div>
          ))}
        </div>
      ) : null}

      <div className="inspector-grid">
        <div className="inspector-column plan-column">
          <div className="inspector-section-heading">
            <div>
              <p className="eyebrow">MUTABLE PLAN</p>
              <h3>Execution path</h3>
            </div>
            <span>{plan.length} steps</span>
          </div>
          {plan.length ? (
            <ol className="plan-steps">
              {plan.map(step => (
                <li key={step.id}>
                  <span className="plan-number">{String(step.sequence).padStart(2, "0")}</span>
                  <div>
                    <div className="step-heading">
                      <h4>{step.title}</h4>
                      <Badge variant="outline" className={`risk-${step.risk}`}>
                        {step.risk}
                      </Badge>
                      <Badge variant="outline">{step.status}</Badge>
                    </div>
                    <p>{step.description}</p>
                    <small>
                      <strong>{step.capability}</strong> · Evidence: {step.expectedEvidence}
                    </small>
                  </div>
                </li>
              ))}
            </ol>
          ) : (
            <div className="inspector-empty">The plan is waiting for the model gateway or agent loop.</div>
          )}
        </div>
        <div className="inspector-column event-column">
          <div className="inspector-section-heading">
            <div>
              <p className="eyebrow">OBSERVABILITY</p>
              <h3>Execution ledger</h3>
            </div>
            <span>{events.length} events</span>
          </div>
          {events.length ? (
            <div className="event-stream">
              {events.map(event => {
                const Icon = eventIcon[event.level];
                return (
                  <article className={`event-item event-${event.level}`} key={event.id}>
                    <span className="event-icon">
                      <Icon size={13} />
                    </span>
                    <div>
                      <h4>{event.title}</h4>
                      <p>{event.content}</p>
                      <small>
                        {new Date(event.createdAt).toLocaleString()} · {event.kind}
                      </small>
                    </div>
                  </article>
                );
              })}
            </div>
          ) : (
            <div className="inspector-empty">Events will appear here as the control plane observes execution.</div>
          )}
        </div>
      </div>

      <div className="inspector-footer-grid">
        <div className="artifact-record">
          <FileArchive size={17} />
          <div>
            <p className="eyebrow">ARTIFACTS</p>
            <strong>
              {artifacts.length} provenance-backed record{artifacts.length === 1 ? "" : "s"}
            </strong>
            {artifacts.length ? (
              <div className="mt-1 flex flex-wrap gap-2">
                {artifacts.map(artifact => (
                  <a
                    key={artifact.id}
                    href={artifact.objectUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 rounded border border-white/10 px-2 py-0.5 text-[10px] text-violet-200 hover:bg-white/10"
                  >
                    <Download size={11} /> {artifact.name}
                  </a>
                ))}
              </div>
            ) : (
              <span>No artifact has been packaged.</span>
            )}
          </div>
        </div>
        <div className="artifact-record">
          <FileCheck2 size={17} />
          <div>
            <p className="eyebrow">APPROVALS</p>
            <strong>{pendingApprovals.length} awaiting owner decision</strong>
            <span>
              {approvals.length
                ? approvals.map(approval => `${approval.action} · ${approval.status}`).join(" | ")
                : "No sensitive action is pending."}
            </span>
          </div>
        </div>
      </div>
    </section>
  );
}
